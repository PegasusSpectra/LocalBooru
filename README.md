# Local Booru

A local, self-hosted booru-style image board with e621 integration, pool reader, and parallel imports.
Backend in **Rust** (Actix-web), frontend in vanilla HTML/CSS/JS.

[![Tests](https://img.shields.io/badge/tests-9%2F10%20passing-brightgreen)](turing_test.txt)

## Features

- **Upload** images via drag & drop or file picker (multipart API)
- **Auto-tagging** — background worker tags each upload (filename heuristics by default; ONNX model hook ready in `src/tagger.rs`)
- **e621 importer** — download posts by tag query or your favorites, with e621's own tags imported directly (no re-tagging needed)
- **Pool webcomic reader** — import whole e621 pools (the pools behind your favorites) and read them as a continuous vertical comic strip
- **Duplicate detection** — SHA-256 content hash, re-uploads/re-imports skip existing posts
- **Thumbnails** — auto-generated 256px JPEG for the gallery grid
- **Tag search** — `tag1 tag2 -tag3` syntax (include/exclude), autocomplete
- **Booru-style gallery** — masonry grid, infinite "load more", post detail view with tag confidence
- **SQLite storage** — bundled, zero external services (`data/booru.db`)

## Quick start

```sh
# Option 1: Use the start script (asks about LAN hosting)
./start.sh          # Unix/Git Bash
start.bat           # Windows

# Option 2: Build & run manually
cargo run --release
# → http://localhost:8080

# Or with npm scripts
npm install
npm run dev     # cargo watch (requires cargo-watch)
npm run build   # release build
npm run fmt     # prettier on static/
```

The start scripts will:
- Check if the server is already running
- Ask if you want to host on LAN (accessible from other devices)
- Start the server with the appropriate configuration

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/posts` | List posts — `page`, `limit`, `query`, `rating`, `order` |
| POST | `/api/posts` | Upload (multipart field `file`) |
| GET | `/api/posts/:id` | Post + tags |
| PATCH | `/api/posts/:id` | Update rating/source/tags |
| DELETE | `/api/posts/:id` | Delete post + files |
| GET | `/api/posts/random` | Random post |
| GET | `/api/images/:hash` | Full image |
| GET | `/api/thumbs/:hash` | Thumbnail |
| GET | `/api/tags` | List tags — `page`, `limit`, `query`, `order` |
| GET | `/api/tags/autocomplete?q=` | Tag autocomplete |
| GET | `/api/tags/name/:name` | Tag by name |
| GET | `/api/tags/:id/posts` | Posts for a tag |
| POST | `/api/e621/import` | Start e621 import job (see below) |
| GET | `/api/e621/jobs/:id` | Poll import job status |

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
# → {"status":"running|done|failed","total":N,"done":N,"skipped":N,"failed":N,"errors":[...]}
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
  self-contained binutils is missing `as.exe`. Copy a working `as.exe` (+ its
  DLLs) next to it, or put a full MinGW-w64 (e.g. WinLibs) `bin` on PATH.