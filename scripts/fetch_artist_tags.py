"""Fetch artist tags from e621 for all posts that have e621_ids.

This script queries the e621 API for each post and adds any artist tags
(tag names ending with "_(artist)") to the local database. It's safe to
run while the server is live (uses busy_timeout).

Rate limiting: e621 asks for ~1 request/second, so we throttle.

Usage:
    python -I scripts/fetch_artist_tags.py <db-path> [--limit N] [--dry-run]
"""

import argparse
import json
import sqlite3
import sys
import time
import urllib.request
import urllib.error


def fetch_post_tags(e621_id: int) -> list[str] | None:
    """Fetch tags for an e621 post. Returns list of tag names or None on error."""
    url = f"https://e621.net/posts/{e621_id}.json"
    req = urllib.request.Request(url, headers={"User-Agent": "LocalBooru/1.0"})

    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            data = json.loads(response.read().decode())
            return data.get("tags", [])
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None  # Post doesn't exist on e621
        raise
    except Exception as e:
        print(f"  Error fetching e621 #{e621_id}: {e}", file=sys.stderr)
        return None


def extract_artist_tags(tags: list[str]) -> list[str]:
    """Extract artist tags (names ending with "_(artist)") from a tag list."""
    return [t for t in tags if t.endswith("_(artist)")]


def ensure_tag_exists(cur: sqlite3.Cursor, tag_name: str) -> int:
    """Ensure a tag exists in the database. Returns its ID."""
    cur.execute(
        "INSERT OR IGNORE INTO tags (name, type, count) VALUES (?, 0, 0)",
        (tag_name,),
    )
    row = cur.execute(
        "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (tag_name,)
    ).fetchone()
    return row[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db_path", help="Path to booru.db")
    parser.add_argument("--limit", type=int, help="Process only N posts (for testing)")
    parser.add_argument("--dry-run", action="store_true", help="Show what would be done without writing")
    args = parser.parse_args()

    conn = sqlite3.connect(args.db_path, timeout=30)
    cur = conn.cursor()

    # Get all posts with e621_ids
    posts = cur.execute(
        "SELECT id, e621_id FROM posts WHERE e621_id IS NOT NULL ORDER BY id"
    ).fetchall()

    if args.limit:
        posts = posts[: args.limit]

    print(f"Processing {len(posts)} posts with e621 IDs...")
    if args.dry_run:
        print("(dry-run mode — no changes will be written)")

    stats = {
        "processed": 0,
        "artist_tags_found": 0,
        "artist_tags_added": 0,
        "posts_with_artists": 0,
        "errors": 0,
    }

    for post_id, e621_id in posts:
        stats["processed"] += 1

        if stats["processed"] % 50 == 0:
            print(f"  Progress: {stats['processed']}/{len(posts)} posts...")

        tags = fetch_post_tags(e621_id)
        if tags is None:
            continue  # Post not found or error

        artist_tags = extract_artist_tags(tags)
        if not artist_tags:
            continue

        stats["artist_tags_found"] += len(artist_tags)
        stats["posts_with_artists"] += 1

        if args.dry_run:
            print(f"  Post {post_id} (e621 #{e621_id}): would add {artist_tags}")
            continue

        # Add each artist tag
        for artist_name in artist_tags:
            tag_id = ensure_tag_exists(cur, artist_name)

            # Check if already linked
            existing = cur.execute(
                "SELECT 1 FROM post_tags WHERE post_id = ? AND tag_id = ?",
                (post_id, tag_id),
            ).fetchone()

            if not existing:
                cur.execute(
                    "INSERT INTO post_tags (post_id, tag_id, confidence) VALUES (?, ?, 1.0)",
                    (post_id, tag_id),
                )
                stats["artist_tags_added"] += 1

        # Update tag counts
        for artist_name in artist_tags:
            tag_id = cur.execute(
                "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (artist_name,)
            ).fetchone()[0]
            count = cur.execute(
                "SELECT COUNT(*) FROM post_tags WHERE tag_id = ?", (tag_id,)
            ).fetchone()[0]
            cur.execute("UPDATE tags SET count = ? WHERE id = ?", (count, tag_id))

        conn.commit()

        # Rate limiting: e621 asks for ~1 req/sec
        time.sleep(1.0)

    print("\n=== Summary ===")
    print(f"Posts processed: {stats['processed']}")
    print(f"Posts with artist tags: {stats['posts_with_artists']}")
    print(f"Artist tags found: {stats['artist_tags_found']}")
    print(f"Artist tags added to DB: {stats['artist_tags_added']}")
    print(f"Errors: {stats['errors']}")

    conn.close()


if __name__ == "__main__":
    main()