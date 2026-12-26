use anyhow::{bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const E621_BASE: &str = "https://e621.net";
/// e621 serves at most 100 records per page — paginate to reach bigger limits.
pub const E621_PAGE_SIZE: i64 = 100;
const USER_AGENT: &str = "local-booru/0.1 (self-hosted image board)";
pub const MAX_FILE_SIZE: i64 = 25 * 1024 * 1024;
/// Videos are larger — allow up to 200 MB for video files.
pub const MAX_VIDEO_SIZE: i64 = 200 * 1024 * 1024;
/// File extensions that are treated as video (downloaded + served as-is).
pub const VIDEO_EXTS: &[&str] = &["webm", "mp4", "avi", "mov", "mkv"];
const MAX_RETRIES: u32 = 4;
const MAX_ERRORS_KEPT: usize = 20;

static JOB_COUNTER: AtomicU64 = AtomicU64::new(0);

// ---- e621 API types ----

/// `files.meta` — file metadata
#[derive(Debug, Deserialize, Clone)]
pub struct E621FileMeta {
    #[serde(default)]
    #[allow(dead_code)]
    pub md5: Option<String>,
    pub ext: String,
    #[serde(default)]
    pub size: Option<i64>,
}

/// `files.original` — the full-size file.
/// Note: e621 returns `url: null` for some posts in favorites.json (even when
/// the post itself is still live) — handle the missing URL gracefully.
#[derive(Debug, Deserialize, Clone)]
pub struct E621FileOriginal {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub width: Option<i64>,
    #[serde(default)]
    #[allow(dead_code)]
    pub height: Option<i64>,
}

/// `files` — grouped file info (meta/original/preview/sample)
#[derive(Debug, Deserialize, Clone)]
pub struct E621Files {
    pub meta: E621FileMeta,
    pub original: E621FileOriginal,
}

#[derive(Debug, Deserialize, Clone)]
pub struct E621Post {
    pub id: i64,
    #[serde(default)]
    pub rating: String,
    #[serde(default)]
    pub sources: Vec<String>,
    pub files: E621Files,
    /// Flat list of tag names (this API version doesn't group by category)
    #[serde(default)]
    pub tags: Vec<String>,
}

impl E621Post {
    /// Download URL for the post's original file, if the API provided one.
    pub fn post_url(&self) -> Option<&str> {
        self.files.original.url.as_deref()
    }
}

/// An e621 pool — an ordered list of posts read like a webcomic.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct E621Pool {
    pub id: i64,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub post_ids: Vec<i64>,
}

/// Fetch a pool by ID (public endpoint).
pub async fn fetch_pool(client: &reqwest::Client, pool_id: i64) -> Result<E621Pool> {
    let url = format!("{}/pools/{}.json", E621_BASE, pool_id);
    let value = get_json(client, &url).await?;
    serde_json::from_value(value).context("unexpected pool shape from e621 API")
}

/// Fetch every post in a pool via the `pool:<id>` tag search — one or two
/// paginated requests instead of N per-post lookups. Posts come back as full
/// objects (files, tags, ratings) with real URLs.
pub async fn fetch_pool_posts(
    client: &reqwest::Client,
    pool_id: i64,
) -> Result<Vec<E621Post>> {
    const PAGE_CAP: i64 = 320;
    let mut out = Vec::new();
    let mut page = 1i64;
    loop {
        let url = format!(
            "{}/posts.json?tags=pool:{}&limit={}&page={}",
            E621_BASE, pool_id, PAGE_CAP, page
        );
        let value = get_json(client, &url).await?;
        let batch = parse_post_list(value)?;
        let n = batch.len() as i64;
        out.extend(batch);
        if n < PAGE_CAP || page >= 20 {
            break;
        }
        page += 1;
    }
    Ok(out)
}

/// Fetch posts by explicit IDs via the per-post endpoint (this API version
/// ignores `ids=` query params on posts.json). Missing/deleted posts are
/// skipped rather than failing the whole batch.
pub async fn fetch_posts_by_ids(
    client: &reqwest::Client,
    ids: &[i64],
) -> Result<Vec<E621Post>> {
    let mut out = Vec::new();
    for id in ids {
        let url = format!("{}/posts/{}.json", E621_BASE, id);
        match get_json(client, &url).await {
            Ok(value) => match serde_json::from_value::<E621Post>(value) {
                Ok(post) => out.push(post),
                Err(e) => {
                    tracing::warn!("post {}: unexpected shape: {}", id, e);
                }
            },
            Err(e) => {
                tracing::warn!("post {}: fetch failed: {}", id, e);
            }
        }
    }
    Ok(out)
}

/// A pool referenced by a favorite — id first, metadata filled in lazily.
#[derive(Debug, Clone, Serialize)]
pub struct PoolRef {
    pub id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_count: Option<i64>,
}

/// Discover the pool IDs that a user's favorites belong to — fast path:
/// only the favorites pages are fetched (pool metadata is NOT looked up,
/// which would mean ~70 sequential requests at e621's latency).
pub async fn fetch_favorite_pool_refs(
    client: &reqwest::Client,
    cfg: &E621Config,
) -> Result<Vec<PoolRef>> {
    const MAX_PAGES: i64 = 100;

    let mut seen: std::collections::HashSet<i64> = std::collections::HashSet::new();
    let mut refs: Vec<PoolRef> = Vec::new();

    for page in 1..=MAX_PAGES {
        let url = {
            let mut qs = form_urlencoded::Serializer::new(String::new());
            qs.append_pair("login", &cfg.login);
            qs.append_pair("api_key", &cfg.api_key);
            if let Some(uid) = cfg.user_id {
                qs.append_pair("id", &uid.to_string());
                qs.append_pair("user_id", &uid.to_string());
            }
            qs.append_pair("limit", &E621_PAGE_SIZE.to_string());
            qs.append_pair("page", &page.to_string());
            format!("{}/favorites.json?{}", E621_BASE, qs.finish())
        };
        let raw = get_json(client, &url).await?;
        let records = raw.as_array().cloned().unwrap_or_default();
        if records.is_empty() {
            break;
        }

        for rec in &records {
            if let Some(ids) = rec.get("pools").and_then(|p| p.as_array()) {
                for pid in ids.iter().filter_map(|v| v.as_i64()) {
                    if seen.insert(pid) {
                        refs.push(PoolRef {
                            id: pid,
                            name: None,
                            post_count: None,
                        });
                    }
                }
            }
        }

        if (records.len() as i64) < E621_PAGE_SIZE {
            break; // last page
        }
    }

    Ok(refs)
}

/// Fill in name + post count for a pool ref (one pools/<id>.json request).
pub async fn enrich_pool_ref(client: &reqwest::Client, r: &mut PoolRef) {
    match fetch_pool(client, r.id).await {
        Ok(pool) => {
            r.name = pool.name;
            r.post_count = Some(pool.post_ids.len() as i64);
        }
        Err(e) => {
            tracing::warn!("failed to enrich pool {}: {}", r.id, e);
        }
    }
}

/// favorites.json returns `files.original.url: null` for some posts even when
/// the post is live — resolve those through posts.json?ids= (best-effort).
pub async fn resolve_missing_urls(
    client: &reqwest::Client,
    posts: &mut [E621Post],
) -> usize {
    let missing: Vec<i64> = posts
        .iter()
        .filter(|p| p.files.original.url.is_none())
        .map(|p| p.id)
        .collect();
    if missing.is_empty() {
        return 0;
    }
    let resolved = match fetch_posts_by_ids(client, &missing).await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("failed to resolve {} missing URLs: {}", missing.len(), e);
            return 0;
        }
    };
    let mut fixed = 0;
    for post in posts.iter_mut() {
        if post.files.original.url.is_none() {
            if let Some(r) = resolved.iter().find(|r| r.id == post.id) {
                post.files.original.url = r.files.original.url.clone();
                if post.files.original.width.is_none() {
                    post.files.original.width = r.files.original.width;
                    post.files.original.height = r.files.original.height;
                }
                fixed += 1;
            }
        }
    }
    fixed
}

/// e621 returns either a bare array of posts or `{posts: [...]}` depending on
/// endpoint/version — accept both. On failure, include a response snippet so
/// the actual shape is visible in logs/job errors instead of a bare message.
fn parse_post_list(value: serde_json::Value) -> Result<Vec<E621Post>> {
    if let Ok(posts) = serde_json::from_value::<Vec<E621Post>>(value.clone()) {
        return Ok(posts);
    }
    #[derive(Deserialize)]
    struct Wrapped {
        posts: Vec<E621Post>,
    }
    serde_json::from_value::<Wrapped>(value.clone())
        .map(|w| w.posts)
        .with_context(|| {
            let snippet: String = value.to_string().chars().take(300).collect();
            format!("unexpected shape from e621 API: {}", snippet)
        })
}

// ---- Import job tracking ----

#[derive(Debug, Clone, Serialize)]
pub struct ImportJob {
    pub id: String,
    /// running | paused | done | failed | cancelled
    pub status: String,
    pub total: i64,
    pub done: i64,
    pub skipped: i64,
    pub failed: i64,
    pub errors: Vec<String>,
    /// User asked the job to pause between batches
    #[serde(default)]
    pub paused: bool,
    /// User asked the job to stop after the current batch
    #[serde(default)]
    pub cancelled: bool,
}

pub type JobRegistry = Arc<Mutex<HashMap<String, ImportJob>>>;

pub fn new_registry() -> JobRegistry {
    Arc::new(Mutex::new(HashMap::new()))
}

pub fn new_job_id() -> String {
    let n = JOB_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("job-{}-{}", ts, n)
}

pub fn set_job(registry: &JobRegistry, id: &str, f: impl FnOnce(&mut ImportJob)) {
    if let Ok(mut reg) = registry.lock() {
        if let Some(job) = reg.get_mut(id) {
            f(job);
        }
    }
}

pub fn record_error(job: &mut ImportJob, msg: String) {
    if job.errors.len() < MAX_ERRORS_KEPT {
        job.errors.push(msg);
    }
}

// ---- HTTP ----

pub fn build_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(120))
        .build()
        .context("failed to build HTTP client")
}

fn retry_after_secs(resp: &reqwest::Response) -> u64 {
    resp.headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(3)
        .min(30)
}

/// GET a URL and parse the JSON body, retrying 429s per Retry-After.
/// Shared with the multi-board importer (src/boards.rs).
pub async fn get_json(client: &reqwest::Client, url: &str) -> Result<serde_json::Value> {
    for _ in 0..MAX_RETRIES {
        let resp = client.get(url).send().await.context("request failed")?;
        if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let wait = retry_after_secs(&resp);
            tracing::warn!("e621 rate limited, sleeping {}s", wait);
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            bail!(
                "API error {} for {}: {}",
                status,
                url.split('?').next().unwrap_or(url),
                body.chars().take(200).collect::<String>()
            );
        }
        return Ok(resp.json().await.context("failed to parse JSON")?);
    }
    bail!("API still rate limited after {} retries", MAX_RETRIES)
}

/// Fetch posts matching a tag query (public endpoint), one page at a time.
pub async fn fetch_posts(
    client: &reqwest::Client,
    tags: &str,
    limit: i64,
    page: i64,
) -> Result<Vec<E621Post>> {
    let url = {
        let mut qs = form_urlencoded::Serializer::new(String::new());
        qs.append_pair("tags", tags);
        qs.append_pair("limit", &limit.to_string());
        qs.append_pair("page", &page.to_string());
        format!("{}/posts.json?{}", E621_BASE, qs.finish())
    }; // qs dropped here so the future stays Send across the await

    let value = get_json(client, &url).await?;
    parse_post_list(value)
}

/// Fetch a user's favorites (requires login + api_key; user_id optional —
/// some e621 versions default to the key owner when it's omitted).
/// One page at a time — e621 caps `limit` at 100 per page.
pub async fn fetch_favorites(
    client: &reqwest::Client,
    user_id: Option<i64>,
    login: &str,
    api_key: &str,
    limit: i64,
    page: i64,
) -> Result<Vec<E621Post>> {
    let url = {
        let mut qs = form_urlencoded::Serializer::new(String::new());
        qs.append_pair("login", login);
        qs.append_pair("api_key", api_key);
        if let Some(uid) = user_id {
            // e621 docs use `id` for the user; send `user_id` too in case of aliases
            qs.append_pair("id", &uid.to_string());
            qs.append_pair("user_id", &uid.to_string());
        }
        qs.append_pair("limit", &limit.to_string());
        qs.append_pair("page", &page.to_string());
        format!("{}/favorites.json?{}", E621_BASE, qs.finish())
    }; // qs dropped here so the future stays Send across the await

    let value = get_json(client, &url).await?;
    parse_post_list(value)
}

/// Download a file with a hard size cap and 429 retries.
/// `max_size` lets callers allow larger files (e.g. videos).
pub async fn download_file_with_cap(
    client: &reqwest::Client,
    url: &str,
    max_size: i64,
) -> Result<Vec<u8>> {
    for _ in 0..MAX_RETRIES {
        let resp = client.get(url).send().await.context("file download failed")?;
        if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let wait = retry_after_secs(&resp);
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        if !resp.status().is_success() {
            bail!("download failed: HTTP {} for {}", resp.status(), url);
        }
        if let Some(cl) = resp.content_length() {
            if cl > max_size as u64 {
                bail!("file too large ({} bytes)", cl);
            }
        }

        let mut buf: Vec<u8> = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let c = chunk.context("read error during download")?;
            if buf.len() + c.len() > max_size as usize {
                bail!("file exceeds {} byte limit", max_size);
            }
            buf.extend_from_slice(&c);
        }
        if buf.is_empty() {
            bail!("downloaded file is empty");
        }
        return Ok(buf);
    }
    bail!("download still rate limited after {} retries", MAX_RETRIES)
}

/// Default download cap (images).
pub async fn download_file(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    download_file_with_cap(client, url, MAX_FILE_SIZE).await
}

// ---- Account credentials (stored locally) ----

/// Saved e621 account. The api_key is stored in plaintext in a local file —
/// same tradeoff as gallery-dl and similar local tools. Never sent to the
/// frontend or written to logs.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct E621Config {
    pub login: String,
    pub api_key: String,
    #[serde(default)]
    pub user_id: Option<i64>,
}

const CONFIG_PATH: &str = "data/e621_config.json";

pub fn load_config() -> Option<E621Config> {
    std::fs::read_to_string(CONFIG_PATH)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|c: &E621Config| !c.login.is_empty() && !c.api_key.is_empty())
}

pub fn save_config(cfg: &E621Config) -> Result<()> {
    if let Some(parent) = Path::new(CONFIG_PATH).parent() {
        std::fs::create_dir_all(parent).ok();
    }
    std::fs::write(CONFIG_PATH, serde_json::to_string_pretty(cfg)?)
        .context("failed to write e621 config file")
}

pub fn clear_config() {
    let _ = std::fs::remove_file(CONFIG_PATH);
}

/// Best-effort user ID lookup by username. e621 returns either a bare array
/// or `{users: [...]}` depending on version — accept both.
pub async fn detect_user_id(client: &reqwest::Client, login: &str) -> Result<Option<i64>> {
    let url = {
        let mut qs = form_urlencoded::Serializer::new(String::new());
        qs.append_pair("search[name]", login);
        qs.append_pair("limit", "1");
        format!("{}/users.json?{}", E621_BASE, qs.finish())
    };
    let value = match get_json(client, &url).await {
        Ok(v) => v,
        Err(_) => return Ok(None), // detection is best-effort
    };

    fn id_from_list(list: &[serde_json::Value]) -> Option<i64> {
        list.first()
            .and_then(|u| u.get("id"))
            .and_then(|v| v.as_i64())
    }

    if let Ok(users) = serde_json::from_value::<Vec<serde_json::Value>>(value.clone()) {
        return Ok(id_from_list(&users));
    }
    #[derive(Deserialize)]
    struct Wrapped {
        users: Vec<serde_json::Value>,
    }
    if let Ok(w) = serde_json::from_value::<Wrapped>(value) {
        return Ok(id_from_list(&w.users));
    }
    Ok(None)
}

/// Verify credentials by requesting one page of favorites.
/// 401/403 → invalid credentials; success (even empty) → valid.
pub async fn verify_credentials(client: &reqwest::Client, cfg: &E621Config) -> Result<()> {
    let url = {
        let mut qs = form_urlencoded::Serializer::new(String::new());
        qs.append_pair("login", &cfg.login);
        qs.append_pair("api_key", &cfg.api_key);
        if let Some(uid) = cfg.user_id {
            qs.append_pair("id", &uid.to_string());
            qs.append_pair("user_id", &uid.to_string());
        }
        qs.append_pair("limit", "1");
        format!("{}/favorites.json?{}", E621_BASE, qs.finish())
    };

    let resp = client.get(&url).send().await.context("e621 request failed")?;
    match resp.status() {
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
            bail!("invalid e621 username or API key")
        }
        s if s.is_success() => Ok(()),
        s => bail!("e621 returned HTTP {} — check the username/API key and user ID", s),
    }
}