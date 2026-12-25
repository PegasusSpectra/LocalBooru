"""Apply rating tags to every post based on its rating column.

User's three-tier scheme (S=safe, Q=questionable, E=explicit); each post
gets both the long and short form of its rating:
    s -> rating:safe + rating:s
    q -> rating:questionable + rating:q
    e -> rating:explicit + rating:e
    g -> rating:safe (general maps to safe)
    unknown/other -> no rating tag

Creates all six tags up front. Idempotent — safe to re-run any time
(including after an import finishes) to pick up new posts.

    python -I scripts/tag_ratings.py <db-path>
"""

import sqlite3
import sys

MAPPING = {
    "g": ["rating:safe"],
    "s": ["rating:safe", "rating:s"],
    "q": ["rating:questionable", "rating:q"],
    "e": ["rating:explicit", "rating:e"],
}
ALL_TAGS = [
    "rating:safe", "rating:s", "rating:questionable", "rating:q",
    "rating:explicit", "rating:e",
]


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    conn = sqlite3.connect(sys.argv[1], timeout=30)
    cur = conn.cursor()

    # Create every tag up front
    for name in ALL_TAGS:
        cur.execute(
            "INSERT OR IGNORE INTO tags (name, type, count) VALUES (?, 0, 0)",
            (name,),
        )

    total_tagged = 0
    for rating, names in MAPPING.items():
        post_ids = [
            r[0] for r in cur.execute(
                "SELECT id FROM posts WHERE rating = ?", (rating,)
            )
        ]
        if not post_ids:
            continue
        for name in names:
            tag_id = cur.execute(
                "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (name,)
            ).fetchone()[0]
            cur.executemany(
                "INSERT OR IGNORE INTO post_tags (post_id, tag_id, confidence) "
                "VALUES (?, ?, 1.0)",
                [(pid, tag_id) for pid in post_ids],
            )
            total_tagged += cur.rowcount if cur.rowcount > 0 else len(post_ids)
        print(f"  rating '{rating}' ({len(post_ids)} posts) -> {', '.join(names)}")

    # Refresh counts on all rating tags
    for name in ALL_TAGS:
        tag_id = cur.execute(
            "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (name,)
        ).fetchone()[0]
        n = cur.execute(
            "SELECT COUNT(*) FROM post_tags WHERE tag_id = ?", (tag_id,)
        ).fetchone()[0]
        cur.execute("UPDATE tags SET count = ? WHERE id = ?", (n, tag_id))
    conn.commit()
    print(f"done — {total_tagged} tag assignments written")
    conn.close()


if __name__ == "__main__":
    main()