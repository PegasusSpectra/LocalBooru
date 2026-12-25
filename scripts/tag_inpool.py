"""Add the tag "inpool" to every post that belongs to at least one pool.

Safe to run while the server is live (SQLite busy_timeout handles the
importer's writes). Idempotent — re-run any time, including after an
import finishes, to pick up newly linked posts.

    python -I scripts/tag_inpool.py <db-path>
"""

import sqlite3
import sys

TAG = "inpool"


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    conn = sqlite3.connect(sys.argv[1], timeout=30)
    cur = conn.cursor()

    # The tag itself
    cur.execute(
        "INSERT OR IGNORE INTO tags (name, type, count) VALUES (?, 0, 0)",
        (TAG,),
    )
    tag_id = cur.execute(
        "SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (TAG,)
    ).fetchone()[0]

    # Every post referenced by any pool membership
    cur.execute(
        """
        INSERT OR IGNORE INTO post_tags (post_id, tag_id, confidence)
        SELECT DISTINCT pp.post_id, ?, 1.0 FROM pool_posts pp
        """,
        (tag_id,),
    )
    added = cur.rowcount

    # Keep the tag's post count accurate
    n = cur.execute(
        "SELECT COUNT(*) FROM post_tags WHERE tag_id = ?", (tag_id,)
    ).fetchone()[0]
    cur.execute("UPDATE tags SET count = ? WHERE id = ?", (n, tag_id))
    conn.commit()
    print(f"tag '{TAG}' (id {tag_id}): {added} newly tagged, {n} total in pools")
    conn.close()


if __name__ == "__main__":
    main()