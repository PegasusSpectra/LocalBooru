"""e621 auto-tagger for local uploads (posts without an e621 link).

How it works
------------
For every post in the DB that is NOT linked to e621 (``posts.e621_id IS NULL``,
i.e. uploaded through the web UI or dropped on the page):

1. **Background check first** — the image (thumbnail when available) is sent
   to e621's official reverse-image-search endpoint
   ``POST https://e621.net/iqdb_queries.json`` (multipart ``file``, HTTP basic
   auth with the saved account key, custom User-Agent). Results come back
   sorted by similarity, each with ``post_id``, ``score`` and an embedded post
   object (tag list, file md5/size, rating, sources).

2. **Exact match** — if any result's ``files.meta.md5`` equals the md5 of the
   local file, the image IS on e621: its tags are adopted (confidence 1.0),
   the post is linked (``e621_id``), and an empty ``source`` is filled with
   the e621 post URL.

3. **Similar match** — otherwise, if the top score is >= ``--min-score``
   (byte-identical content measures ~87 from a thumbnail; unrelated art scores
   far lower), the tags of the closest post are adopted at confidence 0.9 and
   the e621 URL is used as source attribution — but no ``e621_id`` link, since
   the local file is not the same bytes (re-encode/resize).

4. **No match** — the post stays untouched (the heuristic tagger's tags remain)
   and the outcome is logged so it isn't queried again.

Adopted tags REPLACE the placeholder filename-heuristic tags on that post.
Any adopted tag whose name appears in e621's official artist list (cached by
``fetch_artist_tags.py`` in ``data/e621_artist_tags.json``) is classified
``category='artist'`` so it shows up in the infobox Artist section; other
existing ``tags.category`` values are preserved.

Every processed hash is recorded in a sidecar table ``e621_tagger_log`` so
repeat runs skip it (use --force to reprocess).

Rate limits / politeness
------------------------
e621's iqdb endpoint is strict: ~2 req/s hard cap, 429s even at 1 req/s after
a while. This script sleeps ``--throttle`` seconds (default 2.0) between
queries and backs off exponentially on 429/503 (honouring Retry-After).

Usage
-----
    python -I scripts/e621_tagger.py data/booru.db                 # one pass over unlinked posts
    python -I scripts/e621_tagger.py data/booru.db --dry-run       # preview, no writes
    python -I scripts/e621_tagger.py data/booru.db --limit 5       # cap queries per run
    python -I scripts/e621_tagger.py data/booru.db --post 42       # force a specific post
    python -I scripts/e621_tagger.py data/booru.db --watch         # background daemon, every 30s

Requires the e621 account to be connected (data/e621_config.json), same file
the server uses. Safe to run while the server is live (WAL + busy timeout).
"""

import argparse
import base64
import hashlib
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

IQDB_URL = "https://e621.net/iqdb_queries.json"
USER_AGENT = "LocalBooru/1.0 (e621-tagger)"
VIDEO_EXTS = {"webm", "mp4", "avi", "mov", "mkv"}

# Official e621 artist names, loaded from the fetch_artist_tags.py cache so
# adopted tags get classified as artists without extra API calls.
ARTIST_NAMES: set = set()

# Meta/placeholder tags e621 administratively lists under category 1 but which
# are not real artist names — keep in sync with fetch_artist_tags.META_TAG_BLOCKLIST.
try:
    from fetch_artist_tags import META_TAG_BLOCKLIST as META_ARTIST_TAGS
except Exception:  # pragma: no cover - fallback if the module is unavailable
    META_ARTIST_TAGS = frozenset(
        {
            "conditional_dnp",
            "unknown_artist",
            "anonymous_artist",
            "third-party_edit",
            "sound_warning",
        }
    )


def load_artist_set(db_dir):
    path = os.path.join(db_dir, "e621_artist_tags.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        artists = data.get("artists") or {}
        return set(artists.keys() if isinstance(artists, dict) else artists)
    except (OSError, ValueError):
        return set()


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def process_alive(pid):
    if os.name == "nt":
        import subprocess

        out = subprocess.run(
            ["tasklist", "/fi", f"PID eq {pid}", "/nh"],
            capture_output=True,
            text=True,
        ).stdout
        return str(pid) in out
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def acquire_lock(lock_path):
    """Single-instance guard so --watch daemons don't pile up and hammer e621.
    Stale locks (process gone) are taken over."""
    if os.path.exists(lock_path):
        try:
            with open(lock_path, "r", encoding="utf-8") as f:
                pid = int(f.read().strip())
        except (OSError, ValueError):
            pid = None
        if pid and process_alive(pid):
            print(f"tagger already running (pid {pid}) — exiting")
            return False
    with open(lock_path, "w", encoding="utf-8") as f:
        f.write(str(os.getpid()))
    import atexit

    def release():
        try:
            if os.path.exists(lock_path):
                with open(lock_path, "r", encoding="utf-8") as f:
                    if f.read().strip() == str(os.getpid()):
                        os.remove(lock_path)
        except OSError:
            pass

    atexit.register(release)
    return True


def load_config(db_dir):
    path = os.path.join(db_dir, "e621_config.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    if cfg.get("login") and cfg.get("api_key"):
        return cfg["login"], cfg["api_key"]
    return None


def iqdb_query(image_path, login, key, throttle_at):
    """POST one image to e621's reverse-image search. Returns list of results."""
    with open(image_path, "rb") as f:
        data = f.read()
    boundary = uuid.uuid4().hex
    body = b"".join(
        [
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="file"; filename="query"\r\n'.encode(),
            b"Content-Type: application/octet-stream\r\n\r\n",
            data,
            f"\r\n--{boundary}--\r\n".encode(),
        ]
    )
    auth = base64.b64encode(f"{login}:{key}".encode()).decode()
    req = urllib.request.Request(
        IQDB_URL,
        data=body,
        headers={
            "User-Agent": USER_AGENT,
            "Authorization": "Basic " + auth,
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    wait = throttle_at - time.monotonic()
    if wait > 0:
        time.sleep(wait)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            result = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        if e.code in (429, 503):
            retry_after = e.headers.get("Retry-After")
            delay = float(retry_after) if retry_after else None
            raise RateLimited(delay)
        return None  # caller logs the error
    throttle_at = time.monotonic() + THROTTLE
    return result, throttle_at


class RateLimited(Exception):
    def __init__(self, retry_after=None):
        self.retry_after = retry_after


RATING_VALUES = ("e", "q", "s")


def md5_of(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_log_table(conn):
    conn.execute(
        """CREATE TABLE IF NOT EXISTS e621_tagger_log (
            hash TEXT PRIMARY KEY,
            e621_post_id INTEGER,
            outcome TEXT NOT NULL,
            score REAL,
            at TEXT NOT NULL
        )"""
    )
    conn.commit()


def log_outcome(conn, post_hash, e621_id, outcome, score):
    conn.execute(
        "INSERT OR REPLACE INTO e621_tagger_log (hash, e621_post_id, outcome, score, at) VALUES (?, ?, ?, ?, ?)",
        (post_hash, e621_id, outcome, score, now_iso()),
    )
    conn.commit()


def adopt_tags(conn, post_id, tag_names, confidence):
    """Replace the post's placeholder tags with e621's tag list."""
    clean = [n.strip() for n in tag_names if n and n.strip()]
    for name in clean:
        conn.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (name,))
    # classify official e621 artists so the infobox Artist section picks them up
    hits = [n for n in clean if n in ARTIST_NAMES and n not in META_ARTIST_TAGS]
    if hits:
        conn.execute(
            "UPDATE tags SET category = 'artist', type = 1 WHERE name IN ({})".format(",".join("?" * len(hits))),
            hits,
        )
    rows = (
        conn.execute(
            "SELECT id FROM tags WHERE name IN ({})".format(",".join("?" * len(clean))),
            clean,
        ).fetchall()
        if clean
        else []
    )
    conn.execute("DELETE FROM post_tags WHERE post_id = ?", (post_id,))
    for (tag_id,) in rows:
        conn.execute(
            "INSERT OR REPLACE INTO post_tags (post_id, tag_id, confidence) VALUES (?, ?, ?)",
            (post_id, tag_id, confidence),
        )
    conn.execute("UPDATE posts SET tag_status = 'tagged' WHERE id = ?", (post_id,))


def process_post(conn, post, creds, args, throttle_at):
    login, key = creds
    post_id, post_hash, filename = post["id"], post["hash"], post["filename"]

    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext in VIDEO_EXTS:
        print(f"  post {post_id}: video file — skipping (iqdb indexes images only)")
        log_outcome(conn, post_hash, None, "skipped", None)
        return throttle_at

    uploads_dir = os.path.join(os.path.dirname(args.db_path), "..", "uploads")
    uploads_dir = os.path.normpath(uploads_dir)
    full = os.path.join(uploads_dir, post_hash)
    thumb = os.path.join(uploads_dir, f"thumb_{post_hash}.jpg")
    query_path = thumb if os.path.exists(thumb) else full
    if not os.path.exists(query_path):
        print(f"  post {post_id}: file missing on disk — skipping")
        log_outcome(conn, post_hash, None, "error", None)
        return throttle_at

    results = iqdb_query_with_backoff(query_path, login, key, throttle_at)
    if results is None:
        # transient failure: do NOT log a terminal outcome so the next run retries
        print(f"  post {post_id}: iqdb query failed — will retry next run")
        return throttle_at
    throttle_at = time.monotonic() + THROTTLE

    if not results:
        print(f"  post {post_id}: no similar posts on e621 — leaving tags alone")
        log_outcome(conn, post_hash, None, "none", None)
        return throttle_at

    local_md5 = md5_of(full if os.path.exists(full) else query_path)
    exact = next(
        (r for r in results if r.get("post", {}).get("files", {}).get("meta", {}).get("md5") == local_md5),
        None,
    )
    top = results[0]
    score = float(top.get("score") or 0)

    if exact is not None:
        pid = exact["post_id"]
        tags = exact.get("post", {}).get("tags") or []
        rating = (exact.get("post") or {}).get("rating")
        print(f"  post {post_id}: EXACT match e621 #{pid} (score {score:.1f}) — adopting {len(tags)} tags + linking")
        if not args.dry_run:
            adopt_tags(conn, post_id, tags, 1.0)
            conn.execute(
                "UPDATE posts SET e621_id = ?, source = COALESCE(source, ?) WHERE id = ?",
                (pid, f"https://e621.net/posts/{pid}", post_id),
            )
            if rating in RATING_VALUES:
                conn.execute("UPDATE posts SET rating = ? WHERE id = ?", (rating, post_id))
            conn.commit()
        log_outcome(conn, post_hash, pid, "tagged", score)
        return throttle_at

    if score >= args.min_score:
        pid = top["post_id"]
        tags = top.get("post", {}).get("tags") or []
        rating = (top.get("post") or {}).get("rating")
        print(f"  post {post_id}: SIMILAR match e621 #{pid} (score {score:.1f} >= {args.min_score}) — adopting {len(tags)} tags at 0.9")
        if not args.dry_run:
            adopt_tags(conn, post_id, tags, 0.9)
            conn.execute(
                "UPDATE posts SET source = COALESCE(source, ?) WHERE id = ?",
                (f"https://e621.net/posts/{pid}", post_id),
            )
            if rating in RATING_VALUES:
                conn.execute("UPDATE posts SET rating = ? WHERE id = ?", (rating, post_id))
            conn.commit()
        log_outcome(conn, post_hash, pid, "similar", score)
        return throttle_at

    print(f"  post {post_id}: best score {score:.1f} < {args.min_score} — not similar enough")
    log_outcome(conn, post_hash, top["post_id"], "weak", score)
    return throttle_at


def iqdb_query_with_backoff(path, login, key, throttle_at):
    delay = 5.0
    for attempt in range(4):
        try:
            out = iqdb_query(path, login, key, throttle_at)
            if isinstance(out, tuple):
                return out[0]
            return out
        except RateLimited as rl:
            wait = rl.retry_after or delay
            print(f"    rate limited — backing off {wait:.0f}s")
            time.sleep(wait)
            throttle_at = time.monotonic() + THROTTLE
            delay *= 3
    return None


def main():
    global THROTTLE
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("db_path")
    ap.add_argument("--limit", type=int, default=0, help="max posts per run (0 = all)")
    ap.add_argument("--post", type=int, action="append", default=[], help="force specific post id(s)")
    ap.add_argument("--min-score", type=float, default=85.0, help="iqdb score threshold for similar-match tag adoption")
    ap.add_argument("--throttle", type=float, default=2.0, help="seconds between iqdb queries")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true", help="reprocess hashes already in the log")
    ap.add_argument("--watch", action="store_true", help="keep running and pick up new posts")
    ap.add_argument("--interval", type=float, default=30.0, help="seconds between passes in --watch mode")
    ap.add_argument("--status", action="store_true", help="print the reverse-image-check result per post and exit (read-only)")
    args = ap.parse_args()
    THROTTLE = args.throttle

    global ARTIST_NAMES
    ARTIST_NAMES = load_artist_set(os.path.dirname(os.path.abspath(args.db_path)))

    if args.status:
        conn = sqlite3.connect(args.db_path, timeout=30)
        rows = conn.execute(
            """SELECT p.id, p.filename, COALESCE(l.outcome, 'pending'), l.score,
                      l.e621_post_id, l.at
               FROM posts p LEFT JOIN e621_tagger_log l ON l.hash = p.hash
               WHERE p.e621_id IS NULL OR l.hash IS NOT NULL
               ORDER BY p.id DESC LIMIT 50"""
        ).fetchall()
        conn.close()
        print(f"{'post':>5}  {'outcome':<8} {'score':>6}  {'e621':>9}  checked_at            filename")
        for pid, fn, outcome, score, eid, at in rows:
            s = f"{score:.1f}" if score is not None else "-"
            print(f"{pid:>5}  {outcome:<8} {s:>6}  {eid if eid else '-':>9}  {at or '-':<20} {fn}")
        return

    creds = load_config(os.path.dirname(os.path.abspath(args.db_path)))
    if not creds:
        print("No e621 account connected (data/e621_config.json). Connect via the UI or the API first.")
        sys.exit(1)

    lock_path = os.path.join(os.path.dirname(os.path.abspath(args.db_path)), "e621_tagger.pid")
    if not acquire_lock(lock_path):
        sys.exit(0)

    conn = sqlite3.connect(args.db_path, timeout=30)
    ensure_log_table(conn)

    def pass_once():
        if args.post:
            marks = ",".join("?" * len(args.post))
            rows = conn.execute(
                f"SELECT id, hash, filename FROM posts WHERE id IN ({marks})", args.post
            ).fetchall()
        else:
            # 'error' outcomes stay retryable; terminal ones are skipped
            done_marks = (
                ""
                if args.force
                else "AND hash NOT IN (SELECT hash FROM e621_tagger_log WHERE outcome IN ('tagged', 'similar', 'none', 'weak', 'skipped'))"
            )
            rows = conn.execute(
                f"SELECT id, hash, filename FROM posts WHERE e621_id IS NULL {done_marks} ORDER BY id",
            ).fetchall()
        if args.limit:
            rows = rows[: args.limit]
        if not rows:
            print("nothing to do")
            return True
        throttle_at = time.monotonic()
        for r in rows:
            post = {"id": r[0], "hash": r[1], "filename": r[2]}
            try:
                throttle_at = process_post(conn, post, creds, args, throttle_at)
            except Exception as e:  # keep the pass going
                print(f"  post {r[0]}: unexpected error: {e}")
                log_outcome(conn, r[1], None, "error", None)
        return True

    if not args.watch:
        pass_once()
        conn.close()
        return

    print(f"watching for unlinked posts every {args.interval:.0f}s — Ctrl-C to stop")
    while True:
        try:
            pass_once()
        except KeyboardInterrupt:
            raise
        except Exception as e:
            print("pass failed:", e)
        try:
            time.sleep(args.interval)
        except KeyboardInterrupt:
            conn.close()
            print("stopped")
            return


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("interrupted")
