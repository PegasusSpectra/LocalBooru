//! Generic multi-board import (Danbooru / Safebooru / Gelbooru / Konachan).
//!
//! Shares the e621 job registry, so jobs started here are polled, paused,
//! resumed and cancelled through the same `/api/e621/jobs/{id}...` endpoints
//! (also aliased as `/api/jobs/{id}...` — see main.rs).

use actix_web::{web, HttpResponse};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tracing::{error, info};

use crate::boards::{self, BoardPost, BoardSite};
use crate::db::Db;
use crate::e621::*;
use crate::models::ApiError;
use crate::routes::e621::wait_for_control;

/// Image extensions we import + decode for dimensions
const ALLOWED_EXTS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"];
/// Safety valve so a broken limit can't spin forever.
const MAX_PAGES: i64 = 100;
/// All four APIs cap a page at 100 records
const PAGE_SIZE: i64 = 100;
/// Be polite to the sites between listing pages
const DELAY_BETWEEN_PAGES: Duration = Duration::from_millis(700);
/// Rate limit between download batches
const DELAY_BETWEEN_DOWNLOADS: Duration = Duration::from_millis(150);

#[derive(Deserialize)]
pub struct BoardImportRequest {
    /// One of the ids from GET /api/boards
    pub site: String,
    /// Tag query (space-separated, booru syntax). Empty = newest posts.
    #[serde(default)]
    pub tags: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// Parallel download batches (default 5, max 10)
    #[serde(default)]
    pub parallel: Option<usize>,
    /// Gelbooru credentials — override the saved ones for this job only
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub user_id: Option<i64>,
}

/// GET /api/boards — the importable sites (for the frontend's source picker).
pub async fn list_boards() -> HttpResponse {
    HttpResponse::Ok().json(serde_json::json!({ "boards": boards::BOARDS }))
}

/// POST /api/import — start a background import job from any supported board.
pub async fn import_posts(
    db: web::Data<Db>,
    registry: web::Data<JobRegistry>,
    body: web::Json<BoardImportRequest>,
) -> HttpResponse {
    let req = body.into_inner();

    let site = match boards::find_board(req.site.trim()) {
        Ok(s) => s,
        Err(e) => {
            return HttpResponse::BadRequest().json(ApiError { error: e.to_string() });
        }
    };

    let tags = req.tags.as_deref().map(str::trim).unwrap_or("").to_string();
    let limit = req.limit.unwrap_or(20).clamp(1, 10_000);
    let parallel = req.parallel.unwrap_or(5).clamp(1, 10);

    // Credentials: request-level override wins, else the saved account
    let req_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let creds = match req_key {
        Some(api_key) => Some(boards::BoardCreds {
            api_key,
            user_id: req.user_id,
        }),
        None => boards::get_creds(site.id),
    };
    if site.auth && creds.is_none() {
        return HttpResponse::BadRequest().json(ApiError {
            error: format!(
                "{} requires an API key — save it via PUT /api/boards/config or pass api_key/user_id in the request",
                site.name
            ),
        });
    }

    let job_id = new_job_id();
    {
        let mut reg = registry.lock().unwrap();
        reg.insert(
            job_id.clone(),
            ImportJob {
                id: job_id.clone(),
                status: "running".to_string(),
                total: 0,
                done: 0,
                skipped: 0,
                failed: 0,
                errors: vec![],
                paused: false,
                cancelled: false,
            },
        );
    }

    let db2 = db.get_ref().clone();
    let registry2: JobRegistry = registry.get_ref().clone();
    let job_id_for_task = job_id.clone();
    let registry_for_err = registry2.clone();

    info!(
        "Started {} import job {} (tags='{}', limit={}, parallel={})",
        site.id, job_id, tags, limit, parallel
    );

    tokio::spawn(async move {
        if let Err(e) =
            run_board_import(db2, registry2, job_id_for_task.clone(), site, tags, limit, parallel, creds).await
        {
            error!("{} import job {} failed: {}", site.id, job_id_for_task, e);
            set_job(&registry_for_err, &job_id_for_task, |j| {
                j.status = "failed".to_string();
                record_error(j, e.to_string());
            });
        }
    });

    HttpResponse::Accepted().json(serde_json::json!({ "job_id": job_id, "site": site.id }))
}

// ---- Board account config (Gelbooru credentials) ----

#[derive(Deserialize)]
pub struct BoardConfigRequest {
    pub site: String,
    pub api_key: String,
    #[serde(default)]
    pub user_id: Option<i64>,
}

#[derive(Serialize)]
struct BoardConfigResponse {
    site: String,
    connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<i64>,
}

/// GET /api/boards/config — connection status per site (never returns keys).
pub async fn get_board_config() -> HttpResponse {
    HttpResponse::Ok().json(serde_json::json!({
        "configs": boards::conn_statuses()
    }))
}

/// PUT /api/boards/config — verify the credentials against a live API request,
/// then save them for future imports.
pub async fn put_board_config(body: web::Json<BoardConfigRequest>) -> HttpResponse {
    let site = match boards::find_board(body.site.trim()) {
        Ok(s) => s,
        Err(e) => {
            return HttpResponse::BadRequest().json(ApiError { error: e.to_string() });
        }
    };
    let api_key = body.api_key.trim().to_string();
    if api_key.is_empty() {
        return HttpResponse::BadRequest().json(ApiError {
            error: "api_key is required".to_string(),
        });
    }
    if !site.auth {
        return HttpResponse::BadRequest().json(ApiError {
            error: format!("{} does not require credentials", site.name),
        });
    }

    let creds = boards::BoardCreds {
        api_key,
        user_id: body.user_id,
    };

    // Verify with a real request so bad keys fail here, not mid-import
    let client = match boards::build_board_client() {
        Ok(c) => c,
        Err(e) => {
            return HttpResponse::InternalServerError().json(ApiError {
                error: format!("failed to build HTTP client: {}", e),
            })
        }
    };
    if let Err(e) = boards::fetch_page(&client, &site, "", 1, 1, Some(&creds)).await {
        return HttpResponse::BadRequest().json(ApiError {
            error: format!("credentials did not work: {}", e),
        });
    }

    let mut configs = boards::load_configs();
    configs.insert(site.id.to_string(), creds.clone());
    if let Err(e) = boards::save_configs(&configs) {
        return HttpResponse::InternalServerError().json(ApiError {
            error: format!("credentials are valid but saving failed: {}", e),
        });
    }

    info!("{} board credentials saved", site.id);
    HttpResponse::Ok().json(BoardConfigResponse {
        site: site.id.to_string(),
        connected: true,
        user_id: creds.user_id,
    })
}

/// DELETE /api/boards/config?site=<id> — forget saved credentials.
pub async fn delete_board_config(
    query: web::Query<std::collections::HashMap<String, String>>,
) -> HttpResponse {
    let site_id = query.get("site").map(|s| s.as_str()).unwrap_or("");
    let mut configs = boards::load_configs();
    if configs.remove(site_id).is_none() {
        return HttpResponse::NotFound().json(ApiError {
            error: format!("no saved credentials for '{}'", site_id),
        });
    }
    if let Err(e) = boards::save_configs(&configs) {
        return HttpResponse::InternalServerError().json(ApiError {
            error: format!("failed to save config: {}", e),
        });
    }
    info!("{} board credentials removed", site_id);
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}

// ---- Background job ----

async fn run_board_import(
    db: Db,
    registry: JobRegistry,
    job_id: String,
    site: BoardSite,
    tags: String,
    limit: i64,
    parallel: usize,
    creds: Option<boards::BoardCreds>,
) -> Result<()> {
    let client = boards::build_board_client()?;

    // Page through the listing until the limit is reached or the API runs out.
    let mut posts: Vec<BoardPost> = Vec::new();
    let mut page = 1i64;
    while (posts.len() as i64) < limit && page <= MAX_PAGES {
        if !wait_for_control(&registry, &job_id).await {
            set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
            info!("{} job {} cancelled during fetch", site.id, job_id);
            return Ok(());
        }
        let batch = boards::fetch_page(&client, &site, &tags, page, PAGE_SIZE, creds.as_ref()).await?;
        let batch_len = batch.len();
        posts.extend(batch);
        if batch_len < PAGE_SIZE as usize {
            break; // last page (also covers APIs that cap pages lower)
        }
        page += 1;
        tokio::time::sleep(DELAY_BETWEEN_PAGES).await;
    }
    posts.truncate(limit as usize);

    info!(
        "job {}: {} — fetched {} posts (limit={}, {} pages)",
        job_id,
        site.id,
        posts.len(),
        limit,
        page
    );
    set_job(&registry, &job_id, |j| j.total = posts.len() as i64);

    // Process posts in parallel batches
    for batch in posts.chunks(parallel) {
        if !wait_for_control(&registry, &job_id).await {
            set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
            info!("job {} cancelled", job_id);
            return Ok(());
        }
        let mut handles = vec![];

        for post in batch {
            let db2 = db.clone();
            let client2 = client.clone();
            let post2 = post.clone();
            let job_id2 = job_id.clone();
            let registry2 = registry.clone();

            let handle = tokio::spawn(async move {
                match import_board_post(&db2, &client2, &post2, &site).await {
                    Ok(BoardOutcome::Imported) => {
                        set_job(&registry2, &job_id2, |j| j.done += 1);
                    }
                    Ok(BoardOutcome::Skipped(reason)) => {
                        set_job(&registry2, &job_id2, |j| {
                            j.skipped += 1;
                            record_error(j, format!("post {}: {}", post2.ext_id, reason));
                        });
                    }
                    Err(e) => {
                        set_job(&registry2, &job_id2, |j| {
                            j.failed += 1;
                            record_error(j, format!("post {}: {}", post2.ext_id, e));
                        });
                    }
                }
            });

            handles.push(handle);
        }

        for handle in handles {
            let _ = handle.await;
        }

        tokio::time::sleep(DELAY_BETWEEN_DOWNLOADS).await;
    }

    set_job(&registry, &job_id, |j| j.status = "done".to_string());
    info!("job {} finished", job_id);
    Ok(())
}

enum BoardOutcome {
    Imported,
    Skipped(String),
}

async fn import_board_post(
    db: &Db,
    client: &reqwest::Client,
    post: &BoardPost,
    site: &BoardSite,
) -> Result<BoardOutcome> {
    // Fast path: skip posts already imported from this site (dedup by source
    // id, before any network work).
    if let Some(existing) = db.get_post_by_source(site.id, post.ext_id)? {
        return Ok(BoardOutcome::Skipped(format!(
            "duplicate (#{} — already imported from {})",
            existing.id, site.id
        )));
    }

    // Extension comes from the file URL (strip any query string)
    let url_path = post
        .file_url
        .split(['?', '#'])
        .next()
        .unwrap_or(&post.file_url);
    let ext = url_path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_lowercase();
    let is_video = VIDEO_EXTS.contains(&ext.as_str());
    if !is_video && !ALLOWED_EXTS.contains(&ext.as_str()) {
        return Ok(BoardOutcome::Skipped(format!(
            "unsupported file type .{}",
            ext
        )));
    }
    let max_size = if is_video {
        MAX_VIDEO_SIZE
    } else {
        MAX_FILE_SIZE
    };
    if let Some(sz) = post.file_size {
        if sz > max_size {
            return Ok(BoardOutcome::Skipped("file too large".to_string()));
        }
    }

    let bytes = download_file_with_cap(client, &post.file_url, max_size).await?;

    // Dedup by content hash (catches the same file posted to multiple boards)
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let hash = format!("{:x}", hasher.finalize());
    if let Some(existing) = db.get_post_by_hash(&hash)? {
        return Ok(BoardOutcome::Skipped(format!(
            "duplicate (#{} — same content)",
            existing.id
        )));
    }

    // Images: decode to validate + get dimensions. Videos: store as-is.
    let (width, height, mime) = if is_video {
        let m = match ext.as_str() {
            "webm" => "video/webm",
            "mp4" => "video/mp4",
            "avi" => "video/x-msvideo",
            "mov" => "video/quicktime",
            "mkv" => "video/x-matroska",
            _ => "video/octet-stream",
        };
        (post.width, post.height, m.to_string())
    } else {
        match image::load_from_memory(&bytes) {
            Ok(img) => {
                let m = image::guess_format(&bytes)
                    .map(|f| format!("{:?}", f).to_lowercase())
                    .unwrap_or_else(|_| format!("image/{}", ext));
                (Some(img.width() as i64), Some(img.height() as i64), m)
            }
            Err(_) => return Ok(BoardOutcome::Skipped("could not decode image".to_string())),
        }
    };

    // Storage is extensionless (uploads/<hash>); the filename keeps the
    // site + source id so the origin stays visible: "<site>-<id>.<ext>"
    let stored_filename = format!("{}-{}.{}", site.id, post.ext_id, ext);
    std::fs::write(format!("uploads/{}", hash), &bytes)?;

    // Thumbnail (non-fatal on failure); videos get a first-frame still via
    // ffmpeg when available, otherwise the video itself is served.
    let thumb_path = format!("uploads/thumb_{}.jpg", hash);
    let thumb_ok = if is_video {
        crate::tagger::generate_video_thumbnail(&format!("uploads/{}", hash), &thumb_path)
    } else {
        crate::tagger::generate_thumbnail(&format!("uploads/{}", hash), &thumb_path, 256).is_ok()
    };
    if !thumb_ok {
        tracing::warn!(
            "no thumbnail for {} post {} (.{} — install ffmpeg for video thumbnails)",
            site.id,
            post.ext_id,
            ext
        );
    }

    let post_id = db.insert_post(
        &hash,
        &stored_filename,
        width,
        height,
        Some(bytes.len() as i64),
        Some(&mime),
        Some(site.id),
        Some(post.ext_id),
    )?;

    // Import the site's tags (flat list — no categories in these APIs)
    if !post.tags.is_empty() {
        let tag_tuples: Vec<(String, Option<String>, f64)> =
            post.tags.iter().map(|t| (t.clone(), None, 1.0)).collect();
        db.set_post_tags(post_id, &tag_tuples)?;
    }

    // Rating (site letter, e.g. "e"/"q"/"s") + source (artist URL if the post
    // carries one, otherwise the post page on the site)
    let rating = post.rating.as_deref().unwrap_or("unknown");
    let source = post.source.clone().unwrap_or_else(|| post.post_url.clone());
    db.update_post(post_id, Some(rating), Some(&source))?;

    // Mark as tagged so the heuristic worker skips it
    db.set_tag_status(post_id, "done")?;

    Ok(BoardOutcome::Imported)
}