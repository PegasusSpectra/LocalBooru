use anyhow::{Context, Result};
use image::imageops::FilterType;
use std::path::Path;
use tokio::sync::mpsc;
use tracing::{error, info, warn};

use crate::db::Db;

/// Tag entry from the model output
#[derive(Debug, Clone)]
pub struct TagResult {
    pub name: String,
    pub confidence: f64,
    pub category: Option<String>,
}

/// Loads tag names from a CSV file (selected_tags.csv format)
pub fn load_tag_names(path: &str) -> Result<Vec<(String, Option<String>)>> {
    let content = std::fs::read_to_string(path)
        .with_context(|| format!("Failed to read tag file: {}", path))?;

    let mut tags = Vec::new();
    for line in content.lines().skip(1) {
        // Skip header
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() >= 2 {
            let name = parts[0].trim().to_string();
            let category = parts[1].trim().to_string();
            if !name.is_empty() {
                tags.push((name, Some(category)));
            }
        }
    }
    Ok(tags)
}

/// Simple heuristic tagger that generates tags from filename and image properties.
/// This is a fallback when no ONNX model is available.
pub fn heuristic_tag(
    filename: &str,
    width: u32,
    height: u32,
    filesize: u64,
) -> Vec<TagResult> {
    let mut tags = Vec::new();

    // Tag from filename
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("unknown");

    // Split by common separators and generate tags
    for word in stem.split(|c: char| c == '_' || c == '-' || c == ' ' || c == '.') {
        let trimmed = word.trim();
        if trimmed.len() >= 2 {
            tags.push(TagResult {
                name: trimmed.to_lowercase(),
                confidence: 0.95,
                category: Some("general".to_string()),
            });
        }
    }

    // Aspect ratio tags
    if width > height {
        tags.push(TagResult {
            name: "landscape".to_string(),
            confidence: 0.99,
            category: Some("general".to_string()),
        });
    } else if height > width {
        tags.push(TagResult {
            name: "portrait".to_string(),
            confidence: 0.99,
            category: Some("general".to_string()),
        });
    } else {
        tags.push(TagResult {
            name: "square".to_string(),
            confidence: 0.99,
            category: Some("general".to_string()),
        });
    }

    // Size category
    if filesize > 1_000_000 {
        tags.push(TagResult {
            name: "large_file".to_string(),
            confidence: 0.90,
            category: Some("general".to_string()),
        });
    }

    // Resolution category
    if width >= 1920 || height >= 1920 {
        tags.push(TagResult {
            name: "high_resolution".to_string(),
            confidence: 0.90,
            category: Some("general".to_string()),
        });
    }

    // Color depth / type
    tags.push(TagResult {
        name: "image".to_string(),
        confidence: 1.0,
        category: Some("general".to_string()),
    });

    tags
}

/// Generate a thumbnail for an image file
pub fn generate_thumbnail(input_path: &str, output_path: &str, size: u32) -> Result<()> {
    // Load from memory so files without extensions still work
    let bytes = std::fs::read(input_path)
        .with_context(|| format!("Failed to read image: {}", input_path))?;
    let img = image::load_from_memory(&bytes)
        .with_context(|| format!("Failed to decode image: {}", input_path))?;

    let (w, h) = (img.width(), img.height());
    let ratio = w as f64 / h as f64;

    let (tw, th) = if ratio > 1.0 {
        (size, (size as f64 / ratio) as u32)
    } else {
        ((size as f64 * ratio) as u32, size)
    };

    let thumb = img.resize(tw, th, FilterType::Lanczos3);
    thumb.save(output_path)
        .with_context(|| format!("Failed to save thumbnail: {}", output_path))?;

    Ok(())
}

/// Generate a thumbnail for a video file (first frame) using ffmpeg.
/// Returns Ok(false) when ffmpeg is unavailable or extraction fails —
/// callers treat that as "no thumbnail" (the video itself is served instead).
pub fn generate_video_thumbnail(input_path: &str, output_path: &str) -> bool {
    let output = std::process::Command::new("ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-i",
            input_path,
            "-frames:v",
            "1",
            "-vf",
            "scale=256:-2",
            output_path,
        ])
        .output();

    match output {
        Ok(o) if o.status.success() => Path::new(output_path).exists(),
        Ok(o) => {
            warn!(
                "ffmpeg failed for {}: {}",
                input_path,
                String::from_utf8_lossy(&o.stderr).trim()
            );
            false
        }
        Err(_) => {
            warn!("ffmpeg not found — video posts will have no thumbnail");
            false
        }
    }
}

/// Background tagger that processes pending posts
pub struct Tagger {
    db: Db,
    uploads_dir: String,
    tag_names: Option<Vec<(String, Option<String>)>>,
}

impl Tagger {
    pub fn new(db: Db, uploads_dir: String) -> Self {
        // Try to load tag names from model directory
        let csv_path = format!("{}/selected_tags.csv", uploads_dir);
        let tag_names = if Path::new(&csv_path).exists() {
            match load_tag_names(&csv_path) {
                Ok(names) => {
                    info!("Loaded {} tag names from CSV", names.len());
                    Some(names)
                }
                Err(e) => {
                    warn!("Failed to load tag names: {}", e);
                    None
                }
            }
        } else {
            None
        };

        Tagger {
            db,
            uploads_dir,
            tag_names,
        }
    }

    /// Process a single post: generate thumbnail + tags
    pub fn process_post(&self, post_id: i64) -> Result<()> {
        info!("Processing post #{}", post_id);

        let post = self
            .db
            .get_post_by_id(post_id)?
            .context("Post not found")?;

        let file_path = format!("{}/{}", self.uploads_dir, post.hash);
        let thumb_path = format!("{}/thumb_{}.jpg", self.uploads_dir, post.hash);

        // Generate thumbnail if not exists
        if !Path::new(&thumb_path).exists() {
            match generate_thumbnail(&file_path, &thumb_path, 256) {
                Ok(_) => info!("Generated thumbnail for post #{}", post_id),
                Err(e) => warn!("Failed to generate thumbnail for post #{}: {}", post_id, e),
            }
        }

        // Generate tags
        let tags = if let Some(ref tag_names) = self.tag_names {
            // Use model-based tagging
            self.model_tag(&file_path, tag_names)?
        } else {
            // Use heuristic tagging
            let (w, h) = if let (Some(w), Some(h)) = (post.width, post.height) {
                (w as u32, h as u32)
            } else {
                (800, 600)
            };
            let filesize = post.filesize.unwrap_or(0) as u64;
            heuristic_tag(&post.filename, w, h, filesize)
        };

        // Store tags
        let tag_tuples: Vec<(String, Option<String>, f64)> = tags
            .iter()
            .map(|t| (t.name.clone(), t.category.clone(), t.confidence))
            .collect();

        self.db.set_post_tags(post_id, &tag_tuples)?;
        self.db.set_tag_status(post_id, "done")?;

        info!("Finished processing post #{} with {} tags", post_id, tags.len());
        Ok(())
    }

    /// Model-based tagging using ONNX (placeholder — implement when model is available)
    fn model_tag(
        &self,
        _file_path: &str,
        _tag_names: &[(String, Option<String>)],
    ) -> Result<Vec<TagResult>> {
        // TODO: Implement ONNX inference when model is available
        // For now, fall back to heuristic
        warn!("ONNX model tagging not yet implemented, using heuristic fallback");
        Ok(vec![])
    }

    /// Run the background processing loop
    pub async fn run(&self, mut rx: mpsc::Receiver<i64>) {
        info!("Tagger worker started");
        while let Some(post_id) = rx.recv().await {
            self.db.set_tag_status(post_id, "processing").ok();
            if let Err(e) = self.process_post(post_id) {
                error!("Failed to process post #{}: {}", post_id, e);
                self.db.set_tag_status(post_id, "failed").ok();
            }
        }
        info!("Tagger worker stopped");
    }
}