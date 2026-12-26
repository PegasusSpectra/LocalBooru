"""Classify artist tags in the local DB using e621's OFFICIAL tag categories.

Why this script exists
----------------------
The e621 post API (posts/<id>.json) returns only a flat tag list with no
categories, so the old version of this script could only guess artist tags
by the "_(artist)" name suffix -- which misses the vast majority of e621
artists (their names carry no suffix). The e621 TAG API (tags.json), in
contrast, exposes the official category for every tag: 1 = artist,
3 = lore, 0 = general. This script uses that official data instead.

Phases
------
1. bulk (default)
   Downloads the full list of official artist tags from e621:
   tags.json?search[category]=1&search[order]=count&limit=100&page=N
   Results are cached in <db-dir>/e621_artist_tags.json and checkpointed
   every 25 pages, so the download is resumable if interrupted. e621 caps
   deep pagination around page ~765 (HTTP 410), which still covers every
   artist tag with post_count >= ~6 -- the overwhelming majority. The cache
   records the lowest post_count reached, so coverage is explicit.

2. verify (opt-in: --verify)
   For local tags NOT found in the bulk artist set, checks each one
   individually via tags.json?search[name]=<tag> (exact match) to catch
   obscure artists below the bulk pagination cap. ~1 request per tag, so
   it is slow (thousands of requests for a full DB) -- use --verify-limit
   N to cap per run. Results are cached and the phase is resumable.

3. apply (default, unless --dry-run)
   Marks every local tag whose name matches the official artist set:
   tags.category='artist', tags.type=1, and refreshes tags.count from
   post_tags. Post<->tag links already exist from the original e621
   import -- this script CLASSIFIES tags, it does not create links.

Safety
------
- Safe to run while the server is live (WAL journal + 30s busy timeout).
- e621 politeness: ~1 request/second (tune with --throttle), User-Agent
  header required (LocalBooru/1.0) or e621 returns 403.
- Interrupt-safe: cache checkpoints + per-chunk DB commits.

Usage
-----
    python -I scripts/fetch_artist_tags.py <db-path> [options]

Examples
    # Quick sanity check: first 2 bulk pages, report only, no writes
    python -I scripts/fetch_artist_tags.py data/booru.db --dry-run --bulk-max-pages 2

    # Full bulk download (~15 min, resumable) + classify local tags
    python -I scripts/fetch_artist_tags.py data/booru.db

    # Re-run apply only (bulk cache already complete)
    python -I scripts/fetch_artist_tags.py data/booru.db --no-bulk

    # Also verify the long tail of obscure artists (slow; 500/run)
    python -I scripts/fetch_artist_tags.py data/booru.db --verify --verify-limit 500
"""

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

API_URL = "https://e621.net/tags.json"
USER_AGENT = "LocalBooru/1.0"  # REQUIRED: e621 returns 403 without it
E621_CATEGORY_ARTIST = 1

# e621 administratively classifies a few meta/placeholder tags under category 1
# (artist) even though they are not real artist names. Verified against live
# e621 data on 2026-12-25. Extend if more show up.
META_TAG_BLOCKLIST = frozenset(
    {
        "conditional_dnp",
        "unknown_artist",
        "anonymous_artist",
        "third-party_edit",
        "sound_warning",
    }
)

PAGE_SIZE = 100  # e621 rejects larger limits with HTTP 410
CHECKPOINT_PAGES = 25  # save cache every N bulk pages
CHECKPOINT_VERIFY = 50  # save cache every N verified tags
DB_COMMIT_CHUNK = 500  # commit DB updates every N tags
RETRIES = 3
RETRY_BACKOFF = (2.0, 5.0, 10.0)


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Throttle:
    """Ensures at least `interval` seconds between requests."""

    def __init__(self, interval: float):
        self.interval = interval
        self.last = 0.0

    def wait(self):
        delta = time.monotonic() - self.last
        if self.last and delta < self.interval:
            time.sleep(self.interval - delta)
        self.last = time.monotonic()


def http_get_json(params: dict, throttle: Throttle):
    """GET tags.json with retries. Returns (status, data).

    status: 200 = ok; 404 = not found; 410 = gone (e621 pagination cap);
    0 = network failure; anything else = HTTP error.
    """
    url = API_URL + "?" + urllib.parse.urlencode(params)
    for attempt in range(RETRIES + 1):
        throttle.wait()
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=20) as response:
                return 200, json.loads(response.read().decode())
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return e.code, None
            if e.code in (429, 500, 502, 503, 504) and attempt < RETRIES:
                backoff = RETRY_BACKOFF[min(attempt, len(RETRY_BACKOFF) - 1)]
                print(
                    f"  HTTP {e.code}, retrying in {backoff:.0f}s "
                    f"({attempt + 1}/{RETRIES})...",
                    file=sys.stderr,
                )
                time.sleep(backoff)
                continue
            return e.code, None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            if attempt < RETRIES:
                time.sleep(RETRY_BACKOFF[min(attempt, len(RETRY_BACKOFF) - 1)])
                continue
            print(f"  network error: {e}", file=sys.stderr)
            return 0, None
    return 0, None


def empty_cache() -> dict:
    return {
        "version": 2,
        "created_at": now_iso(),
        "bulk": {
            "complete": False,  # reached the true end of the artist list
            "capped": False,  # stopped at e621's pagination cap (410)
            "next_page": 1,
            "pages_fetched": 0,
            "min_post_count": None,  # lowest post_count downloaded so far
        },
        "artists": {},  # lowercased tag name -> post_count (official category 1)
        "verified": {},  # lowercased tag name -> {category, post_count, at}
    }


def load_cache(path: str) -> dict:
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                cache = json.load(f)
            if cache.get("version") == 2:
                return cache
            print("  cache file is from an older format -- starting fresh")
        except (json.JSONDecodeError, OSError) as e:
            print(f"  unreadable cache ({e}) -- starting fresh")
    return empty_cache()


def save_cache(path: str, cache: dict):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cache, f)
    os.replace(tmp, path)


def artist_set(cache: dict) -> set:
    """All tag names (lowercased) officially classified as artist."""
    names = {n for n in cache["artists"] if n not in META_TAG_BLOCKLIST}
    names.update(
        name
        for name, entry in cache["verified"].items()
        if entry.get("category") == E621_CATEGORY_ARTIST
        and name not in META_TAG_BLOCKLIST
    )
    return names


def bulk_download(cache: dict, args, throttle: Throttle, cache_path: str):
    """Phase 1: download official artist tags, resumable, checkpointed."""
    bulk = cache["bulk"]

    if args.refresh:
        print("--refresh: restarting bulk download from page 1")
        cache["artists"] = {}
        bulk.update(
            {
                "complete": False,
                "capped": False,
                "next_page": 1,
                "pages_fetched": 0,
                "min_post_count": None,
            }
        )
        save_cache(cache_path, cache)

    if bulk["complete"] or bulk["capped"]:
        reason = "end of list" if bulk["complete"] else "e621 pagination cap"
        print(
            f"bulk artist list already done ({reason}): "
            f"{len(cache['artists'])} artist tags, "
            f"min post_count={bulk['min_post_count']}, "
            f"{bulk['pages_fetched']} pages"
        )
        return

    page = bulk["next_page"]
    prev_first = None
    print(
        f"bulk download: {len(cache['artists'])} artist tags cached so far, "
        f"resuming at page {page}..."
    )

    while True:
        if args.bulk_max_pages and bulk["pages_fetched"] >= args.bulk_max_pages:
            print(
                f"  stopping early after {bulk['pages_fetched']} pages "
                f"(--bulk-max-pages); progress saved, re-run to continue"
            )
            save_cache(cache_path, cache)
            return

        status, data = http_get_json(
            {
                "search[category]": str(E621_CATEGORY_ARTIST),
                "search[order]": "count",
                "limit": PAGE_SIZE,
                "page": page,
            },
            throttle,
        )

        if status == 410:
            bulk["capped"] = True
            print(
                f"  e621 pagination cap hit at page {page} (HTTP 410). "
                f"Coverage: {len(cache['artists'])} artist tags down to "
                f"post_count >= {bulk['min_post_count']}. Use --verify for "
                f"the remaining long tail."
            )
            save_cache(cache_path, cache)
            return

        if status != 200 or not isinstance(data, list):
            print(
                f"  bulk page {page}: HTTP {status} -- aborting. "
                f"Progress saved; re-run to resume.",
                file=sys.stderr,
            )
            save_cache(cache_path, cache)
            sys.exit(1)

        if not data:
            bulk["complete"] = True
            print(f"  reached end of artist tag list at page {page}")
            save_cache(cache_path, cache)
            return

        first = data[0].get("name", "").lower()
        if prev_first is not None and first == prev_first:
            bulk["capped"] = True  # treat repeated page as a stop condition
            print(
                f"  page {page} repeats the previous page -- stopping to "
                f"avoid an infinite loop",
                file=sys.stderr,
            )
            save_cache(cache_path, cache)
            return
        prev_first = first

        for tag in data:
            name = tag.get("name")
            if not name:
                continue
            post_count = tag.get("post_count") or 0
            cache["artists"][name.lower()] = post_count
            if bulk["min_post_count"] is None or post_count < bulk["min_post_count"]:
                bulk["min_post_count"] = post_count

        bulk["pages_fetched"] += 1
        bulk["next_page"] = page + 1
        page += 1

        if bulk["pages_fetched"] % CHECKPOINT_PAGES == 0:
            save_cache(cache_path, cache)
            print(
                f"  bulk: page {page - 1} done -- "
                f"{len(cache['artists'])} artist tags "
                f"(min post_count {bulk['min_post_count']})"
            )


def verify_local_tags(cache: dict, conn: sqlite3.Connection, args, throttle: Throttle, cache_path: str):
    """Phase 2: individually verify local tags missing from the bulk artist set."""
    known = artist_set(cache) | set(cache["verified"].keys())
    rows = conn.execute("SELECT id, name FROM tags ORDER BY id").fetchall()
    todo = [(tid, name) for tid, name in rows if name.lower() not in known]

    if args.verify_limit:
        todo = todo[: args.verify_limit]

    print(f"verify: checking {len(todo)} local tags individually (~1 req/tag)...")
    if not todo:
        return

    failures = 0
    found_artists = 0
    for i, (tag_id, name) in enumerate(todo, 1):
        status, data = http_get_json({"search[name]": name, "limit": 5}, throttle)

        if status == 200 and isinstance(data, list):
            match = next(
                (t for t in data if t.get("name", "").lower() == name.lower()), None
            )
            entry = {"at": now_iso()}
            if match:
                entry["category"] = match.get("category")
                entry["post_count"] = match.get("post_count")
                if entry["category"] == E621_CATEGORY_ARTIST:
                    found_artists += 1
            else:
                entry["category"] = None  # tag does not exist on e621
            cache["verified"][name.lower()] = entry
        elif status == 404:
            cache["verified"][name.lower()] = {"category": None, "at": now_iso()}
        else:
            # network/HTTP error: do NOT cache, so a later run retries it
            failures += 1

        if i % CHECKPOINT_VERIFY == 0:
            save_cache(cache_path, cache)
            print(f"  verified {i}/{len(todo)} ({found_artists} new artists)...")

    save_cache(cache_path, cache)
    print(f"  verify done: {found_artists} new artist(s), {failures} error(s)")


def apply_marks(cache: dict, conn: sqlite3.Connection, args):
    """Phase 3: mark local tags as official e621 artists in the DB."""
    artists = artist_set(cache)
    rows = conn.execute("SELECT id, name FROM tags").fetchall()
    matching = [(tid, name) for tid, name in rows if name.lower() in artists]

    already = conn.execute(
        "SELECT COUNT(*) FROM tags WHERE category = 'artist'"
    ).fetchone()[0]
    new_count = len(matching)

    posts_before = conn.execute(
        "SELECT COUNT(DISTINCT post_id) FROM post_tags pt "
        "JOIN tags t ON t.id = pt.tag_id WHERE t.category = 'artist'"
    ).fetchone()[0]

    print(
        f"apply: {new_count} local tag(s) match the official artist set "
        f"({already} already marked, {new_count - already} new)"
    )

    # Suffix-tagged tags that e621 does NOT confirm as artists (for transparency)
    unconfirmed = [
        name
        for _tid, name in rows
        if name.endswith("_(artist)") and name.lower() not in artists
    ]
    if unconfirmed:
        print(
            f"  note: {len(unconfirmed)} '_(artist)'-suffixed tag(s) are not "
            f"in the official set (left unmarked): {unconfirmed[:10]}"
        )

    if args.dry_run:
        sample = [name for _tid, name in matching[:15]]
        print(f"  (dry-run) would mark e.g.: {sample}")
        print(f"  (dry-run) posts with >=1 artist tag currently: {posts_before}")
        return

    if not matching:
        print("  nothing to mark")
        return

    for i in range(0, len(matching), DB_COMMIT_CHUNK):
        chunk = matching[i : i + DB_COMMIT_CHUNK]
        conn.executemany(
            "UPDATE tags SET category = 'artist', type = 1 WHERE id = ?",
            [(tid,) for tid, _name in chunk],
        )
        conn.commit()

    # Refresh counts for artist tags from actual local links
    conn.execute(
        "UPDATE tags SET count = (SELECT COUNT(*) FROM post_tags WHERE tag_id = tags.id) "
        "WHERE category = 'artist'"
    )
    conn.commit()

    posts_after = conn.execute(
        "SELECT COUNT(DISTINCT post_id) FROM post_tags pt "
        "JOIN tags t ON t.id = pt.tag_id WHERE t.category = 'artist'"
    ).fetchone()[0]
    print(f"  marked {new_count} tag(s) as artist (category='artist', type=1)")
    print(f"  posts with >=1 artist tag: {posts_before} -> {posts_after}")


def main():
    parser = argparse.ArgumentParser(
        description="Classify artist tags in the local DB using e621's official tag categories.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("db_path", help="Path to booru.db")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Download/verify but do not write to the database",
    )
    parser.add_argument(
        "--no-bulk",
        action="store_true",
        help="Skip the bulk artist download (use existing cache)",
    )
    parser.add_argument(
        "--refresh",
        action="store_true",
        help="Re-download the bulk artist list from page 1 (ignore cache)",
    )
    parser.add_argument(
        "--bulk-max-pages",
        type=int,
        help="Stop the bulk download after N pages (testing; resumable)",
    )
    parser.add_argument(
        "--verify",
        action="store_true",
        help="Also verify local tags individually (slow: ~1 request per tag)",
    )
    parser.add_argument(
        "--verify-limit",
        type=int,
        help="Cap individual verifications per run",
    )
    parser.add_argument(
        "--cache",
        help="Cache file path (default: <db-dir>/e621_artist_tags.json)",
    )
    parser.add_argument(
        "--throttle",
        type=float,
        default=1.1,
        help="Seconds between e621 requests (default: 1.1)",
    )
    args = parser.parse_args()

    cache_path = args.cache or os.path.join(
        os.path.dirname(os.path.abspath(args.db_path)), "e621_artist_tags.json"
    )

    conn = sqlite3.connect(args.db_path, timeout=30)
    cache = load_cache(cache_path)
    throttle = Throttle(args.throttle)

    print(f"cache: {cache_path}")
    if not args.no_bulk:
        bulk_download(cache, args, throttle, cache_path)
    else:
        bulk = cache["bulk"]
        print(
            f"--no-bulk: using cached artist list "
            f"({len(cache['artists'])} tags, complete={bulk['complete']}, "
            f"capped={bulk['capped']}, min post_count={bulk['min_post_count']})"
        )
    if args.verify:
        verify_local_tags(cache, conn, args, throttle, cache_path)

    apply_marks(cache, conn, args)

    if not args.dry_run:
        total_artists = conn.execute(
            "SELECT COUNT(*) FROM tags WHERE category = 'artist'"
        ).fetchone()[0]
        print(f"done: {total_artists} artist tag(s) in DB")

    conn.close()


if __name__ == "__main__":
    main()