use actix_web::{web, HttpResponse};
use tracing::info;

use crate::db::Db;
use crate::models::{ApiError, PoolListResponse};

/// GET /api/pools — all imported pools with post counts.
pub async fn list_pools(db: web::Data<Db>) -> HttpResponse {
    match db.list_pools() {
        Ok(pools) => HttpResponse::Ok().json(PoolListResponse { pools }),
        Err(e) => {
            tracing::error!("Failed to list pools: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to list pools".to_string(),
            })
        }
    }
}

/// GET /api/pools/:id — pool metadata + posts in reading order.
pub async fn get_pool(db: web::Data<Db>, path: web::Path<i64>) -> HttpResponse {
    let pool_id = path.into_inner();
    match db.get_pool(pool_id) {
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "Pool not found".to_string(),
        }),
        Ok(Some(pool)) => match db.get_pool_posts(pool_id) {
            Ok(posts) => HttpResponse::Ok().json(serde_json::json!({
                "pool": pool,
                "posts": posts,
            })),
            Err(e) => {
                tracing::error!("Failed to fetch pool posts: {}", e);
                HttpResponse::InternalServerError().json(ApiError {
                    error: "Failed to fetch pool posts".to_string(),
                })
            }
        },
        Err(e) => {
            tracing::error!("Failed to fetch pool: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to fetch pool".to_string(),
            })
        }
    }
}

/// GET /api/posts/:id/pools — pools this post belongs to (name + position).
pub async fn get_post_pools(db: web::Data<Db>, path: web::Path<i64>) -> HttpResponse {
    let post_id = path.into_inner();
    match db.get_pools_for_post(post_id) {
        Ok(pools) => HttpResponse::Ok().json(serde_json::json!({ "pools": pools })),
        Err(e) => {
            tracing::error!("Failed to fetch pools for post {}: {}", post_id, e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to fetch pools for post".to_string(),
            })
        }
    }
}

/// GET /api/pools/:id/posts — just the posts in reading order.
pub async fn get_pool_posts(db: web::Data<Db>, path: web::Path<i64>) -> HttpResponse {
    let pool_id = path.into_inner();
    match db.get_pool_posts(pool_id) {
        Ok(posts) => HttpResponse::Ok().json(serde_json::json!({ "posts": posts })),
        Err(e) => {
            tracing::error!("Failed to fetch pool posts: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to fetch pool posts".to_string(),
            })
        }
    }
}

/// DELETE /api/pools/:id — forget a pool (posts stay in the gallery).
pub async fn delete_pool(db: web::Data<Db>, path: web::Path<i64>) -> HttpResponse {
    let pool_id = path.into_inner();
    if let Err(e) = db.clear_pool_posts(pool_id) {
        tracing::error!("Failed to clear pool posts: {}", e);
        return HttpResponse::InternalServerError().json(ApiError {
            error: "Failed to delete pool".to_string(),
        });
    }
    info!("Deleted pool #{}", pool_id);
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}