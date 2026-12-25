use actix_web::{web, HttpResponse};
use tracing::error;

use crate::db::Db;
use crate::models::*;

pub async fn list_tags(
    db: web::Data<Db>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> HttpResponse {
    let page: i64 = query
        .get("page")
        .and_then(|p| p.parse().ok())
        .unwrap_or(1);
    let limit: i64 = query
        .get("limit")
        .and_then(|l| l.parse().ok())
        .unwrap_or(50);
    let limit = limit.clamp(1, 200);
    let search_query = query.get("query").map(|s| s.as_str());
    let order = query.get("order").map(|s| s.as_str());

    match db.list_tags(page, limit, search_query, order) {
        Ok((tags, total)) => HttpResponse::Ok().json(TagListResponse {
            tags,
            total,
            page,
            limit,
        }),
        Err(e) => {
            error!("Failed to list tags: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to list tags".to_string(),
            })
        }
    }
}

pub async fn tag_autocomplete(
    db: web::Data<Db>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> HttpResponse {
    let prefix = query.get("q").map(|s| s.as_str()).unwrap_or("");
    let limit: i64 = query
        .get("limit")
        .and_then(|l| l.parse().ok())
        .unwrap_or(10);
    let limit = limit.clamp(1, 50);

    match db.tag_autocomplete(prefix, limit) {
        Ok(results) => HttpResponse::Ok().json(serde_json::json!({ "tags": results })),
        Err(e) => {
            error!("Failed to autocomplete tags: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to autocomplete tags".to_string(),
            })
        }
    }
}

pub async fn get_tag(
    db: web::Data<Db>,
    path: web::Path<String>,
) -> HttpResponse {
    let name = path.into_inner();
    match db.get_tag_by_name(&name) {
        Ok(Some(tag)) => HttpResponse::Ok().json(tag),
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "Tag not found".to_string(),
        }),
        Err(e) => {
            error!("Failed to get tag: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to get tag".to_string(),
            })
        }
    }
}

pub async fn get_tag_by_id(
    db: web::Data<Db>,
    path: web::Path<i64>,
) -> HttpResponse {
    let id = path.into_inner();
    match db.get_tag_by_id(id) {
        Ok(Some(tag)) => HttpResponse::Ok().json(tag),
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "Tag not found".to_string(),
        }),
        Err(e) => {
            error!("Failed to get tag: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to get tag".to_string(),
            })
        }
    }
}

pub async fn get_tag_posts(
    db: web::Data<Db>,
    path: web::Path<i64>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> HttpResponse {
    let tag_id = path.into_inner();
    let page: i64 = query
        .get("page")
        .and_then(|p| p.parse().ok())
        .unwrap_or(1);
    let limit: i64 = query
        .get("limit")
        .and_then(|l| l.parse().ok())
        .unwrap_or(20);
    let limit = limit.clamp(1, 100);

    match db.get_posts_by_tag(tag_id, page, limit) {
        Ok((posts, total)) => HttpResponse::Ok().json(PostListResponse {
            posts,
            total,
            page,
            limit,
        }),
        Err(e) => {
            error!("Failed to get posts for tag: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to get posts for tag".to_string(),
            })
        }
    }
}