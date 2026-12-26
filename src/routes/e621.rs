use actix_web::{web, HttpResponse};
use anyhow::Result;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tracing::{error, info};

use crate::db::Db;
use crate::e621;
use crate::e621::*;
use crate::models::ApiError;

const ALLOWED_EXTS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "avif"];
/// Video extensions downloaded as-is (max quality original file).
const ALLOWED_VIDEO_EXTS: &[&str] = &["webm", "mp4", "avi", "mov", "mkv"];
/// Safety valve so a broken limit can't spin forever.
const MAX_PAGES: i64 = 100;
const DELAY_BETWEEN_DOWNLOADS: Duration = Duration::from_millis(150);

#[derive(Deserialize)]
pub struct ImportRequest {
    /// "tags", "favorites", or "pools"
    pub mode: String,
    #[serde(default)]
    pub tags: Option<String>,
    /// e621 pool ids (mode "pools" only)
    #[serde(default)]
    pub pool_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub user_id: Option<i64>,
    #[serde(default)]
    pub login: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// Parallel download batches (default 5, max 10)
    #[serde(default)]
    pub parallel: Option<usize>,
}

/// POST /api/e621/import — start a background import job.
pub async fn import(
    db: web::Data<Db>,
    registry: web::Data<JobRegistry>,
    body: web::Json<ImportRequest>,
) -> HttpResponse {
    let req = body.into_inner();
    let limit = req.limit.unwrap_or(20).clamp(1, 10_000);

    // Merged favorites credentials (request overrides saved account)
    let mut fav_login: Option<String> = None;
    let mut fav_key: Option<String> = None;
    let mut fav_uid: Option<i64> = None;

    // Validate per mode
    match req.mode.as_str() {
        "tags" => {
            let tags = req.tags.as_deref().map(str::trim).unwrap_or("");
            if tags.is_empty() {
                return HttpResponse::BadRequest().json(ApiError {
                    error: "tags mode requires a non-empty 'tags' field".to_string(),
                });
            }
        }
        "favorites" => {
            // Request-level credentials win; fall back to the saved account.
            let saved = e621::load_config().unwrap_or_default();
            let login = req
                .login
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or(saved.login);
            let api_key = req
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or(saved.api_key);
            let user_id = req.user_id.or(saved.user_id);

            if login.is_empty() || api_key.is_empty() {
                return HttpResponse::BadRequest().json(ApiError {
                    error: "not connected to e621 — connect your account in the e621 dialog first (or pass login/api_key)".to_string(),
                });
            }
            fav_login = Some(login);
            fav_key = Some(api_key);
            fav_uid = user_id;
        }
        "pools" => {
            let pool_ids = req.pool_ids.clone().unwrap_or_default();
            if pool_ids.is_empty() {
                return HttpResponse::BadRequest().json(ApiError {
                    error: "pools mode requires a non-empty 'pool_ids' array".to_string(),
                });
            }
        }
        _ => {
            return HttpResponse::BadRequest().json(ApiError {
                error: "mode must be 'tags', 'favorites', or 'pools'".to_string(),
            });
        }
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
    let mode = req.mode.clone();
    let tags = req.tags.clone();
    let pool_ids = req.pool_ids.clone();
    let parallel = req.parallel.unwrap_or(5).clamp(1, 10);

    // Never log credentials
    info!(
        "Started e621 import job {} (mode={}, limit={}, parallel={})",
        job_id, req.mode, limit, parallel
    );

    let job_id_for_task = job_id.clone();
    let registry_for_err = registry2.clone();
    tokio::spawn(async move {
        if let Err(e) = run_import(
            db2,
            registry2,
            job_id_for_task.clone(),
            mode,
            tags,
            pool_ids,
            fav_login,
            fav_key,
            fav_uid,
            limit,
            parallel,
        )
        .await
        {
            error!("e621 import job {} failed: {}", job_id_for_task, e);
            set_job(&registry_for_err, &job_id_for_task, |j| {
                j.status = "failed".to_string();
                record_error(j, e.to_string());
            });
        }
    });

    HttpResponse::Accepted().json(serde_json::json!({ "job_id": job_id }))
}

// ---- Account connect / disconnect ----

#[derive(Deserialize)]
pub struct ConnectRequest {
    pub login: String,
    pub api_key: String,
    #[serde(default)]
    pub user_id: Option<i64>,
}

#[derive(serde::Serialize)]
pub struct ConnStatus {
    pub connected: bool,
    pub login: Option<String>,
    pub user_id: Option<i64>,
}

/// GET /api/e621/config — connection status (never returns the API key).
pub async fn get_config() -> HttpResponse {
    match e621::load_config() {
        Some(cfg) => HttpResponse::Ok().json(ConnStatus {
            connected: true,
            login: Some(cfg.login),
            user_id: cfg.user_id,
        }),
        None => HttpResponse::Ok().json(ConnStatus {
            connected: false,
            login: None,
            user_id: None,
        }),
    }
}

/// PUT /api/e621/config — verify + save credentials.
pub async fn put_config(body: web::Json<ConnectRequest>) -> HttpResponse {
    let login = body.login.trim().to_string();
    let api_key = body.api_key.trim().to_string();
    if login.is_empty() || api_key.is_empty() {
        return HttpResponse::BadRequest().json(ApiError {
            error: "login and api_key are required".to_string(),
        });
    }

    let client = match e621::build_client() {
        Ok(c) => c,
        Err(e) => {
            return HttpResponse::InternalServerError().json(ApiError {
                error: format!("failed to build HTTP client: {}", e),
            })
        }
    };

    let mut cfg = e621::E621Config {
        login: login.clone(),
        api_key,
        user_id: body.user_id,
    };

    // Auto-detect the user ID if not provided
    if cfg.user_id.is_none() {
        if let Ok(Some(id)) = e621::detect_user_id(&client, &cfg.login).await {
            cfg.user_id = Some(id);
        }
    }

    if let Err(e) = e621::verify_credentials(&client, &cfg).await {
        return HttpResponse::BadRequest().json(ApiError {
            error: e.to_string(),
        });
    }

    if let Err(e) = e621::save_config(&cfg) {
        return HttpResponse::InternalServerError().json(ApiError {
            error: format!("credentials are valid but saving failed: {}", e),
        });
    }

    // Never log the API key
    info!(
        "e621 account connected: {} (user_id {:?})",
        cfg.login, cfg.user_id
    );
    HttpResponse::Ok().json(ConnStatus {
        connected: true,
        login: Some(cfg.login),
        user_id: cfg.user_id,
    })
}

/// DELETE /api/e621/config — forget saved credentials.
pub async fn delete_config() -> HttpResponse {
    e621::clear_config();
    info!("e621 account disconnected");
    HttpResponse::Ok().json(ConnStatus {
        connected: false,
        login: None,
        user_id: None,
    })
}

/// GET /api/e621/favorite-pools — pool IDs behind the connected account's
/// favorites (fast: only the favorites pages are fetched). Names/counts are
/// filled in lazily by GET /api/e621/pools/:id/enrich when the dialog shows them.
pub async fn favorite_pools() -> HttpResponse {
    let cfg = match e621::load_config() {
        Some(c) => c,
        None => {
            return HttpResponse::BadRequest().json(ApiError {
                error: "not connected to e621 — connect your account first".to_string(),
            })
        }
    };

    let client = match e621::build_client() {
        Ok(c) => c,
        Err(e) => {
            return HttpResponse::InternalServerError().json(ApiError {
                error: format!("failed to build HTTP client: {}", e),
            })
        }
    };

    match e621::fetch_favorite_pool_refs(&client, &cfg).await {
        Ok(refs) => HttpResponse::Ok().json(refs),
        Err(e) => HttpResponse::InternalServerError().json(ApiError {
            error: format!("failed to fetch favorite pools: {}", e),
        }),
    }
}

/// GET /api/e621/pools/:id/enrich — fetch a pool's name + post count.
pub async fn enrich_pool(path: web::Path<i64>) -> HttpResponse {
    let pool_id = path.into_inner();
    let cfg = match e621::load_config() {
        Some(c) => c,
        None => {
            return HttpResponse::BadRequest().json(ApiError {
                error: "not connected to e621 — connect your account first".to_string(),
            })
        }
    };
    let client = match e621::build_client() {
        Ok(c) => c,
        Err(e) => {
            return HttpResponse::InternalServerError().json(ApiError {
                error: format!("failed to build HTTP client: {}", e),
            })
        }
    };

    let mut r = e621::PoolRef {
        id: pool_id,
        name: None,
        post_count: None,
    };
    e621::enrich_pool_ref(&client, &mut r).await;
    if r.name.is_none() && r.post_count.is_none() {
        return HttpResponse::NotFound().json(ApiError {
            error: format!("pool {} not found", pool_id),
        });
    }
    HttpResponse::Ok().json(r)
}

/// GET /api/e621/jobs/:id — poll job status.
pub async fn get_job(
    registry: web::Data<JobRegistry>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    let reg = registry.lock().unwrap();
    match reg.get(&id) {
        Some(job) => HttpResponse::Ok().json(job),
        None => HttpResponse::NotFound().json(ApiError {
            error: "job not found".to_string(),
        }),
    }
}

// ---- Job control (pause / resume / cancel) ----

/// POST /api/e621/jobs/{id}/pause — pause between batches.
pub async fn pause_job(
    registry: web::Data<JobRegistry>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    set_job(&registry, &id, |j| {
        if j.status == "running" {
            j.paused = true;
            j.status = "paused".to_string();
        }
    });
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}

/// POST /api/e621/jobs/{id}/resume — continue after a pause.
pub async fn resume_job(
    registry: web::Data<JobRegistry>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    set_job(&registry, &id, |j| {
        if j.status == "paused" {
            j.paused = false;
            j.status = "running".to_string();
        }
    });
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}

/// POST /api/e621/jobs/{id}/cancel — stop after the current batch.
pub async fn cancel_job(
    registry: web::Data<JobRegistry>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    set_job(&registry, &id, |j| {
        if j.status == "running" || j.status == "paused" {
            j.cancelled = true;
            j.paused = false;
        }
    });
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}

/// Blocks while the job is paused; returns false once it was cancelled (or
/// vanished from the registry). Called between batches so in-flight downloads
/// finish cleanly. Shared with the multi-board importer (src/routes/import.rs).
pub async fn wait_for_control(registry: &JobRegistry, job_id: &str) -> bool {
    loop {
        let (paused, cancelled) = {
            let reg = registry.lock().unwrap();
            match reg.get(job_id) {
                Some(j) => (j.paused, j.cancelled),
                None => return false,
            }
        };
        if cancelled {
            return false;
        }
        if !paused {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

// ---- Background job ----

async fn run_import(
    db: Db,
    registry: JobRegistry,
    job_id: String,
    mode: String,
    tags: Option<String>,
    pool_ids: Option<Vec<i64>>,
    fav_login: Option<String>,
    fav_key: Option<String>,
    fav_uid: Option<i64>,
    limit: i64,
    parallel: usize,
) -> Result<()> {
    let client = build_client()?;

    // e621 caps each page at 100 records — fetch pages until the limit is
    // reached or the API runs out (a short page means the end).
    let mut posts: Vec<E621Post> = Vec::new();
    let mut page = 1i64;
    while (posts.len() as i64) < limit && page <= MAX_PAGES {
        if !wait_for_control(&registry, &job_id).await {
            set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
            info!("e621 job {} cancelled during fetch", job_id);
            return Ok(());
        }
        let batch = match mode.as_str() {
            "tags" => fetch_posts(&client, tags.as_deref().unwrap_or(""), E621_PAGE_SIZE, page).await?,
            "pools" => break, // handled separately below
            _ => {
                let login = fav_login.as_deref().unwrap_or_default();
                let key = fav_key.as_deref().unwrap_or_default();
                fetch_favorites(&client, fav_uid, login, key, E621_PAGE_SIZE, page).await?
            }
        };
        let batch_len = batch.len() as i64;
        posts.extend(batch);
        if batch_len < E621_PAGE_SIZE {
            break; // last page
        }
        page += 1;
    }
    posts.truncate(limit as usize);

    if mode == "pools" {
        return run_pool_import(db, registry, job_id, client, pool_ids.unwrap_or_default()).await;
    }

    // favorites.json returns `files.original.url: null` for some posts even
    // when they're live — resolve those through posts.json?ids= before importing
    let fixed = resolve_missing_urls(&client, &mut posts).await;
    if fixed > 0 {
        info!(
            "e621 job {}: resolved {} missing download URLs",
            job_id, fixed
        );
    }

    info!(
        "e621 job {}: fetched {} posts (limit={}, {} pages)",
        job_id,
        posts.len(),
        limit,
        page
    );
    set_job(&registry, &job_id, |j| j.total = posts.len() as i64);

    // Process posts in parallel batches for efficiency
    let batch_size = parallel;
    for batch in posts.chunks(batch_size) {
        if !wait_for_control(&registry, &job_id).await {
            set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
            info!("e621 job {} cancelled", job_id);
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
                let outcome = match import_one(&db2, &client2, &post2).await {
                    Ok(o) => o,
                    Err(e) => {
                        set_job(&registry2, &job_id2, |j| {
                            j.failed += 1;
                            record_error(j, format!("post {}: {}", post2.id, e));
                        });
                        return;
                    }
                };

                match outcome {
                    Outcome::Imported(_) => {
                        set_job(&registry2, &job_id2, |j| j.done += 1);
                    }
                    Outcome::Skipped(reason, _) => {
                        set_job(&registry2, &job_id2, |j| {
                            j.skipped += 1;
                            record_error(j, format!("post {}: {}", post2.id, reason));
                        });
                    }
                }
            });

            handles.push(handle);
        }

        // Wait for this batch to complete
        for handle in handles {
            let _ = handle.await;
        }

        // Rate limit between batches
        tokio::time::sleep(DELAY_BETWEEN_DOWNLOADS).await;
    }

    set_job(&registry, &job_id, |j| j.status = "done".to_string());
    info!("e621 job {} finished", job_id);
    Ok(())
}

/// Import whole e621 pools: fetch each pool's metadata + post list, download
/// every post (max quality), and record the pool's reading order in the DB so
/// the webcomic reader page can render it.
async fn run_pool_import(
    db: Db,
    registry: JobRegistry,
    job_id: String,
    client: reqwest::Client,
    pool_ids: Vec<i64>,
) -> Result<()> {
    // First pass: fetch all pool metadata + post ids so the job total is right.
    let mut pool_posts: Vec<(E621Pool, Vec<E621Post>)> = Vec::new();
    let mut total = 0i64;
    for pid in &pool_ids {
        let pool = match fetch_pool(&client, *pid).await {
            Ok(p) => p,
            Err(e) => {
                set_job(&registry, &job_id, |j| {
                    j.failed += 1;
                    record_error(j, format!("pool {}: {}", pid, e));
                });
                continue;
            }
        };
        // Bulk-fetch the whole pool via the pool: tag search (a couple of
        // paginated requests instead of N per-post lookups), then restore
        // the pool's declared reading order.
        let posts = match fetch_pool_posts(&client, *pid).await {
            Ok(p) => p,
            Err(e) => {
                set_job(&registry, &job_id, |j| {
                    j.failed += 1;
                    record_error(j, format!("pool {} posts: {}", pid, e));
                });
                continue;
            }
        };
        let ordered: Vec<E621Post> = pool
            .post_ids
            .iter()
            .filter_map(|id| posts.iter().find(|p| p.id == *id).cloned())
            .collect();
        info!(
            "e621 job {}: pool {} — {} posts listed ({} resolved)",
            job_id,
            pid,
            pool.post_ids.len(),
            ordered.len()
        );
        total += ordered.len() as i64;
        pool_posts.push((pool, ordered));
    }

    set_job(&registry, &job_id, |j| j.total = total);
    info!(
        "e621 job {}: pool import — {} pools, {} posts total",
        job_id,
        pool_posts.len(),
        total
    );

    // Process pools sequentially, but posts within each pool in parallel batches
    for (pool, posts) in pool_posts {
        if !wait_for_control(&registry, &job_id).await {
            set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
            info!("e621 job {} cancelled during pool import", job_id);
            return Ok(());
        }
        db.upsert_pool(pool.id, pool.name.as_deref(), pool.description.as_deref())?;
        db.clear_pool_posts(pool.id)?;

        // Process posts in batches of 5 for parallel downloads
        for batch in posts.chunks(5) {
            if !wait_for_control(&registry, &job_id).await {
                set_job(&registry, &job_id, |j| j.status = "cancelled".to_string());
                info!("e621 job {} cancelled", job_id);
                return Ok(());
            }
            let mut handles = vec![];

            for (offset, post) in batch.iter().enumerate() {
                let position = posts.iter().position(|p| p.id == post.id).unwrap_or(0);
                let db2 = db.clone();
                let client2 = client.clone();
                let post2 = post.clone();
                let job_id2 = job_id.clone();
                let registry2 = registry.clone();
                let pool_id = pool.id;

                let handle = tokio::spawn(async move {
                    let outcome = match import_one(&db2, &client2, &post2).await {
                        Ok(o) => o,
                        Err(e) => {
                            set_job(&registry2, &job_id2, |j| {
                                j.failed += 1;
                                record_error(j, format!("post {}: {}", post2.id, e));
                            });
                            return;
                        }
                    };

                    let hash = match outcome {
                        Outcome::Imported(h) => {
                            set_job(&registry2, &job_id2, |j| j.done += 1);
                            Some(h)
                        }
                        Outcome::Skipped(reason, existing_id) => {
                            set_job(&registry2, &job_id2, |j| {
                                j.skipped += 1;
                                record_error(j, format!("post {}: {}", post2.id, reason));
                            });
                            // Duplicates still belong to the pool — link the existing post
                            if let Some(id) = existing_id {
                                let _ = db2.add_pool_post(pool_id, id, position as i64);
                            }
                            return;
                        }
                    };

                    // Link the freshly imported post into the pool at its reading position
                    if let Some(h) = hash {
                        if let Ok(Some(local)) = db2.get_post_by_hash(&h) {
                            let _ = db2.add_pool_post(pool_id, local.id, position as i64);
                        }
                    }
                });

                handles.push(handle);
            }

            // Wait for this batch to complete
            for handle in handles {
                let _ = handle.await;
            }

            // Rate limit between batches
            tokio::time::sleep(DELAY_BETWEEN_DOWNLOADS).await;
        }
    }

    set_job(&registry, &job_id, |j| j.status = "done".to_string());
    info!("e621 job {} finished", job_id);
    Ok(())
}

enum Outcome {
    /// Content hash of the stored file (for pool linking)
    Imported(String),
    /// Reason + the local post id when the skip is a duplicate of an
    /// existing post (lets pool imports link it without re-downloading)
    Skipped(String, Option<i64>),
}

async fn import_one(
    db: &Db,
    client: &reqwest::Client,
    post: &E621Post,
) -> Result<Outcome> {
    // Fast path: if we already imported this e621 post, skip the download
    // entirely (dedup by source id, before any network work).
    if let Some(existing) = db.get_post_by_e621_id(post.id)? {
        return Ok(Outcome::Skipped(
            format!("duplicate (#{} — already imported from e621)", existing.id),
            Some(existing.id),
        ));
    }

    let ext = post.files.meta.ext.to_lowercase();
    let is_video = ALLOWED_VIDEO_EXTS.contains(&ext.as_str());
    if !is_video && !ALLOWED_EXTS.contains(&ext.as_str()) {
        return Ok(Outcome::Skipped(
            format!("unsupported file type .{}", ext),
            None,
        ));
    }
    let max_size = if is_video {
        MAX_VIDEO_SIZE
    } else {
        MAX_FILE_SIZE
    };
    if let Some(sz) = post.files.meta.size {
        if sz > max_size {
            return Ok(Outcome::Skipped("file too large".to_string(), None));
        }
    }

    // favorites.json can return `files.original.url: null` for some posts —
    // skip those instead of failing the whole import
    let url = match post.post_url() {
        Some(u) => u,
        None => {
            return Ok(Outcome::Skipped(
                "no download URL in listing (deleted or unavailable)".to_string(),
                None,
            ))
        }
    };

    // Always the original file at max quality (no sample/preview downscales)
    let bytes = download_file_with_cap(client, url, max_size).await?;

    // Dedup by content hash
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let hash = format!("{:x}", hasher.finalize());
    if let Some(existing) = db.get_post_by_hash(&hash)? {
        return Ok(Outcome::Skipped(
            format!("duplicate (#{} — same content)", existing.id),
            Some(existing.id),
        ));
    }

    // Images: decode to validate + get dimensions. Videos: store as-is
    // (dimensions/mime come from the extension).
    let (width, height, mime) = if is_video {
        let m = match ext.as_str() {
            "webm" => "video/webm",
            "mp4" => "video/mp4",
            "avi" => "video/x-msvideo",
            "mov" => "video/quicktime",
            "mkv" => "video/x-matroska",
            _ => "video/octet-stream",
        };
        (None, None, m.to_string())
    } else {
        match image::load_from_memory(&bytes) {
            Ok(img) => {
                let m = image::guess_format(&bytes)
                    .map(|f| format!("{:?}", f).to_lowercase())
                    .unwrap_or_else(|_| format!("image/{}", ext));
                (
                    Some(img.width() as i64),
                    Some(img.height() as i64),
                    m,
                )
            }
            Err(_) => {
                return Ok(Outcome::Skipped("could not decode image".to_string(), None))
            }
        }
    };

    // Keep the extension in the filename so the frontend/server can tell
    // images from videos (storage is still extensionless: uploads/<hash>)
    let stored_filename = format!("e621-{}.{}", post.id, ext);
    std::fs::write(format!("uploads/{}", hash), &bytes)?;

    // Generate thumbnail (non-fatal on failure). Videos get a first-frame
    // still via ffmpeg when available; otherwise the video itself is served.
    let thumb_path = format!("uploads/thumb_{}.jpg", hash);
    let thumb_ok = if is_video {
        crate::tagger::generate_video_thumbnail(&format!("uploads/{}", hash), &thumb_path)
    } else {
        crate::tagger::generate_thumbnail(&format!("uploads/{}", hash), &thumb_path, 256).is_ok()
    };
    if !thumb_ok {
        tracing::warn!(
            "no thumbnail for e621 post {} (.{} — install ffmpeg for video thumbnails)",
            post.id,
            ext
        );
    }

    let filename = stored_filename;
    let post_id = db.insert_post(
        &hash,
        &filename,
        width,
        height,
        Some(bytes.len() as i64),
        Some(&mime),
        Some("e621"),
        Some(post.id),
    )?;

    // Import e621's own tags (flat list in this API version — no categories)
    let tag_tuples: Vec<(String, Option<String>, f64)> = post
        .tags
        .iter()
        .map(|t| (t.clone(), None, 1.0))
        .collect();
    if !tag_tuples.is_empty() {
        db.set_post_tags(post_id, &tag_tuples)?;
    }

    // Rating + source
    let rating = if post.rating.is_empty() {
        "unknown"
    } else {
        post.rating.as_str()
    };
    let source = post
        .sources
        .first()
        .cloned()
        .or_else(|| Some(format!("{}/posts/{}", E621_BASE, post.id)));
    db.update_post(post_id, Some(rating), source.as_deref())?;

    // Mark as tagged so the heuristic worker skips it
    db.set_tag_status(post_id, "done")?;

    Ok(Outcome::Imported(hash))
}