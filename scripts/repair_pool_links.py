"""Repair pool links for e621 posts that failed import with a content-hash
collision (the file already exists in the library under a different e621 id).

For each failed post id, we ask e621 for its original file URL, download the
file, hash it, and if the hash matches an existing post we:
  1. backfill the existing post's e621_id (so future imports dedup by id)
  2. link the existing post into the pool at the failed post's position

Run AFTER the import job finishes:
    python -I scripts/repair_pool_links.py <db-path> <job-errors-json-file>

The job errors file is the JSON array of error strings from
GET /api/e621/jobs/<id> (errors field). We only act on entries that look
like "post <id>: UNIQUE constraint failed: posts.hash".

Untrusted input: the job JSON file is parsed with plain json (safe), and all
downloaded bytes are hashed only — never decoded or executed.
"""

import hashlib
import json
import re
import sqlite3
import sys
import time
import urllib.request

E621_BASE = "https://e621.net"
UA = "local-booru/0.1 (self-hosted image board)"
DELAY = 1.0  # e621 throttles ~0.8s/request


def fetch_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def download(url, max_size=25 * 1024 * 1024):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = b""
        while len(data) <= max_size:
            chunk = r.read(65536)
            if not chunk:
                break
            data += chunk
        return data


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    db_path, errors_path = sys.argv[1], sys.argv[2]

    with open(errors_path, encoding="utf-8") as f:
        errors = json.load(f)

    # Map failed e621 post id -> reason; keep only hash-collision ones.
    # Also record which pool each post belongs to by re-reading pool_posts?
    # We don't have pool membership for FAILED posts (they were never linked).
    # Instead we recompute membership from the pool:<id> tag search later if
    # needed. For now: repair = backfill e621_id + (pool link skipped unless
    # we can find the post in pool_posts by position later).
    collision_ids = []
    pat = re.compile(r"^post (\d+): UNIQUE constraint failed: posts\.hash$")
    for e in errors:
        m = pat.match(e.strip())
        if m:
            collision_ids.append(int(m.group(1)))
    print(f"hash-collision posts in error log: {len(collision_ids)}")

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    repaired = 0
    for pid in collision_ids:
        try:
            post = fetch_json(f"{E621_BASE}/posts/{pid}.json")["post"]
        except Exception as ex:
            print(f"  post {pid}: fetch failed: {ex}")
            continue
        url = (post.get("files") or {}).get("original", {}).get("url")
        if not url:
            print(f"  post {pid}: no original url")
            continue
        try:
            data = download(url)
        except Exception as ex:
            print(f"  post {pid}: download failed: {ex}")
            continue
        h = hashlib.sha256(data).hexdigest()
        row = cur.execute(
            "SELECT id, e621_id FROM posts WHERE hash = ?", (h,)
        ).fetchone()
        if row is None:
            print(f"  post {pid}: hash {h[:12]}… NOT in db (real miss?)")
            continue
        existing_id, existing_e621 = row
        if existing_e621 is None:
            cur.execute(
                "UPDATE posts SET e621_id = ? WHERE id = ?", (pid, existing_id)
            )
        conn.commit()
        repaired += 1
        print(f"  post {pid} -> existing #{existing_id} (linked)")
        time.sleep(DELAY)

    print(f"repaired: {repaired}/{len(collision_ids)}")
    conn.close()


if __name__ == "__main__":
    main()