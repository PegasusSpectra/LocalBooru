use actix_web::{web, HttpRequest, HttpResponse};
use sha2::{Digest, Sha256};
use tracing::{error, info, warn};

use crate::db::Db;
use crate::models::*;

pub async fn list_posts(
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
        .unwrap_or(20);
    let limit = limit.clamp(1, 100);
    let search_query = query.get("query").map(|s| s.as_str());
    let rating = query.get("rating").map(|s| s.as_str());
    let order = query.get("order").map(|s| s.as_str());
    let fav_only = query
        .get("fav")
        .map(|f| f == "1" || f.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    // Source-site filter: board id ("e621", "danbooru", ...) or "local" for
    // manual uploads.
    let site = query.get("site").map(|s| s.as_str());

    match db.list_posts(page, limit, search_query, rating, order, fav_only, site) {
        Ok((posts, total)) => HttpResponse::Ok().json(PostListResponse {
            posts,
            total,
            page,
            limit,
        }),
        Err(e) => {
            error!("Failed to list posts: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to list posts".to_string(),
            })
        }
    }
}

pub async fn get_post(
    db: web::Data<Db>,
    path: web::Path<i64>,
) -> HttpResponse {
    let id = path.into_inner();
    match db.get_post_by_id(id) {
        Ok(Some(post)) => HttpResponse::Ok().json(post),
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "Post not found".to_string(),
        }),
        Err(e) => {
            error!("Failed to get post {}: {}", id, e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to get post".to_string(),
            })
        }
    }
}

pub async fn get_random_post(db: web::Data<Db>) -> HttpResponse {
    match db.get_random_post() {
        Ok(Some(post)) => HttpResponse::Ok().json(post),
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "No posts found".to_string(),
        }),
        Err(e) => {
            error!("Failed to get random post: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to get random post".to_string(),
            })
        }
    }
}

pub async fn upload_post(
    db: web::Data<Db>,
    tag_sender: web::Data<tokio::sync::mpsc::Sender<i64>>,
    req: HttpRequest,
    payload: web::Payload,
) -> HttpResponse {
    use actix_multipart::Multipart;
    use futures_util::StreamExt;

    let mut multipart = Multipart::new(req.headers(), payload);
    let mut file_data: Option<Vec<u8>> = None;
    let mut filename = String::from("unknown");

    while let Some(item) = multipart.next().await {
        match item {
            Ok(mut field) => {
                let name = field.name().to_string();
                if name == "file" || name == "image" {
                    let disp = field.content_disposition();
                    if let Some(f) = disp.get_filename() {
                        filename = f.to_string();
                    }
                    let mut buf = Vec::new();
                    while let Some(chunk) = field.next().await {
                        match chunk {
                            Ok(data) => buf.extend_from_slice(&data),
                            Err(e) => {
                                error!("Failed to read upload chunk: {}", e);
                                return HttpResponse::BadRequest().json(ApiError {
                                    error: "Failed to read file data".to_string(),
                                });
                            }
                        }
                    }
                    file_data = Some(buf);
                }
            }
            Err(e) => {
                error!("Multipart error: {}", e);
                return HttpResponse::BadRequest().json(ApiError {
                    error: format!("Invalid multipart data: {}", e),
                });
            }
        }
    }

    let file_bytes = match file_data {
        Some(data) if !data.is_empty() => data,
        _ => {
            return HttpResponse::BadRequest().json(ApiError {
                error: "No file uploaded".to_string(),
            })
        }
    };

    // Compute SHA-256 hash
    let mut hasher = Sha256::new();
    hasher.update(&file_bytes);
    let hash = format!("{:x}", hasher.finalize());

    // Check for duplicate
    match db.get_post_by_hash(&hash) {
        Ok(Some(existing)) => {
            return HttpResponse::Ok().json(UploadResponse { post: existing });
        }
        Ok(None) => {}
        Err(e) => {
            error!("Failed to check hash: {}", e);
        }
    }

    // Get image dimensions
    let (width, height) = match image::load_from_memory(&file_bytes) {
        Ok(img) => {
            let (w, h) = (img.width() as i64, img.height() as i64);
            (Some(w), Some(h))
        }
        Err(_) => (None, None),
    };

    // Detect mime type
    let mime_type = image::guess_format(&file_bytes)
        .ok()
        .map(|fmt| format!("{:?}", fmt).to_lowercase());

    // Save file
    let file_path = format!("uploads/{}", hash);
    if let Err(e) = std::fs::write(&file_path, &file_bytes) {
        error!("Failed to write file: {}", e);
        return HttpResponse::InternalServerError().json(ApiError {
            error: "Failed to save file".to_string(),
        });
    }

    // Insert into database
    let post_id = match db.insert_post(
        &hash,
        &filename,
        width,
        height,
        Some(file_bytes.len() as i64),
        mime_type.as_deref(),
        None,
        None,
    ) {
        Ok(id) => id,
        Err(e) => {
            error!("Failed to insert post: {}", e);
            // Clean up file
            let _ = std::fs::remove_file(&file_path);
            return HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to create post record".to_string(),
            });
        }
    };

    info!("Uploaded post #{} ({})", post_id, filename);

    // Send to tagger
    if let Err(e) = tag_sender.send(post_id).await {
        warn!("Failed to queue post for tagging: {}", e);
    }

    // Return the post (without tags yet, they'll be added by the tagger)
    match db.get_post_by_id(post_id) {
        Ok(Some(post)) => HttpResponse::Ok().json(UploadResponse { post }),
        Ok(None) => HttpResponse::InternalServerError().json(ApiError {
            error: "Post created but not found".to_string(),
        }),
        Err(e) => {
            error!("Failed to fetch created post: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Post created but failed to fetch".to_string(),
            })
        }
    }
}

pub async fn delete_post(
    db: web::Data<Db>,
    path: web::Path<i64>,
) -> HttpResponse {
    let id = path.into_inner();

    // Get post to find file path
    let post = match db.get_post_by_id(id) {
        Ok(Some(p)) => p,
        Ok(None) => {
            return HttpResponse::NotFound().json(ApiError {
                error: "Post not found".to_string(),
            })
        }
        Err(e) => {
            error!("Failed to get post for delete: {}", e);
            return HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to delete post".to_string(),
            });
        }
    };

    // Delete from database
    if let Err(e) = db.delete_post(id) {
        error!("Failed to delete post from db: {}", e);
        return HttpResponse::InternalServerError().json(ApiError {
            error: "Failed to delete post".to_string(),
        });
    }

    // Delete file and thumbnail
    let file_path = format!("uploads/{}", post.hash);
    let thumb_path = format!("uploads/thumb_{}.jpg", post.hash);
    let _ = std::fs::remove_file(&file_path);
    let _ = std::fs::remove_file(&thumb_path);

    info!("Deleted post #{}", id);
    HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
}

pub async fn update_post(
    db: web::Data<Db>,
    path: web::Path<i64>,
    body: web::Json<UpdatePostRequest>,
) -> HttpResponse {
    let id = path.into_inner();

    if let Err(e) = db.update_post(
        id,
        body.rating.as_deref(),
        body.source.as_deref(),
    ) {
        error!("Failed to update post: {}", e);
        return HttpResponse::InternalServerError().json(ApiError {
            error: "Failed to update post".to_string(),
        });
    }

    // Update tags if provided
    if let Some(ref tags) = body.tags {
        let tag_tuples: Vec<(String, Option<String>, f64)> = tags
            .iter()
            .map(|t| (t.clone(), None, 1.0))
            .collect();
        if let Err(e) = db.set_post_tags(id, &tag_tuples) {
            error!("Failed to update tags: {}", e);
        }
    }

    match db.get_post_by_id(id) {
        Ok(Some(post)) => HttpResponse::Ok().json(post),
        Ok(None) => HttpResponse::NotFound().json(ApiError {
            error: "Post not found after update".to_string(),
        }),
        Err(e) => {
            error!("Failed to fetch updated post: {}", e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to fetch updated post".to_string(),
            })
        }
    }
}

/// POST /api/posts/{id}/favorite — toggle the local star flag.
pub async fn set_favorite(
    db: web::Data<Db>,
    path: web::Path<i64>,
    body: web::Json<FavoriteRequest>,
) -> HttpResponse {
    let id = path.into_inner();
    if let Err(e) = db.set_favorite(id, body.favorite) {
        error!("Failed to set favorite on post {}: {}", id, e);
        return HttpResponse::InternalServerError().json(ApiError {
            error: "Failed to update favorite".to_string(),
        });
    }
    HttpResponse::Ok().json(serde_json::json!({ "ok": true, "favorite": body.favorite }))
}

/// POST /api/posts/{id}/tags — attach/detach tags without replacing the rest.
pub async fn edit_post_tags(
    db: web::Data<Db>,
    path: web::Path<i64>,
    body: web::Json<TagsEditRequest>,
) -> HttpResponse {
    let id = path.into_inner();

    // Verify the post exists first
    match db.get_post_by_id(id) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return HttpResponse::NotFound().json(ApiError {
                error: "Post not found".to_string(),
            })
        }
        Err(e) => {
            error!("Failed to load post {}: {}", id, e);
            return HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to load post".to_string(),
            });
        }
    }

    let mut added = 0;
    if !body.add.is_empty() {
        match db.add_post_tags(id, &body.add) {
            Ok(n) => added = n,
            Err(e) => {
                error!("Failed to add tags to post {}: {}", id, e);
                return HttpResponse::InternalServerError().json(ApiError {
                    error: "Failed to add tags".to_string(),
                });
            }
        }
    }
    let mut removed = 0;
    for name in &body.remove {
        match db.remove_post_tag(id, name) {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => {
                error!("Failed to remove tag '{}' from post {}: {}", name, id, e);
            }
        }
    }

    match db.get_post_by_id(id) {
        Ok(Some(post)) => HttpResponse::Ok().json(serde_json::json!({
            "ok": true,
            "added": added,
            "removed": removed,
            "post": post,
        })),
        Ok(None) => HttpResponse::InternalServerError().json(ApiError {
            error: "Post vanished after tag edit".to_string(),
        }),
        Err(e) => {
            error!("Failed to fetch post {}: {}", id, e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to fetch updated post".to_string(),
            })
        }
    }
}

/// GET /api/posts/{id}/duplicates — other posts with identical dimensions and
/// filesize (likely re-encodes of the same artwork).
pub async fn get_duplicates(
    db: web::Data<Db>,
    path: web::Path<i64>,
) -> HttpResponse {
    let id = path.into_inner();
    match db.find_similar_files(id) {
        Ok(posts) => HttpResponse::Ok().json(serde_json::json!({
            "duplicates": posts.into_iter().map(|p| serde_json::json!({
                "id": p.id,
                "hash": p.hash,
                "filename": p.filename,
            })).collect::<Vec<_>>(),
        })),
        Err(e) => {
            error!("Failed to find duplicates for post {}: {}", id, e);
            HttpResponse::InternalServerError().json(ApiError {
                error: "Failed to look up duplicates".to_string(),
            })
        }
    }
}

pub async fn serve_image(
    path: web::Path<String>,
) -> HttpResponse {
    let filename = path.into_inner();
    let file_path = format!("uploads/{}", filename);

    match std::fs::read(&file_path) {
        Ok(data) => {
            let mime = if data.len() >= 12 && &data[4..8] == b"ftyp" {
                // MP4/M4V (ISO BMFF) — the ftyp box sits at offset 4
                "video/mp4".to_string()
            } else if data.len() >= 4 && &data[0..4] == b"\x1a\x45\xdf\xa3" {
                // WebM/Matroska (EBML magic)
                "video/webm".to_string()
            } else {
                image::guess_format(&data)
                    .map(|fmt| format!("{:?}", fmt).to_lowercase())
                    .unwrap_or_else(|_| "application/octet-stream".to_string())
            };

            HttpResponse::Ok()
                .content_type(mime)
                .body(data)
        }
        Err(_) => HttpResponse::NotFound().body("File not found"),
    }
}

pub async fn serve_thumbnail(
    path: web::Path<String>,
) -> HttpResponse {
    let filename = path.into_inner();
    let file_path = format!("uploads/thumb_{}.jpg", filename);

    match std::fs::read(&file_path) {
        Ok(data) => HttpResponse::Ok()
            .content_type("image/jpeg")
            .body(data),
        Err(_) => {
            // Fall back to full image
            let full_path = format!("uploads/{}", filename);
            match std::fs::read(&full_path) {
                Ok(data) => {
                    let mime = image::guess_format(&data)
                        .map(|fmt| format!("{:?}", fmt).to_lowercase())
                        .unwrap_or_else(|_| "application/octet-stream".to_string());
                    HttpResponse::Ok().content_type(mime).body(data)
                }
                Err(_) => HttpResponse::NotFound().body("Image not found"),
            }
        }
    }
}