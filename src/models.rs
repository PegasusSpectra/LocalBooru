use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Post {
    pub id: i64,
    pub hash: String,
    pub filename: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub filesize: Option<i64>,
    pub mime_type: Option<String>,
    pub rating: String,
    pub source: Option<String>,
    pub created_at: String,
    pub score: i64,
    pub tag_status: String,
    pub e621_id: Option<i64>,
    /// Source board for imported posts ("e621", "danbooru", "safebooru",
    /// "gelbooru", "konachan"); null for manual uploads
    pub source_site: Option<String>,
    /// Local bookmark flag (starred posts)
    pub favorite: bool,
    pub tags: Vec<Tag>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Tag {
    pub id: i64,
    pub name: String,
    pub category: Option<String>,
    pub count: i64,
    pub type_: i64,
    #[serde(rename = "type")]
    pub type_alias: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PostListResponse {
    pub posts: Vec<Post>,
    pub total: i64,
    pub page: i64,
    pub limit: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TagListResponse {
    pub tags: Vec<Tag>,
    pub total: i64,
    pub page: i64,
    pub limit: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TagAutocompleteResult {
    pub name: String,
    pub count: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UploadResponse {
    pub post: Post,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UpdatePostRequest {
    pub rating: Option<String>,
    pub source: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FavoriteRequest {
    pub favorite: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TagsEditRequest {
    /// Tag names to attach (created if unknown)
    #[serde(default)]
    pub add: Vec<String>,
    /// Tag names to detach from this post
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiError {
    pub error: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PoolSummary {
    pub id: i64,
    pub name: Option<String>,
    pub description: Option<String>,
    pub imported_at: String,
    pub post_count: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PoolListResponse {
    pub pools: Vec<PoolSummary>,
}