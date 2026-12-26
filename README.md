# Local Booru

A local, self-hosted booru-style image board with e621 + Danbooru/Safebooru/Gelbooru/Konachan
import, a pool webcomic reader, and parallel downloads.
Backend in **Rust** (Actix-web), frontend in vanilla HTML/CSS/JS.

## Screenshots

<table>
  <tr>
    <td><img src="docs/images/gallery.png" alt="Gallery masonry grid" width="400"></td>
    <td><img src="docs/images/post-detail.png" alt="Post detail view" width="400"></td>
  </tr>
  <tr>
    <td><img src="docs/images/import-menu.png" alt="Board picker menu" width="400"></td>
    <td><img src="docs/images/import-dialog.png" alt="Danbooru import dialog" width="400"></td>
  </tr>
</table>

*Screenshots captured from a local instance; all shown posts are SFW Danbooru imports.*

[![Tests](https://img.shields.io/badge/tests-9%2F10%20passing-brightgreen)](turing_test.txt)

## Features

- **Upload** images via drag & drop or file picker (multipart API)
- **Auto-tagging** — background worker tags each upload (filename heuristics by default; ONNX model hook ready in `src/tagger.rs`)
- **e621 importer** — download posts by tag query or your favorites, with e621's own tags imported directly (no re-tagging needed)
- **Multi-board importer** — Danbooru, Safebooru, Gelbooru, and Konachan (NSFW included by default) through the same job system: tag search, progress, pause/resume/cancel
- **Pool webcomic reader** — import whole e621 pools (the pools behind your favorites) and read them as a continuous vertical comic strip
- **Favorites** — star posts locally (★), filter the gallery to starred posts
- **Inline tag editing** — add/remove tags on a post without re-tagging everything (counts stay correct)
- **Duplicate detection** — SHA-256 content hash across *all* boards (re-uploads/re-imports skip existing posts), plus a per-post "similar files" finder for re-encodes (matching dimensions + filesize)
- **Source filter** — filter the gallery by board (`e621`, `danbooru`, … or `local` uploads); every post carries its `source_site`
- **Job control** — pause, resume, or cancel any running import; in-flight downloads finish cleanly
- **Thumbnails** — auto-generated 256px JPEG for the gallery grid
- **Tag search** — `tag1 tag2 -tag3` syntax (include/exclude), autocomplete
- **Booru-style gallery** — masonry grid, infinite "load more", post detail view with tag confidence
- **SQLite storage** — bundled, zero external services (`data/booru.db`)

## Quick start

```sh
# Option 0: Install (builds the binary; installs Rust automatically if missing)
./install.sh        # Linux/macOS — works on x64 and ARM64 (native build)
install.bat         # Windows — x64 and ARM64 (ARM64 needs MSVC Build Tools)

# Option 1: Use the start script (asks about LAN hosting)
./start.sh          # Unix/Git Bash
start.bat           # Windows

# Option 2: Build & run manually
cargo build --release --bin booru
./target/release/booru   # → http://localhost:8080

# Or with npm scripts
npm install
npm run dev     # cargo watch (requires cargo-watch)
npm run build   # release build
npm run fmt     # prettier on static/
```

The installers will:
- Install the Rust toolchain via rustup if you don't have it
- Build the server binary natively (whatever CPU the machine has — x64 or ARM64)
- Create the runtime folders (`uploads/`, `models/`, `data/`, `static/`)
- On Windows, pick a working linker automatically: MSVC if installed, otherwise
  WinLibs mingw64 + the GNU toolchain (installed via winget if needed)

The start scripts will:
- Check if the server is already running (locale-independent port probe)
- Ask if you want to host on LAN (accessible from other devices)
- Start the e621 auto-tagger daemon (if Python 3 is available)
- Start the server with the appropriate configuration

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/posts` | List posts — `page`, `limit`, `query`, `rating`, `order`, `fav=1`, `site=` |
| POST | `/api/posts` | Upload (multipart field `file`) |
| GET | `/api/posts/:id` | Post + tags |
| PATCH | `/api/posts/:id` | Update rating/source/tags |
| DELETE | `/api/posts/:id` | Delete post + files |
| POST | `/api/posts/:id/favorite` | Star/unstar — `{"favorite": bool}` |
| POST | `/api/posts/:id/tags` | Add/remove tags — `{"add": [...], "remove": [...]}` |
| GET | `/api/posts/:id/duplicates` | Similar re-encodes (same dimensions + filesize) |
| GET | `/api/posts/:id/pools` | Pools this post belongs to |
| GET | `/api/posts/random` | Random post |
| GET | `/api/images/:hash` | Full image |
| GET | `/api/thumbs/:hash` | Thumbnail |
| GET | `/api/tags` | List tags — `page`, `limit`, `query`, `order` |
| GET | `/api/tags/autocomplete?q=` | Tag autocomplete |
| GET | `/api/tags/name/:name` | Tag by name |
| GET | `/api/tags/:id/posts` | Posts for a tag |
| GET | `/api/pools` | Imported pools (+ counts) |
| GET | `/api/pools/:id` | Pool metadata + posts in reading order |
| DELETE | `/api/pools/:id` | Remove a pool (keeps its posts) |
| POST | `/api/e621/import` | Start e621 import job (see below) |
| GET | `/api/boards` | Importable boards (id, name, nsfw, auth) |
| POST | `/api/import` | Start multi-board import job (see below) |
| GET/PUT/DELETE | `/api/boards/config` | Board account credentials (Gelbooru) |
| GET | `/api/jobs/:id` | Poll **any** import job status |
| POST | `/api/jobs/:id/pause\|resume\|cancel` | Control a running import |

## e621 import

### Account login

Connect your e621 account once (via the **e621** button in the header, or the
API) so favorites imports work without re-entering credentials:

```sh
# Check connection status (never returns the API key)
curl http://localhost:8080/api/e621/config

# Connect — verifies against e621, auto-detects your user ID, saves to
# data/e621_config.json
curl -X PUT http://localhost:8080/api/e621/config \
  -H "Content-Type: application/json" \
  -d '{"login":"yourname","api_key":"xxx"}'   # user_id optional

# Disconnect
curl -X DELETE http://localhost:8080/api/e621/config
```

The API key is found on e621.net under *My Info* while logged in. It's stored
in plaintext in `data/e621_config.json` (same as gallery-dl & friends) — keep
this machine trusted. It is never sent to the frontend or written to logs.

### Importing

Start a background import job, then poll for progress:

```sh
# By tag query (public, no account needed)
curl -X POST http://localhost:8080/api/e621/import \
  -H "Content-Type: application/json" \
  -d '{"mode":"tags","tags":"sunset beach","limit":20}'

# Favorites (uses your connected account automatically)
curl -X POST http://localhost:8080/api/e621/import \
  -H "Content-Type: application/json" \
  -d '{"mode":"favorites","limit":50}'

# Whole pools (the pools your favorites belong to) — discovered first via
# GET /api/e621/favorite-pools, then imported by id
curl -X POST http://localhost:8080/api/e621/import \
  -H "Content-Type: application/json" \
  -d '{"mode":"pools","pool_ids":[61242,55737]}'

# Poll
curl http://localhost:8080/api/e621/jobs/job-...
# → {"status":"running|paused|done|failed|cancelled","total":N,"done":N,
#    "skipped":N,"failed":N,"errors":[...]}

# Control a running job (takes effect between batches; in-flight downloads
# finish cleanly). Same endpoints for board imports via /api/jobs/:id/...
curl -X POST http://localhost:8080/api/e621/jobs/job-.../pause
curl -X POST http://localhost:8080/api/e621/jobs/job-.../resume
curl -X POST http://localhost:8080/api/e621/jobs/job-.../cancel
```

Imported posts keep e621's tags, rating, and source URL, and skip duplicates
by content hash. Images and videos are both downloaded at **max quality** (the
original file — never the sample/preview versions): jpg/png/gif/webp/avif up
to 25 MB, videos (webm/mp4/avi/mov/mkv) up to 200 MB. The frontend plays
videos inline (gallery preview on hover, full player in the post view) and
generates first-frame thumbnails for them via ffmpeg when available
(`winget install Gyan.FFmpeg`). Limits: 1–10000 posts per job — e621 serves
100 per page, so larger limits paginate automatically (up to 100 pages). The
frontend e621 dialog has the account section, both import modes, and a live
progress bar.

Search query syntax: space-separated tags, `+tag` to include, `-tag` to exclude.
Example: `sunset -beach +landscape`

### Sync button

The **⟳ Sync** button in the header (and *Menu → Sync e621* on mobile) runs a
real sync against e621: it starts a favorites import job, and because the
backend skips posts it already has by e621 id before any download, only newly
favorited posts are fetched. Progress shows in the bottom-right widget; when
finished the button reports `+N new` or `Up to date`. Requires a connected
e621 account (the button opens the connect dialog otherwise).

### Other quality-of-life bits

- Post view: on-screen **← Prev / Next →** buttons (same as ↑/↓ keys),
  **⧉ Copy tags** and **⬇ Download** (original file) actions
- Right-click a tag chip to search with that tag **excluded** (`-tag`)
- Drag & drop image files **anywhere** on the page to upload

### Pools (webcomic reader)

Every pool your favorites belong to can be imported whole — not just the
favorited post. In the e621 dialog switch to the **Pools** tab: it lists all
pools behind your favorites (with page counts); pick the ones you want and
import. Each pool downloads every post at max quality in the pool's own
reading order.

Open **Pools** in the header to browse imported pools and read them: pages
stack vertically as a continuous comic strip with page numbers, previous/next
buttons, and videos playing inline. Pool metadata lives in the `pools` /
`pool_posts` tables; removing a pool from the list keeps its pages in the
gallery.

API: `GET /api/pools` (list), `GET /api/pools/:id` (metadata + posts in
order), `GET /api/pools/:id/posts`, `DELETE /api/pools/:id`, and
`GET /api/e621/favorite-pools` (pools behind your favorites).

## Multi-board import (Danbooru / Safebooru / Gelbooru / Konachan)

Beyond e621, posts can be imported from four more boards through the same job
system — tag search, progress polling, pause/resume/cancel, parallel downloads:

| Board | NSFW | Account needed |
|-------|------|----------------|
| `danbooru` | yes (filter with `rating:` tags) | no |
| `safebooru` | no (SFW by policy) | no |
| `gelbooru` | yes | **yes** — api_key + user_id |
| `konachan` | yes (filter with `rating:` tags) | no |

```sh
# What's importable
curl http://localhost:8080/api/boards

# Start an import (empty tags = newest posts)
curl -X POST http://localhost:8080/api/import \
  -H "Content-Type: application/json" \
  -d '{"site":"danbooru","tags":"sunset beach","limit":20}'

# Poll / control — same job endpoints as e621 imports
curl http://localhost:8080/api/jobs/job-...
curl -X POST http://localhost:8080/api/jobs/job-.../cancel
```

**Gelbooru credentials** — Gelbooru blocked anonymous API access; it needs the
`api_key` and `user_id` from your account page (logged in → *Your Account*).
Save them once (verified against a live request before saving, stored in
`data/boards_config.json`, never returned by the API):

```sh
curl -X PUT http://localhost:8080/api/boards/config \
  -H "Content-Type: application/json" \
  -d '{"site":"gelbooru","api_key":"xxx","user_id":12345}'
curl http://localhost:8080/api/boards/config     # connection status
curl -X DELETE "http://localhost:8080/api/boards/config?site=gelbooru"
```

You can also pass `api_key`/`user_id` per import request instead of saving.

Imported posts keep the board's tags, rating (site letter `g`/`s`/`q`/`e`) and
source (artist URL, else the post page), and are stored as
`uploads/<sha256>` with filename `<site>-<id>.<ext>`. Dedup is twofold: by
content hash **across all boards**, and by `(source_site, external id)` per
board — re-importing the same query skips instantly. Every post carries its
`source_site`, which powers the gallery's source filter
(`GET /api/posts?site=gelbooru`, `site=local` for manual uploads) and the
source badges in the UI.

## Artist tags (infobox "Artist" section)

The post detail view splits tags into an **Artist** section and the general tag
list. The primary signal is e621's *official* tag category (`tags.category =
'artist'`), not the name — most e621 artists are plain usernames without any
`_(artist)` suffix, so a name heuristic misses them.

Categories are populated from `scripts/fetch_artist_tags.py`, which downloads
the official artist list from e621's tag API (resumable, checkpointed, ~1
req/s) and marks matching local tags (`category='artist', type=1`). Run it
after importing new posts to classify any new artist tags:

```sh
python -I scripts/fetch_artist_tags.py data/booru.db            # bulk + apply
python -I scripts/fetch_artist_tags.py data/booru.db --no-bulk  # apply only (cached)
python -I scripts/fetch_artist_tags.py data/booru.db --verify --verify-limit 500
                                                                # long-tail artists
```

Until it has run, the frontend falls back to name heuristics (`artist` in the
name or a `_(artist)` suffix), which only catches a small fraction of artists.

## e621 auto-tagger (local uploads)

Posts uploaded through the UI have no e621 link, so they only carry placeholder
filename-heuristic tags. `scripts/e621_tagger.py` fixes that **before** tagging
by running a background check against e621's official reverse-image-search
endpoint (`POST /iqdb_queries.json`, multipart upload + account key from
`data/e621_config.json`):

- **Exact match** (result md5 == local file md5): adopt e621's tags at
  confidence 1.0, link `posts.e621_id`, fill an empty `source`, carry over the rating
- **Similar match** (top score >= `--min-score`, default 85; byte-identical
  content measures ~87–98 from a thumbnail): adopt the closest post's tags at
  confidence 0.9 and its rating, attribute it via `source` — no link, since the
  bytes differ
- **No match**: post untouched; outcome logged so it isn't queried again
  (`none` = e621 returned zero similar posts, `weak` = best match below the threshold,
  with its score recorded for inspection)

Adopted tags replace the placeholder tags. Any adopted tag that is an official
e621 artist (per the cached `data/e621_artist_tags.json` list from
`fetch_artist_tags.py`) is classified `category='artist'` on adoption, so it
shows up in the infobox Artist section; e621's meta/placeholder tags
(`unknown_artist`, `sound_warning`, …) are excluded via the same blocklist as
`fetch_artist_tags.py`. Other existing tag categories are preserved. Processed hashes live in a sidecar table
`e621_tagger_log` (`--force` reprocesses).

```sh
python -I scripts/e621_tagger.py data/booru.db              # one pass over unlinked posts
python -I scripts/e621_tagger.py data/booru.db --dry-run    # preview only
python -I scripts/e621_tagger.py data/booru.db --watch      # background daemon (30s passes)
python -I scripts/e621_tagger.py data/booru.db --post 42    # force one post
python -I scripts/e621_tagger.py data/booru.db --status     # per-post check results (read-only)
```

`--status` prints a table of every unlinked post with its reverse-image-check outcome
(`pending` / `none` / `weak` / `similar` / `tagged`), best score, matched e621 id and
timestamp — useful to confirm the background check actually ran for an upload.

`start.bat` / `start.sh` launch the `--watch` daemon automatically alongside the server, so new
uploads get their background check within one poll interval — no manual step. A pidfile guard in
`data/e621_tagger.pid` makes duplicate instances exit immediately; stale locks (process gone) are
taken over on next start.

Posts whose content has **no counterpart on e621** (e.g. AI-generated art) log outcome `none`
and keep their upload-time heuristic tags — there is nothing for the tagger to borrow.

e621 rate-limits this endpoint hard (~2 req/s, 429s even at 1 req/s after a
while): the script sleeps `--throttle` seconds (default 2.0) between queries and
backs off exponentially on 429/503.

## Auto-tagging

The tagger is a background tokio worker (`src/tagger.rs`) fed by an mpsc channel on
upload. Current default: heuristic tags derived from filename + image properties
(landscape/portrait, resolution, filesize class).

To plug in a real model (e.g. a WD14 ONNX tagger via the `ort` crate):

1. Add `ort` to `Cargo.toml`
2. Drop your model + `selected_tags.csv` into `models/`
3. Implement `Tagger::model_tag()` — the CSV loader (`load_tag_names`) is already there

## Storage layout

```
uploads/<sha256>          full image (no extension)
uploads/thumb_<sha256>.jpg  thumbnail
data/booru.db             SQLite database
models/                   optional ONNX model files
```

## Notes

- Windows GNU toolchain: if `dlltool` fails with `CreateProcess`, the rustup
  self-contained binutils is missing `as.exe`. `install.bat` handles this
  automatically (detects MSVC, else uses/installs WinLibs mingw64); for manual
  builds, put a full MinGW-w64 (e.g. WinLibs) `bin` on PATH.
- Windows ARM64 has no GNU toolchain — `install.ps1` requires MSVC Build Tools
  there (`winget install Microsoft.VisualStudio.2022.BuildTools` with the C++
  workload) and prints the exact command if they're missing.
- All Python scripts in `scripts/` are stdlib-only — no pip packages needed.

## License

LocalBooru is free software: you can redistribute it and/or modify it under the
terms of the **GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version** — see [LICENSE](LICENSE).

Copyright (c) 2026 PegasusSpectra

This program is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
PARTICULAR PURPOSE. See the GPL for details.

Modified versions are welcome — we ask that you submit them as pull requests to
this repository so the project stays in one place (see
[CONTRIBUTING.md](CONTRIBUTING.md)). Note that this is a community request, not
a legal requirement: the GPL obliges you to share the source of modifications
with the people you distribute to (or who run a modified server), but you may
do so from your own fork.