//! booru-gui — a desktop viewer for the local booru's SQLite database.
//!
//! Reads the same data/booru.db the server writes (opened read-only, with a
//! busy timeout so it coexists with running imports). Browse the gallery,
//! inspect posts and their tags, walk pools in reading order.
//!
//! Usage: booru-gui.exe [path\to\booru.db]   (default: data/booru.db)

use eframe::egui::{self, ColorImage, Context, RichText, TextureHandle, Vec2};
use rusqlite::{params, types::Value, Connection, OpenFlags, ToSql};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const TILE: f32 = 170.0;
const PAGE_SIZE: i64 = 120;
const READER_WIDTH: f32 = 860.0;
const MAX_TEX: usize = 200;
const E621_BASE: &str = "https://e621.net";

// ---------------------------------------------------------------- rows

#[derive(Clone)]
struct PostRow {
    id: i64,
    hash: String,
    filename: String,
    width: Option<i64>,
    height: Option<i64>,
    filesize: Option<i64>,
    mime_type: Option<String>,
    rating: String,
    source: Option<String>,
    created_at: String,
    e621_id: Option<i64>,
}

impl PostRow {
    fn from_row(r: &rusqlite::Row) -> rusqlite::Result<Self> {
        Ok(PostRow {
            id: r.get(0)?,
            hash: r.get(1)?,
            filename: r.get(2)?,
            width: r.get(3)?,
            height: r.get(4)?,
            filesize: r.get(5)?,
            mime_type: r.get(6)?,
            rating: r.get(7)?,
            source: r.get(8)?,
            created_at: r.get(9)?,
            e621_id: r.get(10)?,
        })
    }
    fn is_video(&self) -> bool {
        self.mime_type.as_deref().unwrap_or("").starts_with("video/")
    }
    fn thumb_path(&self, root: &Path) -> PathBuf {
        root.join("uploads").join(format!("thumb_{}.jpg", self.hash))
    }
    fn file_path(&self, root: &Path) -> PathBuf {
        root.join("uploads").join(&self.hash)
    }
}

/// Locate the booru project root: the directory containing data/booru.db.
/// Searches the current dir and the exe's dir, walking up from each, so the
/// exe works when double-clicked from build/ or anywhere else.
fn find_root() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    for start in starts {
        let mut dir = Some(start.as_path());
        while let Some(d) = dir {
            if d.join("data").join("booru.db").exists() {
                return Some(d.to_path_buf());
            }
            dir = d.parent();
        }
    }
    None
}

#[derive(Clone)]
struct PoolRow {
    id: i64,
    name: Option<String>,
    description: Option<String>,
    post_count: i64,
}

#[derive(Clone)]
struct PoolPage {
    position: i64,
    post: PostRow,
}

// ---------------------------------------------------------------- app

#[derive(PartialEq, Clone, Copy)]
enum View {
    Gallery,
    Pools,
    PoolReader,
    Tags,
    Post,
}

struct BooruApp {
    conn: Connection,
    db_path: PathBuf,
    /// Project root (dir containing data/ + uploads/); image paths resolve here
    root: PathBuf,

    view: View,
    prev_view: View,

    // gallery state
    posts: Vec<PostRow>,
    total: i64,
    page: i64,
    rating_filter: String, // "any" | "g" | "q" | "e" | "unknown"
    tag_filters: Vec<String>,
    tag_input: String,

    // post detail
    selected: Option<PostRow>,
    selected_tags: Vec<String>,
    selected_pools: Vec<String>,

    // pools
    pools: Vec<PoolRow>,
    pool_pages: Vec<PoolPage>,
    current_pool: Option<PoolRow>,

    // tags
    top_tags: Vec<(String, i64)>,

    status: String,
    textures: HashMap<String, TextureHandle>,
    tex_order: Vec<String>,
    /// Fullscreen image viewer on the details page
    fullscreen: bool,
}

fn main() -> Result<(), eframe::Error> {
    // Explicit arg wins; otherwise locate the project root (works when the
    // exe is double-clicked from build/ or any other folder).
    let (db_path, root) = match std::env::args().nth(1) {
        Some(arg) => {
            let p = PathBuf::from(arg);
            let root = p
                .parent()
                .and_then(|p| p.parent())
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
            (p, root)
        }
        None => match find_root() {
            Some(root) => (root.join("data").join("booru.db"), root),
            None => {
                eprintln!("Could not find data/booru.db — pass the db path as an argument.");
                (PathBuf::from("data/booru.db"), std::env::current_dir().unwrap_or_default())
            }
        },
    };

    let conn = match open_db(&db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Failed to open {}: {}", db_path.display(), e);
            std::process::exit(1);
        }
    };

    let mut app = BooruApp::new(conn, db_path, root);
    app.refresh_posts();
    app.refresh_pools();

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1280.0, 820.0])
            .with_title("Local Booru"),
        ..Default::default()
    };
    eframe::run_native(
        "Local Booru",
        options,
        Box::new(|_cc| Box::new(app)),
    )
}

fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(Duration::from_secs(10))?;
    Ok(conn)
}

/// Build a `&[&dyn ToSql>` slice from owned Values (rusqlite's
/// params_from_iter helper isn't public in 0.31).
fn to_params(values: &[Value]) -> Vec<&dyn ToSql> {
    values.iter().map(|v| v as &dyn ToSql).collect()
}

impl BooruApp {
    fn new(conn: Connection, db_path: PathBuf, root: PathBuf) -> Self {
        BooruApp {
            conn,
            db_path,
            root,
            view: View::Gallery,
            prev_view: View::Gallery,
            posts: Vec::new(),
            total: 0,
            page: 1,
            rating_filter: "any".into(),
            tag_filters: Vec::new(),
            tag_input: String::new(),
            selected: None,
            selected_tags: Vec::new(),
            selected_pools: Vec::new(),
            pools: Vec::new(),
            pool_pages: Vec::new(),
            current_pool: None,
            top_tags: Vec::new(),
            status: String::new(),
            textures: HashMap::new(),
            tex_order: Vec::new(),
            fullscreen: false,
        }
    }

    fn fail(&mut self, e: rusqlite::Error) {
        self.status = format!("DB error: {}", e);
    }

    // ---- queries

    fn tag_clause(&self) -> (String, Vec<Value>) {
        let mut w = String::new();
        let mut args: Vec<Value> = Vec::new();
        for t in &self.tag_filters {
            w.push_str(
                " AND id IN (SELECT post_id FROM post_tags pt \
                 JOIN tags t ON t.id = pt.tag_id \
                 WHERE t.name = ? COLLATE NOCASE)",
            );
            args.push(Value::Text(t.clone()));
        }
        (w, args)
    }

    fn refresh_posts(&mut self) {
        let (tag_w, mut args) = self.tag_clause();
        let mut rating_w = String::new();
        if self.rating_filter != "any" {
            rating_w = " AND rating = ?".into();
            args.push(Value::Text(self.rating_filter.clone()));
        }
        let cols = "id, hash, filename, width, height, filesize, mime_type, \
                    rating, source, created_at, e621_id";
        let count_sql =
            format!("SELECT COUNT(*) FROM posts WHERE 1=1{}{}", tag_w, rating_w);
        let pargs0 = to_params(&args);
        let total: i64 = match self.conn.query_row(&count_sql, pargs0.as_slice(), |r| {
            r.get(0)
        }) {
            Ok(n) => n,
            Err(e) => return self.fail(e),
        };
        let list_sql = format!(
            "SELECT {} FROM posts WHERE 1=1{}{} \
             ORDER BY id DESC LIMIT ? OFFSET ?",
            cols,
            tag_w,
            rating_w
        );
        let mut pargs: Vec<Value> = args.clone();
        pargs.push(Value::Integer(PAGE_SIZE));
        pargs.push(Value::Integer((self.page - 1) * PAGE_SIZE));
        let pargs = to_params(&pargs);
        // and_then owns the statement so the borrow ends before fail()
        let result = self.conn.prepare(&list_sql).and_then(|mut st| {
            st.query_map(pargs.as_slice(), |r| PostRow::from_row(r))
                .map(|rows| rows.filter_map(|r| r.ok()).collect::<Vec<_>>())
        });
        match result {
            Ok(posts) => {
                self.posts = posts;
                self.total = total;
                self.status = format!(
                    "{} posts — showing page {} ({} per page)",
                    total, self.page, PAGE_SIZE
                );
            }
            Err(e) => self.fail(e),
        }
    }

    fn open_post(&mut self, id: i64) {
        let cols = "id, hash, filename, width, height, filesize, mime_type, \
                    rating, source, created_at, e621_id";
        let post = self
            .conn
            .query_row(
                &format!("SELECT {} FROM posts WHERE id = ?", cols),
                params![id],
                |r| PostRow::from_row(r),
            )
            .ok();
        self.selected = post;
        self.selected_tags = self
            .conn
            .prepare(
                "SELECT t.name FROM post_tags pt JOIN tags t ON t.id = pt.tag_id \
                 WHERE pt.post_id = ? ORDER BY pt.confidence DESC, t.name",
            )
            .and_then(|mut st| {
                let rows = st.query_map(params![id], |r| r.get::<_, String>(0))?;
                Ok(rows.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_default();
        self.selected_pools = self
            .conn
            .prepare(
                "SELECT p.name FROM pool_posts pp JOIN pools p ON p.id = pp.pool_id \
                 WHERE pp.post_id = ? ORDER BY p.name",
            )
            .and_then(|mut st| {
                let rows = st.query_map(params![id], |r| r.get::<_, Option<String>>(0))?;
                Ok(rows.filter_map(|r| r.ok()).flatten().collect())
            })
            .unwrap_or_default();
        self.prev_view = self.view;
        self.fullscreen = false;
        self.view = View::Post;
    }

    fn refresh_pools(&mut self) {
        self.pools = self
            .conn
            .prepare(
                "SELECT p.id, p.name, p.description, \
                 (SELECT COUNT(*) FROM pool_posts pp WHERE pp.pool_id = p.id) \
                 FROM pools p ORDER BY p.name COLLATE NOCASE",
            )
            .and_then(|mut st| {
                let rows = st.query_map([], |r| Ok(PoolRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    post_count: r.get(3)?,
                }))?;
                Ok(rows.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_else(|e| {
                self.fail(e);
                Vec::new()
            });
    }

    fn open_pool(&mut self, id: i64) {
        let pool = self.pools.iter().find(|p| p.id == id).cloned();
        self.pool_pages = self
            .conn
            .prepare(
                "SELECT pp.position, p.id, p.hash, p.filename, p.width, p.height, \
                 p.filesize, p.mime_type, p.rating, p.source, p.created_at, p.e621_id \
                 FROM pool_posts pp JOIN posts p ON p.id = pp.post_id \
                 WHERE pp.pool_id = ? ORDER BY pp.position",
            )
            .and_then(|mut st| {
                let rows = st.query_map(params![id], |r| Ok(PoolPage {
                    position: r.get(0)?,
                    post: PostRow {
                        id: r.get(1)?,
                        hash: r.get(2)?,
                        filename: r.get(3)?,
                        width: r.get(4)?,
                        height: r.get(5)?,
                        filesize: r.get(6)?,
                        mime_type: r.get(7)?,
                        rating: r.get(8)?,
                        source: r.get(9)?,
                        created_at: r.get(10)?,
                        e621_id: r.get(11)?,
                    },
                }))?;
                Ok(rows.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_default();
        self.current_pool = pool;
        self.view = View::PoolReader;
    }

    fn refresh_tags(&mut self) {
        self.top_tags = self
            .conn
            .prepare(
                "SELECT name, count FROM tags WHERE count > 0 \
                 ORDER BY count DESC, name LIMIT 500",
            )
            .and_then(|mut st| {
                let rows = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })?;
                Ok(rows.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_default();
    }

    // ---- textures

    fn texture(&mut self, ctx: &Context, path: &Path, max_dim: u32) -> Option<TextureHandle> {
        let key = format!(
            "{}#{}#{}",
            path.display(),
            std::fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0),
            max_dim
        );
        if let Some(t) = self.textures.get(&key) {
            return Some(t.clone());
        }
        // load_from_memory sniffs magic bytes — originals are stored
        // WITHOUT file extensions (uploads/<hash>), and image::open keys
        // off the extension, so it failed on every original.
        let bytes = std::fs::read(path).ok()?;
        let mut img = image::load_from_memory(&bytes).ok()?;
        // Keep giant originals out of VRAM: downscale beyond max_dim
        if img.width().max(img.height()) > max_dim {
            img = img.resize(
                max_dim,
                max_dim,
                image::imageops::FilterType::Lanczos3,
            );
        }
        let rgba = img.to_rgba8();
        let ci = ColorImage::from_rgba_unmultiplied(
            [rgba.width() as usize, rgba.height() as usize],
            rgba.as_raw(),
        );
        let tex = ctx.load_texture(&key, ci, egui::TextureOptions::LINEAR);
        // Evict oldest when the cache grows too big
        if self.textures.len() >= MAX_TEX {
            let overflow = self.textures.len() - MAX_TEX / 2;
            for k in self.tex_order.drain(..overflow) {
                self.textures.remove(&k);
            }
        }
        self.tex_order.retain(|k| self.textures.contains_key(k));
        self.tex_order.push(key.clone());
        self.textures.insert(key, tex.clone());
        Some(tex)
    }

    // ---- UI

    fn rating_color(rating: &str) -> egui::Color32 {
        match rating {
            "g" => egui::Color32::from_rgb(80, 200, 120),
            "q" => egui::Color32::from_rgb(230, 180, 60),
            "e" => egui::Color32::from_rgb(230, 80, 80),
            _ => egui::Color32::GRAY,
        }
    }

    fn post_tile(&mut self, ui: &mut egui::Ui, ctx: &Context, post: &PostRow) {
        if let Some(tex) = self.texture(ctx, &post.thumb_path(&self.root), 512) {
            let resp = ui.add(
                egui::ImageButton::new(egui::Image::from_texture(&tex).max_size(Vec2::splat(TILE))),
            );
            if resp.clicked() {
                self.open_post(post.id);
            }
            resp.on_hover_text(format!(
                "#{} · {}{}{}",
                post.id,
                post.e621_id.map(|e| format!("e621:{} · ", e)).unwrap_or_default(),
                post.width.map(|w| format!("{}×{} · ", w, post.height.unwrap_or(0))).unwrap_or_default(),
                post.rating,
            ));
        } else {
            // Placeholder for missing thumbnails / videos
            let (rect, resp) =
                ui.allocate_exact_size(Vec2::splat(TILE), egui::Sense::click());
            ui.painter().rect(
                rect,
                6.0,
                egui::Color32::from_rgb(24, 26, 32),
                egui::Stroke::new(1.0, egui::Color32::from_rgb(40, 44, 54)),
            );
            ui.painter().text(
                rect.center(),
                egui::Align2::CENTER_CENTER,
                if post.is_video() { "▶ video" } else { "no thumb" },
                egui::FontId::proportional(14.0),
                egui::Color32::GRAY,
            );
            if resp.clicked() {
                self.open_post(post.id);
            }
        }
    }

    fn gallery_ui(&mut self, ui: &mut egui::Ui, ctx: &Context) {
        let old_rating = self.rating_filter.clone();
        // Whole gallery scrolls (filters + grid + pagination)
        egui::ScrollArea::vertical()
            .show(ui, |ui| {
                // Filter bar
                ui.horizontal(|ui| {
                    ui.label("Rating:");
                    egui::ComboBox::from_id_source("rating_filter")
                        .selected_text(&self.rating_filter)
                        .show_ui(ui, |ui| {
                            for (v, label) in [
                                ("any", "any"),
                                ("s", "s — safe (rating:safe)"),
                                ("q", "q — questionable (rating:questionable)"),
                                ("e", "e — explicit (rating:explicit)"),
                                ("g", "g — general (rating:safe)"),
                                ("unknown", "unknown"),
                            ] {
                                ui.selectable_value(
                                    &mut self.rating_filter,
                                    v.to_string(),
                                    label,
                                );
                            }
                        });
                    ui.separator();
                    ui.label(
                        RichText::new(format!("{} posts", self.total))
                            .color(egui::Color32::GRAY),
                    );
                });

                // Active tag filters as chips
                if !self.tag_filters.is_empty() {
                    ui.horizontal_wrapped(|ui| {
                        for t in self.tag_filters.clone() {
                            let resp = ui.add(
                                egui::Button::new(
                                    RichText::new(format!("{} ✕", t))
                                        .color(egui::Color32::from_rgb(255, 122, 26)),
                                ),
                            );
                            if resp.clicked() {
                                self.tag_filters.retain(|x| x != &t);
                                self.page = 1;
                                self.refresh_posts();
                            }
                        }
                    });
                }

                // Tag search input
                ui.horizontal(|ui| {
                    ui.text_edit_singleline(&mut self.tag_input);
                    if ui
                        .button("Filter by tag")
                        .clicked()
                        && !self.tag_input.trim().is_empty()
                    {
                        for t in self.tag_input.split_whitespace() {
                            if !self.tag_filters.iter().any(|x| x.eq_ignore_ascii_case(t)) {
                                self.tag_filters.push(t.to_string());
                            }
                        }
                        self.tag_input.clear();
                        self.page = 1;
                        self.refresh_posts();
                    }
                });
                ui.separator();

                // Grid (clone: post_tile takes &mut self for clicks/navigation)
                let posts = self.posts.clone();
                for row in posts.chunks(6) {
                    ui.horizontal_top(|ui| {
                        for post in row {
                            self.post_tile(ui, ctx, post);
                        }
                    });
                }

                // Pagination
                let max_page = (self.total + PAGE_SIZE - 1) / PAGE_SIZE;
                ui.horizontal(|ui| {
                    if self.page > 1 {
                        if ui.button("← Previous").clicked() {
                            self.page -= 1;
                            self.refresh_posts();
                        }
                    }
                    ui.label(format!("page {}/{}", self.page, max_page.max(1)));
                    if self.page < max_page {
                        if ui.button("Next →").clicked() {
                            self.page += 1;
                            self.refresh_posts();
                        }
                    }
                });
            });

        // Rating dropdown changed -> re-query
        if self.rating_filter != old_rating {
            self.page = 1;
            self.refresh_posts();
        }
    }

    fn post_ui(&mut self, ui: &mut egui::Ui, ctx: &Context) {
        let Some(post) = self.selected.clone() else {
            ui.label("No post selected.");
            return;
        };
        if ui.button("← Back").clicked() {
            self.view = self.prev_view;
        }
        ui.separator();
        egui::ScrollArea::vertical()
            .show(ui, |ui| {
        ui.horizontal_top(|ui| {
            // Image (or video placeholder)
            let is_video = post.is_video();
            let shown = if is_video {
                self.texture(ctx, &post.thumb_path(&self.root), 512)
            } else {
                self.texture(ctx, &post.file_path(&self.root), 1600)
            };
            match shown {
                Some(tex) => {
                    let resp = ui.add(
                        egui::ImageButton::new(
                            egui::Image::from_texture(&tex)
                                .max_size(Vec2::new(760.0, 700.0)),
                        )
                        .frame(false),
                    );
                    if resp.clicked() {
                        self.fullscreen = true;
                    }
                    resp.on_hover_text("Click for fullscreen");
                }
                None => {
                    let (rect, _) = ui.allocate_exact_size(Vec2::new(400.0, 260.0), egui::Sense::hover());
                    ui.painter().rect(rect, 6.0, egui::Color32::from_rgb(24, 26, 32), egui::Stroke::NONE);
                    ui.painter().text(
                        rect.center(),
                        egui::Align2::CENTER_CENTER,
                        if is_video {
                            "▶ Video — play it from the booru web page"
                        } else {
                            "File not found on disk"
                        },
                        egui::FontId::proportional(15.0),
                        egui::Color32::GRAY,
                    );
                }
            }

            ui.separator();

            // Metadata sidebar
            ui.vertical(|ui| {
                ui.heading(format!("Post #{}", post.id));
                ui.horizontal(|ui| {
                    ui.colored_label(Self::rating_color(&post.rating), format!("[{}]", post.rating));
                    if let Some(e) = post.e621_id {
                        ui.label(RichText::new(format!("e621:{}", e)).monospace());
                    }
                });
                ui.label(RichText::new(&post.filename).monospace().small());
                if let (Some(w), Some(h)) = (post.width, post.height) {
                    ui.label(format!("{}×{} px", w, h));
                }
                if let Some(sz) = post.filesize {
                    ui.label(format!("{:.1} MB", sz as f64 / 1_048_576.0));
                }
                if let Some(mt) = &post.mime_type {
                    ui.label(mt.clone());
                }
                ui.label(post.created_at.clone());
                if let Some(src) = &post.source {
                    ui.horizontal(|ui| {
                        ui.label("Source:");
                        ui.hyperlink_to(&src.chars().take(48).collect::<String>(), src);
                    });
                }
                if !self.selected_pools.is_empty() {
                    ui.separator();
                    ui.label(RichText::new("In pools:").strong());
                    for p in self.selected_pools.clone() {
                        if ui.button(p.clone()).clicked() {
                            if let Some(pool) = self.pools.iter().find(|x| {
                                x.name.as_deref() == Some(p.as_str())
                            }) {
                                let pid = pool.id;
                                self.open_pool(pid);
                            }
                        }
                    }
                }
                ui.separator();
                ui.label(RichText::new(format!("Tags ({})", self.selected_tags.len())).strong());
                egui::ScrollArea::vertical()
                    .max_height(380.0)
                    .show(ui, |ui| {
                        ui.add(
                            egui::Label::new(
                                RichText::new(self.selected_tags.join("  ·  "))
                                    .monospace()
                                    .small(),
                            )
                            .wrap(true),
                        );
                    });
            });
        });
            });
    }

    fn pools_ui(&mut self, ui: &mut egui::Ui) {
        ui.heading(format!("Pools ({})", self.pools.len()));
        egui::ScrollArea::vertical().show(ui, |ui| {
            for pool in self.pools.clone() {
                ui.horizontal(|ui| {
                    ui.group(|ui| {
                        ui.horizontal(|ui| {
                            if ui
                                .button(RichText::new(format!(
                                    "{}",
                                    pool.name.clone().unwrap_or_else(|| format!("pool {}", pool.id))
                                ))
                                .strong())
                                .clicked()
                            {
                                self.open_pool(pool.id);
                            }
                            ui.colored_label(
                                egui::Color32::GRAY,
                                format!("#{} · {} posts", pool.id, pool.post_count),
                            );
                        });
                        if let Some(d) = &pool.description {
                            let first = d.lines().next().unwrap_or("").chars().take(110).collect::<String>();
                            ui.label(RichText::new(first).small().color(egui::Color32::GRAY));
                        }
                    });
                });
            }
        });
    }

    fn pool_reader_ui(&mut self, ui: &mut egui::Ui, ctx: &Context) {
        if ui.button("← All pools").clicked() {
            self.view = View::Pools;
        }
        if let Some(pool) = &self.current_pool {
            ui.horizontal(|ui| {
                ui.heading(pool.name.clone().unwrap_or_else(|| format!("Pool {}", pool.id)));
                ui.colored_label(egui::Color32::GRAY, format!("#{} · {} pages", pool.id, self.pool_pages.len()));
            });
            if let Some(d) = &pool.description {
                ui.collapsing("Description", |ui| {
                    ui.label(d);
                });
            }
        }
        ui.separator();
        egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                for page in self.pool_pages.clone() {
                    ui.horizontal(|ui| {
                        ui.colored_label(
                            egui::Color32::DARK_GRAY,
                            RichText::new(format!("{:>3}", page.position + 1)).monospace(),
                        );
                    });
                    // Reserve the page's exact space from the DB aspect ratio
                    // (no decode needed), then only load the texture when the
                    // page is actually on screen — decoding every page of a
                    // big pool at once is what crashed the app.
                    let size = match (page.post.width, page.post.height) {
                        (Some(w), Some(h)) if w > 0 && h > 0 => {
                            let scale = (READER_WIDTH / w as f32).min(1.0);
                            Vec2::new(w as f32 * scale, h as f32 * scale)
                        }
                        _ => Vec2::new(READER_WIDTH, READER_WIDTH * 0.66),
                    };
                    let (rect, resp) =
                        ui.allocate_exact_size(size, egui::Sense::click());
                    if resp.clicked() {
                        self.open_post(page.post.id);
                    }
                    if ui.is_rect_visible(rect) {
                        let tex = if page.post.is_video() {
                            self.texture(ctx, &page.post.thumb_path(&self.root), 512)
                        } else {
                            self.texture(ctx, &page.post.file_path(&self.root), 1200)
                                .or_else(|| {
                                    self.texture(ctx, &page.post.thumb_path(&self.root), 512)
                                })
                        };
                        match tex {
                            Some(t) => {
                                ui.painter().image(
                                    t.id(),
                                    rect,
                                    egui::Rect::from_min_max(
                                        egui::pos2(0.0, 0.0),
                                        egui::pos2(1.0, 1.0),
                                    ),
                                    egui::Color32::WHITE,
                                );
                            }
                            None => {
                                ui.painter().rect(
                                    rect,
                                    4.0,
                                    egui::Color32::from_rgb(24, 26, 32),
                                    egui::Stroke::new(1.0, egui::Color32::from_rgb(40, 44, 54)),
                                );
                                ui.painter().text(
                                    rect.center(),
                                    egui::Align2::CENTER_CENTER,
                                    format!("#{} — file missing", page.post.id),
                                    egui::FontId::proportional(13.0),
                                    egui::Color32::GRAY,
                                );
                            }
                        }
                    }
                    ui.add_space(6.0);
                }
            });
    }

    /// Fullscreen image viewer on the details page: black backdrop, image
    /// scaled to the window. Click or Esc exits.
    fn fullscreen_ui(&mut self, ctx: &Context) {
        let Some(post) = self.selected.clone() else {
            self.fullscreen = false;
            return;
        };
        if ctx.input(|i| i.key_pressed(egui::Key::Escape)) {
            self.fullscreen = false;
            return;
        }
        let mut frame = egui::Frame::central_panel(&ctx.style());
        frame.fill = egui::Color32::BLACK;
        egui::CentralPanel::default()
            .frame(frame)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.colored_label(
                        egui::Color32::DARK_GRAY,
                        format!("Post #{} — click or Esc to exit", post.id),
                    );
                });
                let is_video = post.is_video();
                let primary = if is_video {
                    post.thumb_path(&self.root)
                } else {
                    post.file_path(&self.root)
                };
                let tex = self
                    .texture(ctx, &primary, 2400)
                    .or_else(|| self.texture(ctx, &post.thumb_path(&self.root), 512));
                match tex {
                    Some(t) => {
                        ui.with_layout(egui::Layout::top_down(egui::Align::Center), |ui| {
                            let avail = ui.available_size();
                            let resp = ui.add(
                                egui::ImageButton::new(
                                    egui::Image::from_texture(&t).max_size(avail),
                                )
                                .frame(false),
                            );
                            if resp.clicked() {
                                self.fullscreen = false;
                            }
                        });
                    }
                    None => {
                        ui.vertical_centered(|ui| {
                            ui.colored_label(egui::Color32::GRAY, "File not found on disk");
                        });
                    }
                }
            });
    }

    fn tags_ui(&mut self, ui: &mut egui::Ui) {
        ui.heading(format!("Tags (top {})", self.top_tags.len()));
        egui::ScrollArea::vertical().show(ui, |ui| {
            egui::Grid::new("tag_grid").striped(true).show(ui, |ui| {
                for (name, count) in self.top_tags.clone() {
                    if ui
                        .button(RichText::new(&name).monospace())
                        .clicked()
                    {
                        self.tag_filters = vec![name.clone()];
                        self.page = 1;
                        self.refresh_posts();
                        self.view = View::Gallery;
                    }
                    ui.colored_label(egui::Color32::GRAY, format!("{}", count));
                    ui.end_row();
                }
            });
        });
    }
}

impl eframe::App for BooruApp {
    fn update(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        if self.fullscreen {
            self.fullscreen_ui(ctx);
            return;
        }
        // Top bar
        egui::TopBottomPanel::top("top").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.colored_label(
                    egui::Color32::from_rgb(255, 122, 26),
                    RichText::new("◆ Local Booru").strong(),
                );
                ui.separator();
                if ui.selectable_label(self.view == View::Gallery, "Gallery").clicked() {
                    self.view = View::Gallery;
                }
                if ui.selectable_label(self.view == View::Pools, "Pools").clicked() {
                    self.refresh_pools();
                    self.view = View::Pools;
                }
                if ui.selectable_label(self.view == View::Tags, "Tags").clicked() {
                    self.refresh_tags();
                    self.view = View::Tags;
                }
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.colored_label(egui::Color32::DARK_GRAY, &self.status);
                    if ui.button("⟳ Refresh").clicked() {
                        match self.view {
                            View::Gallery => self.refresh_posts(),
                            View::Pools => self.refresh_pools(),
                            View::Tags => self.refresh_tags(),
                            View::PoolReader => {
                                if let Some(p) = &self.current_pool {
                                    let id = p.id;
                                    self.open_pool(id);
                                }
                            }
                            View::Post => {
                                if let Some(p) = &self.selected {
                                    let id = p.id;
                                    self.open_post(id);
                                }
                            }
                        }
                    }
                });
            });
        });

        egui::CentralPanel::default().show(ctx, |ui| match self.view {
            View::Gallery => self.gallery_ui(ui, ctx),
            View::Post => self.post_ui(ui, ctx),
            View::Pools => self.pools_ui(ui),
            View::PoolReader => self.pool_reader_ui(ui, ctx),
            View::Tags => self.tags_ui(ui),
        });
    }
}