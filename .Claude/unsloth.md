# Backend Spec — Booru QOL Features (for Claude Code)

Frontend is already fully wired for these features (static/app.js, static/index.html,
static/style.css). Only the Rust backend side is needed. Stack: actix-web + rusqlite
(SQLite, WAL), models in src/models.rs, DB layer in src/db.rs, routes in src/routes/.

## 1. Favorites (starred posts)
- Migration in `run_migrations()`: `ALTER TABLE posts ADD COLUMN favorite INTEGER DEFAULT 0`
  (guard with `pragma_table_info('posts')`, same pattern as `e621_id`), plus index on `favorite`.
- `POST_SELECT` + `post_from_row` + the inline SELECT in `list_posts`: add `favorite` column;
  `Post.favorite: bool` (read as `row.get::<_, i64>(13)? != 0`).
- `list_posts(..., fav_only: bool)`: extra WHERE `p.favorite = 1` when set.
- `GET /api/posts` accepts `fav=1` (or `fav=true`).
- `Db::set_favorite(post_id, bool)` + route `POST /api/posts/{id}/favorite` body `{ "favorite": bool }`
  → `{ "ok": true, "favorite": bool }`.

## 2. Tag editing (inline + bulk)
- Route `POST /api/posts/{id}/tags` body `{ "add": [names], "remove": [names] }` → `{ "ok", "added", "removed", "post" }`.
- `Db::add_post_tags(post_id, names)`: upsert tag rows (INSERT OR IGNORE), link in post_tags with
  confidence 1.0 ONLY if not already linked, `tags.count += 1` only for newly created links.
  Do NOT reuse `set_post_tags` (it replaces everything and double-counts).
- `Db::remove_post_tag(post_id, name)`: unlink, `tags.count = MAX(count-1, 0)`, delete the tag row
  when no post references it anymore. Preserve category/confidence of existing tags.

## 3. Duplicate detection
- `Db::find_similar_files(post_id)`: other posts with identical `width`, `height`, `filesize`
  but different id/hash (likely re-encodes). Skip when width/filesize are NULL.
- Route `GET /api/posts/{id}/duplicates` → `{ "duplicates": [{id, hash, filename}, ...] }`.

## 4. e621 import job control (pause / resume / cancel)
- `ImportJob` (src/e621.rs): add `paused: bool`, `cancelled: bool` (serde default false).
  Status values: `running | paused | done | failed | cancelled`.
- Helper `wait_for_control(registry, job_id) -> bool`: poll every ~400ms; return false when
  cancelled or job vanished; block while paused.
- Call it between batches in `run_import` (both the page-fetch loop and the download-batch loop)
  and in `run_pool_import` (per pool and per batch). On false: set status `cancelled`, return Ok.
- Routes: `POST /api/e621/jobs/{id}/pause` (status running→paused), `/resume` (paused→running),
  `/cancel` (sets cancelled; takes effect after current batch). In-flight downloads finish cleanly.

## Frontend already expects (do not change frontend)
- `post.favorite` on every Post JSON; `?fav=1` gallery filter; ★ badge + "★ Favorites" tab.
- Tag chips with × remove + "+ add tag" input on the post page; bulk bar (+Tag/-Tag/★/Delete)
  loops the per-post endpoints above.
- Sidebar "Duplicates" row from the duplicates endpoint.
- Import widget Pause/Resume/Cancel buttons hitting the job-control endpoints; pollers already
  handle `paused`/`cancelled` statuses.

## 5. Multi-board import (Danbooru / Safebooru / Gelbooru / Konachan) — BACKEND DONE
Stack added: `src/boards.rs` (site catalog + normalized API fetching), `src/routes/import.rs`
(generic import job). Jobs share the e621 job registry, so pause/resume/cancel/polling work
identically. Frontend still TODO (unsloth):

- `GET /api/boards` → `{ boards: [{id, name, base_url, nsfw, auth}] }`.
  ids: `danbooru`, `safebooru` (nsfw:false), `gelbooru` (auth:true), `konachan` (nsfw:true).
- `POST /api/import` body `{ site, tags?, limit?, parallel?, api_key?, user_id? }`
  → `202 { job_id, site }`. `tags` empty = newest posts. Job status via
  `GET /api/jobs/{id}` (neutral alias of `/api/e621/jobs/{id}`; same for
  `/api/jobs/{id}/pause|resume|cancel`). Same ImportJob JSON: status
  `running|paused|done|failed|cancelled`, total/done/skipped/failed/errors.
- Gelbooru locked anonymous API access (401). It needs the account's api_key +
  user_id (both on the gelbooru account page):
  - `GET /api/boards/config` → `{ configs: [{site, connected, user_id?}] }` (never the key)
  - `PUT /api/boards/config` body `{ site, api_key, user_id? }` → verifies against a live
    request, then saves to `data/boards_config.json`; 400 if invalid
  - `DELETE /api/boards/config?site=gelbooru` → forget
  - Per-request `api_key`/`user_id` on `POST /api/import` override the saved ones.
  - Importing gelbooru without credentials → 400 with a helpful message.
- **Source filter (top bar)**: `GET /api/posts` now accepts `site=<id>` (`e621`,
  `danbooru`, `safebooru`, `gelbooru`, `konachan`) or `site=local` (manual uploads).
  Every Post JSON now includes `source_site: string|null` — use it for a source badge
  on cards and the top-bar filter chips. Works combined with `fav=1`, `query=`, `rating=`, `order=`.
- Imported posts: filename `<site>-<extId>.<ext>`, rating = site letter (g/s/q/e),
  source = artist URL or the post page, tags imported at confidence 1.0, tag_status done.
  Dedup: by (site, external id) and by content hash across all sites.

## Build environment note (this machine)
- No MSVC linker installed; rustup GNU toolchain's self-contained binutils is incomplete
  (dlltool fails: CreateProcess). A full WinLibs mingw64 exists at
  `appdata/Local/Microsoft/WinGet/Packages/BrechtSanders.WinLibs.POSIX.UCRT_.../mingw64/bin`
  (installed relative to the project dir by winget). Build with:
  PATH prepend that dir + `cargo +stable-x86_64-pc-windows-gnu build --target x86_64-pc-windows-gnu`.
- Server runs from `target/release/booru.exe` via start.bat (port 8080).
