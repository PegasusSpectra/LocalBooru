mod db;
mod e621;
mod models;
mod routes;
mod tagger;

use actix_web::{web, App, HttpServer};
use tokio::sync::mpsc;
use tracing::info;

use crate::db::Db;
use crate::tagger::Tagger;

/// SPA fallback: serve static/index.html for client-side routes
/// (/post/<id>, /pools, /pool/<id>) so deep links and refreshes work.
async fn spa_fallback(_req: actix_web::HttpRequest) -> actix_web::Result<actix_files::NamedFile> {
    actix_files::NamedFile::open("static/index.html")
        .map_err(|_| actix_web::error::ErrorNotFound("index.html not found"))
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    // Initialize tracing
    tracing_subscriber::fmt::init();

    // Ensure directories exist
    std::fs::create_dir_all("uploads").ok();
    std::fs::create_dir_all("models").ok();
    std::fs::create_dir_all("data").ok();
    std::fs::create_dir_all("static").ok();

    // Initialize database
    let db = Db::new("data/booru.db").expect("Failed to initialize database");

    // Create channel for tagger
    let (tag_sender, tag_receiver) = mpsc::channel::<i64>(100);

    // Spawn tagger worker
    let tagger = Tagger::new(db.clone(), "uploads".to_string());
    let tagger_handle = tokio::spawn(async move {
        tagger.run(tag_receiver).await;
    });

    // Shared state
    let db_data = web::Data::new(db);
    let tag_sender_data = web::Data::new(tag_sender);
    let job_registry = web::Data::new(e621::new_registry());

    let host = std::env::var("BOORU_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port = std::env::var("BOORU_PORT").unwrap_or_else(|_| "8080".to_string());
    info!("Starting booru server on http://{}:{}", host, port);

    let server = HttpServer::new(move || {
        App::new()
            .app_data(db_data.clone())
            .app_data(tag_sender_data.clone())
            .app_data(job_registry.clone())
            // Don't let browsers cache static files — this is a local server
            .wrap(
                actix_web::middleware::DefaultHeaders::new()
                    .add(("Cache-Control", "no-cache")),
            )
            // Static files
            .service(
                actix_files::Files::new("/static", "static/")
                    .index_file("index.html")
                    .prefer_utf8(true),
            )
            // Serve uploads
            .service(
                actix_files::Files::new("/uploads", "uploads/")
                    .prefer_utf8(true),
            )
            // API routes
            .route("/api/posts", web::get().to(routes::posts::list_posts))
            .route("/api/posts", web::post().to(routes::posts::upload_post))
            .route("/api/posts/random", web::get().to(routes::posts::get_random_post))
            .route("/api/posts/{id}", web::get().to(routes::posts::get_post))
            .route("/api/posts/{id}", web::delete().to(routes::posts::delete_post))
            .route("/api/posts/{id}", web::patch().to(routes::posts::update_post))
            .route("/api/images/{filename}", web::get().to(routes::posts::serve_image))
            .route("/api/thumbs/{filename}", web::get().to(routes::posts::serve_thumbnail))
            .route("/api/tags", web::get().to(routes::tags::list_tags))
            .route("/api/tags/autocomplete", web::get().to(routes::tags::tag_autocomplete))
            .route("/api/tags/name/{name}", web::get().to(routes::tags::get_tag))
            .route("/api/tags/{id}", web::get().to(routes::tags::get_tag_by_id))
            .route("/api/tags/{id}/posts", web::get().to(routes::tags::get_tag_posts))
            // e621 import + account
            .route("/api/e621/import", web::post().to(routes::e621::import))
            .route(
                "/api/e621/favorite-pools",
                web::get().to(routes::e621::favorite_pools),
            )
            .route(
                "/api/e621/pools/{id}/enrich",
                web::get().to(routes::e621::enrich_pool),
            )
            .route("/api/e621/jobs/{id}", web::get().to(routes::e621::get_job))
            .route("/api/e621/config", web::get().to(routes::e621::get_config))
            .route("/api/e621/config", web::put().to(routes::e621::put_config))
            .route(
                "/api/e621/config",
                web::delete().to(routes::e621::delete_config),
            )
            // Pools (webcomic reader)
            .route("/api/pools", web::get().to(routes::pools::list_pools))
            .route("/api/pools/{id}", web::get().to(routes::pools::get_pool))
            .route(
                "/api/posts/{id}/pools",
                web::get().to(routes::pools::get_post_pools),
            )
            .route(
                "/api/pools/{id}/posts",
                web::get().to(routes::pools::get_pool_posts),
            )
            .route("/api/pools/{id}", web::delete().to(routes::pools::delete_pool))
            // Root redirects to static
            .route("/", web::get().to(|| async {
                actix_web::HttpResponse::Found()
                    .append_header(("Location", "/static/index.html"))
                    .finish()
            }))
            // SPA deep links: serve index.html for client-side routes
            .route("/post/{id}", web::get().to(spa_fallback))
            .route("/pools", web::get().to(spa_fallback))
            .route("/pool/{id}", web::get().to(spa_fallback))
    })
    .bind(format!("{}:{}",
        std::env::var("BOORU_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
        std::env::var("BOORU_PORT").unwrap_or_else(|_| "8080".to_string())
    ))?
    .run();

    // Run server, then clean up tagger
    let result = server.await;
    tagger_handle.abort();
    result
}