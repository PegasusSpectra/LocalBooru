use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::e621;

/// A booru site that can be imported from. All supported sites expose a
/// public, anonymous JSON API (no account or API key required).
#[derive(Debug, Clone, Copy, Serialize)]
pub struct BoardSite {
    /// Stable id used as the `site` field of import requests
    pub id: &'static str,
    pub name: &'static str,
    pub base_url: &'static str,
    /// Whether the site hosts NSFW content by default
    pub nsfw: bool,
    /// Whether the site's API requires account credentials (api_key + user_id)
    pub auth: bool,
}

pub const BOARDS: &[BoardSite] = &[
    BoardSite {
        id: "danbooru",
        name: "Danbooru",
        base_url: "https://danbooru.donmai.us",
        nsfw: true,
        auth: false,
    },
    BoardSite {
        id: "safebooru",
        name: "Safebooru",
        base_url: "https://safebooru.donmai.us",
        nsfw: false,
        auth: false,
    },
    BoardSite {
        id: "gelbooru",
        name: "Gelbooru",
        base_url: "https://gelbooru.com",
        nsfw: true,
        // Gelbooru locked anonymous dapi access — requests need the account's
        // api_key + user_id (both are on the account page when logged in).
        auth: true,
    },
    BoardSite {
        id: "konachan",
        name: "Konachan",
        base_url: "https://konachan.com",
        nsfw: true,
        auth: false,
    },
];

pub fn find_board(id: &str) -> Result<BoardSite> {
    BOARDS
        .iter()
        .copied()
        .find(|b| b.id == id)
        .with_context(|| {
            let ids: Vec<&str> = BOARDS.iter().map(|b| b.id).collect();
            format!(
                "unknown board '{}' (expected one of: {})",
                id,
                ids.join(", ")
            )
        })
}

/// A post normalized across all supported board APIs.
#[derive(Debug, Clone)]
pub struct BoardPost {
    /// The post's id on the source site
    pub ext_id: i64,
    pub file_url: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub file_size: Option<i64>,
    /// Site rating letter ("g"/"s"/"q"/"e" on Danbooru-style APIs)
    pub rating: Option<String>,
    pub tags: Vec<String>,
    /// The artist's source URL, when the post carries one
    pub source: Option<String>,
    /// Canonical post page on the source site
    pub post_url: String,
}

pub fn build_board_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        // Descriptive UA per the boards' API policies (they ask importers to
        // identify themselves; anonymous access is allowed).
        .user_agent("local-booru/0.1 (self-hosted image board importer)")
        .timeout(Duration::from_secs(120))
        .build()
        .context("failed to build HTTP client")
}

// ---- Board account credentials (Gelbooru requires them) ----

/// Per-site API credentials. Stored in plaintext in a local file — same
/// tradeoff as the e621 config. Never sent to the frontend or written to logs.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BoardCreds {
    pub api_key: String,
    #[serde(default)]
    pub user_id: Option<i64>,
}

type BoardConfigs = std::collections::HashMap<String, BoardCreds>;

const CONFIG_PATH: &str = "data/boards_config.json";

pub fn load_configs() -> BoardConfigs {
    std::fs::read_to_string(CONFIG_PATH)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_configs(configs: &BoardConfigs) -> Result<()> {
    if let Some(parent) = std::path::Path::new(CONFIG_PATH).parent() {
        std::fs::create_dir_all(parent).ok();
    }
    std::fs::write(
        CONFIG_PATH,
        serde_json::to_string_pretty(configs).context("failed to serialize board configs")?,
    )
    .context("failed to write board config file")
}

pub fn get_creds(site_id: &str) -> Option<BoardCreds> {
    load_configs()
        .remove(site_id)
        .filter(|c: &BoardCreds| !c.api_key.is_empty())
}

/// Connection status per site (never returns the api_key).
#[derive(Serialize)]
pub struct BoardConnStatus {
    pub site: &'static str,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<i64>,
}

pub fn conn_statuses() -> Vec<BoardConnStatus> {
    let configs = load_configs();
    BOARDS
        .iter()
        .map(|b| BoardConnStatus {
            site: b.id,
            connected: configs
                .get(b.id)
                .map(|c| !c.api_key.is_empty())
                .unwrap_or(false),
            user_id: configs.get(b.id).and_then(|c| c.user_id),
        })
        .collect()
}

/// Fetch one page of posts matching `tags`, newest-first (the sites' default
/// order). `page` is 1-based everywhere; Gelbooru's dapi takes a 0-based pid.
///
/// Danbooru/Safebooru/Konachan share the same posts.json response shape
/// (array, or `{posts: [...]}` on some versions). Gelbooru uses
/// `index.php?page=dapi&s=post&q=index&json=1` and requires api_key+user_id.
pub async fn fetch_page(
    client: &reqwest::Client,
    site: &BoardSite,
    tags: &str,
    page: i64,
    limit: i64,
    creds: Option<&BoardCreds>,
) -> Result<Vec<BoardPost>> {
    let url = {
        let mut qs = form_urlencoded::Serializer::new(String::new());
        qs.append_pair("tags", tags);
        qs.append_pair("limit", &limit.to_string());
        if site.id == "gelbooru" {
            qs.append_pair("pid", &(page - 1).max(0).to_string());
            // Gelbooru rejects anonymous dapi calls (401) without these
            if let Some(c) = creds {
                qs.append_pair("api_key", &c.api_key);
                if let Some(uid) = c.user_id {
                    qs.append_pair("user_id", &uid.to_string());
                }
            }
        } else {
            qs.append_pair("page", &page.to_string());
        }
        let path = match site.id {
            "gelbooru" => "/index.php?page=dapi&s=post&q=index&json=1",
            "konachan" => "/post.json",
            _ => "/posts.json",
        };
        format!("{}{}?{}", site.base_url, path, qs.finish())
    }; // qs dropped here so the future stays Send across the await

    let value = e621::get_json(client, &url).await?;

    // Accept both a bare array and a {posts: [...]} wrapper
    let arr: &[serde_json::Value] = match value.as_array() {
        Some(a) => a,
        None => value
            .get("posts")
            .and_then(|p| p.as_array())
            .map(|a| a.as_slice())
            .unwrap_or(&[]),
    };

    Ok(arr.iter().filter_map(|v| parse_post(v, site)).collect())
}

fn parse_post(v: &serde_json::Value, site: &BoardSite) -> Option<BoardPost> {
    let id = v.get("id")?.as_i64()?;
    let file_url = v.get("file_url")?.as_str()?.to_string();

    // Skip deleted posts (field names/values differ slightly per site;
    // everything else — pending/flagged — stays importable).
    if v.get("status").and_then(|s| s.as_str()) == Some("deleted") {
        return None;
    }

    // Danbooru names dimensions image_width/image_height; Konachan and
    // Gelbooru use width/height. Accept either.
    let num = |key: &str| v.get(key).and_then(|x| x.as_i64());
    let width = num("image_width").or_else(|| num("width"));
    let height = num("image_height").or_else(|| num("height"));
    let file_size = num("file_size");

    let rating = v
        .get("rating")
        .and_then(|r| r.as_str())
        .filter(|r| !r.is_empty())
        .map(str::to_string);

    // All four APIs return tags as one space-separated string
    let tags = v
        .get("tags")
        .and_then(|t| t.as_str())
        .map(|t| t.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();

    let source = v
        .get("source")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let post_url = match site.id {
        "gelbooru" => format!("{}/index.php?page=post&s=view&id={}", site.base_url, id),
        "konachan" => format!("{}/post/show/{}", site.base_url, id),
        _ => format!("{}/posts/{}", site.base_url, id),
    };

    Some(BoardPost {
        ext_id: id,
        file_url,
        width,
        height,
        file_size,
        rating,
        tags,
        source,
        post_url,
    })
}