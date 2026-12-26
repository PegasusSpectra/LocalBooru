use anyhow::{Context, Result};
use rusqlite::{Connection, params, Row};
use std::sync::{Arc, Mutex};

use crate::models::*;

#[derive(Clone)]
pub struct Db(pub Arc<Mutex<Connection>>);

const POST_SELECT: &str = "SELECT id, hash, filename, width, height, filesize, mime_type, rating, source, created_at, score, tag_status, e621_id, favorite, source_site FROM posts";

fn post_from_row(row: &Row) -> rusqlite::Result<Post> {
    Ok(Post {
        id: row.get(0)?,
        hash: row.get(1)?,
        filename: row.get(2)?,
        width: row.get(3)?,
        height: row.get(4)?,
        filesize: row.get(5)?,
        mime_type: row.get(6)?,
        rating: row.get(7)?,
        source: row.get(8)?,
        created_at: row.get(9)?,
        score: row.get(10)?,
        tag_status: row.get(11)?,
        e621_id: row.get(12)?,
        favorite: row.get::<_, i64>(13)? != 0,
        source_site: row.get(14)?,
        tags: vec![],
    })
}

fn tag_from_row(row: &Row) -> rusqlite::Result<Tag> {
    Ok(Tag {
        id: row.get(0)?,
        name: row.get(1)?,
        category: row.get(2)?,
        count: row.get(3)?,
        type_: row.get(4)?,
        type_alias: None,
    })
}

impl Db {
    pub fn new(path: &str) -> Result<Self> {
        let conn = Connection::open(path)
            .with_context(|| format!("Failed to open database at {}", path))?;
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
        let db = Db(Arc::new(Mutex::new(conn)));
        db.run_migrations()?;
        Ok(db)
    }

    fn run_migrations(&self) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT UNIQUE NOT NULL,
                filename TEXT NOT NULL,
                width INTEGER,
                height INTEGER,
                filesize INTEGER,
                mime_type TEXT,
                rating TEXT DEFAULT 'unknown',
                source TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                score INTEGER DEFAULT 0,
                tag_status TEXT DEFAULT 'pending'
            );

            CREATE TABLE IF NOT EXISTS tags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL COLLATE NOCASE,
                category TEXT,
                count INTEGER DEFAULT 0,
                type INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS post_tags (
                post_id INTEGER NOT NULL,
                tag_id INTEGER NOT NULL,
                confidence REAL,
                PRIMARY KEY (post_id, tag_id),
                FOREIGN KEY (post_id) REFERENCES posts(id),
                FOREIGN KEY (tag_id) REFERENCES tags(id)
            );

            CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(name);
            CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags(tag_id);
            CREATE INDEX IF NOT EXISTS idx_post_tags_post ON post_tags(post_id);
            CREATE INDEX IF NOT EXISTS idx_posts_hash ON posts(hash);
            CREATE INDEX IF NOT EXISTS idx_posts_tag_status ON posts(tag_status);

            CREATE TABLE IF NOT EXISTS pools (
                id INTEGER PRIMARY KEY,          -- e621 pool id
                name TEXT,
                description TEXT,
                imported_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS pool_posts (
                pool_id INTEGER NOT NULL,
                post_id INTEGER NOT NULL,        -- local posts.id
                position INTEGER NOT NULL,       -- reading order within the pool
                PRIMARY KEY (pool_id, post_id),
                FOREIGN KEY (pool_id) REFERENCES pools(id),
                FOREIGN KEY (post_id) REFERENCES posts(id)
            );

            CREATE INDEX IF NOT EXISTS idx_pool_posts_pool ON pool_posts(pool_id, position);
            "#,
        )?;

        // e621 post id on local posts — lets imports skip re-downloading
        // posts we already have (dedup by source, not just content hash).
        let has_e621_id: bool = conn
            .prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name = 'e621_id'")?
            .exists([])?;
        if !has_e621_id {
            conn.execute_batch("ALTER TABLE posts ADD COLUMN e621_id INTEGER")?;
            // Backfill from the e621-<id>.<ext> filename convention
            conn.execute(
                "UPDATE posts SET e621_id = CAST(SUBSTR(filename, 6) AS INTEGER)
                 WHERE filename LIKE 'e621-%' AND e621_id IS NULL",
                [],
            )?;
        }
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_posts_e621_id ON posts(e621_id);",
        )?;

        // Source site for multi-board imports (e621 / danbooru / safebooru /
        // gelbooru / konachan). External ids are only unique per site, so
        // dedup keys on (source_site, e621_id).
        let has_source_site: bool = conn
            .prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name = 'source_site'")?
            .exists([])?;
        if !has_source_site {
            conn.execute_batch("ALTER TABLE posts ADD COLUMN source_site TEXT")?;
            // Everything imported so far came from e621
            conn.execute(
                "UPDATE posts SET source_site = 'e621' WHERE e621_id IS NOT NULL",
                [],
            )?;
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_posts_source ON posts(source_site, e621_id);",
            )?;
        }

        // Local favorites (starred posts) — single-user bookmark flag.
        let has_favorite: bool = conn
            .prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name = 'favorite'")?
            .exists([])?;
        if !has_favorite {
            conn.execute_batch(
                "ALTER TABLE posts ADD COLUMN favorite INTEGER DEFAULT 0;",
            )?;
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_posts_favorite ON posts(favorite);",
            )?;
        }
        Ok(())
    }

    pub fn insert_post(
        &self,
        hash: &str,
        filename: &str,
        width: Option<i64>,
        height: Option<i64>,
        filesize: Option<i64>,
        mime_type: Option<&str>,
        site: Option<&str>,
        e621_id: Option<i64>,
    ) -> Result<i64> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO posts (hash, filename, width, height, filesize, mime_type, source_site, e621_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![hash, filename, width, height, filesize, mime_type, site, e621_id],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Find a post previously imported from this external site id.
    /// `e621_id` doubles as the generic external-id column; `site` names the
    /// source board so ids from different sites never collide.
    pub fn get_post_by_source(&self, site: &str, ext_id: i64) -> Result<Option<Post>> {
        self.query_post(
            &format!("{} WHERE source_site = ? AND e621_id = ?", POST_SELECT),
            &[&site, &ext_id],
        )
    }

    /// Find a post previously imported from this e621 post ID.
    pub fn get_post_by_e621_id(&self, e621_id: i64) -> Result<Option<Post>> {
        self.query_post(
            &format!(
                "{} WHERE e621_id = ? AND (source_site IS NULL OR source_site = 'e621')",
                POST_SELECT
            ),
            &[&e621_id],
        )
    }

    /// Query a single post row (without tags). Caller must not hold the lock.
    fn query_post(&self, sql: &str, params: &[&dyn rusqlite::types::ToSql]) -> Result<Option<Post>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(sql)?;
        let post = stmt
            .query_map(params, post_from_row)?
            .next()
            .transpose()?;
        Ok(post)
    }

    pub fn get_post_by_id(&self, id: i64) -> Result<Option<Post>> {
        let post = self.query_post(
            &format!("{} WHERE id = ?", POST_SELECT),
            &[&id],
        )?;
        match post {
            Some(p) => {
                let tags = self.get_post_tags(p.id)?;
                Ok(Some(Post { tags, ..p }))
            }
            None => Ok(None),
        }
    }

    pub fn get_post_by_hash(&self, hash: &str) -> Result<Option<Post>> {
        let post = self.query_post(
            &format!("{} WHERE hash = ?", POST_SELECT),
            &[&hash],
        )?;
        match post {
            Some(p) => {
                let tags = self.get_post_tags(p.id)?;
                Ok(Some(Post { tags, ..p }))
            }
            None => Ok(None),
        }
    }

    pub fn list_posts(
        &self,
        page: i64,
        limit: i64,
        query: Option<&str>,
        rating: Option<&str>,
        order: Option<&str>,
        fav_only: bool,
        site: Option<&str>,
    ) -> Result<(Vec<Post>, i64)> {
        let offset = (page - 1) * limit;

        // Build WHERE clause and params
        let mut where_clauses: Vec<String> = Vec::new();
        let mut param_values: Vec<String> = Vec::new();
        let mut idx = 0;

        if let Some(q) = query {
            for term in q.split_whitespace() {
                let (op, tag_name) = if term.starts_with('-') {
                    ("-", &term[1..])
                } else if term.starts_with('+') {
                    ("+", &term[1..])
                } else {
                    ("+", term)
                };
                if !tag_name.is_empty() {
                    if op == "+" {
                        where_clauses.push(format!(
                            "p.id IN (SELECT pt.post_id FROM post_tags pt JOIN tags t ON pt.tag_id = t.id WHERE t.name LIKE ?{})",
                            idx + 1
                        ));
                    } else {
                        where_clauses.push(format!(
                            "p.id NOT IN (SELECT pt.post_id FROM post_tags pt JOIN tags t ON pt.tag_id = t.id WHERE t.name LIKE ?{})",
                            idx + 1
                        ));
                    }
                    param_values.push(format!("%{}%", tag_name));
                    idx += 1;
                }
            }
        }

        if let Some(r) = rating {
            idx += 1;
            where_clauses.push(format!("p.rating = ?{}", idx));
            param_values.push(r.to_string());
        }

        if fav_only {
            where_clauses.push("p.favorite = 1".to_string());
        }

        // Source-site filter: "local" = manual uploads (no source_site),
        // anything else matches the board id exactly ("e621", "danbooru", ...)
        if let Some(s) = site {
            if s == "local" {
                where_clauses.push("p.source_site IS NULL".to_string());
            } else {
                idx += 1;
                where_clauses.push(format!("p.source_site = ?{}", idx));
                param_values.push(s.to_string());
            }
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        let order_sql = match order {
            Some("score") => "ORDER BY p.score DESC, p.id DESC",
            Some("created_at") => "ORDER BY p.created_at DESC, p.id DESC",
            _ => "ORDER BY p.id DESC",
        };

        // Count + fetch in one lock scope, then load tags outside
        let (posts, total) = {
            let conn = self.0.lock().unwrap();
            let count_sql = format!("SELECT COUNT(*) FROM posts p {}", where_sql);
            let mut cstmt = conn.prepare(&count_sql)?;
            let total: i64 = cstmt.query_row(
                rusqlite::params_from_iter(param_values.iter()),
                |row| row.get(0),
            )?;

            let list_sql = format!(
                "SELECT p.id, p.hash, p.filename, p.width, p.height, p.filesize, p.mime_type, p.rating, p.source, p.created_at, p.score, p.tag_status, p.e621_id, p.favorite, p.source_site FROM posts p {} {} LIMIT ? OFFSET ?",
                where_sql, order_sql
            );
            let mut stmt = conn.prepare(&list_sql)?;
            let mut all_params: Vec<String> = param_values.clone();
            all_params.push(limit.to_string());
            all_params.push(offset.to_string());

            let posts = stmt
                .query_map(
                    rusqlite::params_from_iter(all_params.iter()),
                    |row| {
                        Ok(Post {
                            id: row.get(0)?,
                            hash: row.get(1)?,
                            filename: row.get(2)?,
                            width: row.get(3)?,
                            height: row.get(4)?,
                            filesize: row.get(5)?,
                            mime_type: row.get(6)?,
                            rating: row.get(7)?,
                            source: row.get(8)?,
                            created_at: row.get(9)?,
                            score: row.get(10)?,
                            tag_status: row.get(11)?,
                            e621_id: row.get(12)?,
                            favorite: row.get::<_, i64>(13)? != 0,
                            source_site: row.get(14)?,
                            tags: vec![],
                        })
                    },
                )?
                .filter_map(|r| r.ok())
                .collect::<Vec<Post>>();

            (posts, total)
        }; // lock released here

        // Load tags for each post (outside the lock)
        let mut result = Vec::new();
        for post in posts {
            let tags = self.get_post_tags(post.id)?;
            result.push(Post { tags, ..post });
        }

        Ok((result, total))
    }

    pub fn delete_post(&self, id: i64) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM post_tags WHERE post_id = ?", params![id])?;
        conn.execute("DELETE FROM posts WHERE id = ?", params![id])?;
        // Clean up orphaned tags
        conn.execute(
            "DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM post_tags)",
            [],
        )?;
        Ok(())
    }

    pub fn update_post(&self, id: i64, rating: Option<&str>, source: Option<&str>) -> Result<()> {
        let conn = self.0.lock().unwrap();
        if let Some(r) = rating {
            conn.execute("UPDATE posts SET rating = ? WHERE id = ?", params![r, id])?;
        }
        if let Some(s) = source {
            conn.execute("UPDATE posts SET source = ? WHERE id = ?", params![s, id])?;
        }
        Ok(())
    }

    pub fn get_random_post(&self) -> Result<Option<Post>> {
        let post = self.query_post(
            &format!("{} ORDER BY RANDOM() LIMIT 1", POST_SELECT),
            &[],
        )?;
        match post {
            Some(p) => {
                let tags = self.get_post_tags(p.id)?;
                Ok(Some(Post { tags, ..p }))
            }
            None => Ok(None),
        }
    }

    pub fn get_post_tags(&self, post_id: i64) -> Result<Vec<Tag>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.name, t.category, t.count, t.type FROM tags t JOIN post_tags pt ON t.id = pt.tag_id WHERE pt.post_id = ? ORDER BY pt.confidence DESC",
        )?;
        let tags = stmt
            .query_map(params![post_id], tag_from_row)?
            .filter_map(|r| r.ok())
            .collect();
        Ok(tags)
    }

    pub fn set_post_tags(&self, post_id: i64, tags: &[(String, Option<String>, f64)]) -> Result<()> {
        let conn = self.0.lock().unwrap();
        // Remove existing tags
        conn.execute("DELETE FROM post_tags WHERE post_id = ?", params![post_id])?;
        for (name, category, confidence) in tags {
            // Upsert tag
            conn.execute(
                "INSERT OR IGNORE INTO tags (name, category) VALUES (?, ?)",
                params![name, category],
            )?;
            let tag_id: i64 = conn.query_row(
                "SELECT id FROM tags WHERE name = ?",
                params![name],
                |row| row.get(0),
            )?;
            conn.execute(
                "INSERT OR REPLACE INTO post_tags (post_id, tag_id, confidence) VALUES (?, ?, ?)",
                params![post_id, tag_id, confidence],
            )?;
            // Increment tag count
            conn.execute("UPDATE tags SET count = count + 1 WHERE id = ?", params![tag_id])?;
        }
        Ok(())
    }

    /// Toggle the local favorite (star) flag on a post.
    pub fn set_favorite(&self, post_id: i64, favorite: bool) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE posts SET favorite = ? WHERE id = ?",
            params![favorite as i64, post_id],
        )?;
        Ok(())
    }

    /// Attach tags to a post without touching existing ones. Existing tag
    /// rows keep their category/confidence; counts only move for links that
    /// are actually created (unlike set_post_tags, which replaces everything).
    pub fn add_post_tags(&self, post_id: i64, names: &[String]) -> Result<usize> {
        let conn = self.0.lock().unwrap();
        let mut added = 0;
        for name in names {
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            conn.execute(
                "INSERT OR IGNORE INTO tags (name) VALUES (?)",
                params![name],
            )?;
            let tag_id: i64 = conn.query_row(
                "SELECT id FROM tags WHERE name = ?",
                params![name],
                |row| row.get(0),
            )?;
            // Only count/link if this post doesn't already carry the tag
            let linked: bool = conn.query_row(
                "SELECT 1 FROM post_tags WHERE post_id = ? AND tag_id = ?",
                params![post_id, tag_id],
                |row| row.get::<_, i64>(0),
            ).map(|_| true).unwrap_or(false);
            if !linked {
                conn.execute(
                    "INSERT INTO post_tags (post_id, tag_id, confidence) VALUES (?, ?, 1.0)",
                    params![post_id, tag_id],
                )?;
                conn.execute("UPDATE tags SET count = count + 1 WHERE id = ?", params![tag_id])?;
                added += 1;
            }
        }
        Ok(added)
    }

    /// Detach a tag from a post (by name). Decrements the tag count and
    /// removes the tag row once nothing references it anymore.
    pub fn remove_post_tag(&self, post_id: i64, name: &str) -> Result<bool> {
        let conn = self.0.lock().unwrap();
        let removed: bool = conn.query_row(
            "SELECT 1 FROM post_tags pt JOIN tags t ON pt.tag_id = t.id
             WHERE pt.post_id = ? AND t.name = ?",
            params![post_id, name],
            |row| row.get::<_, i64>(0),
        )
        .map(|_| true)
        .unwrap_or(false);
        if !removed {
            return Ok(false);
        }
        conn.execute(
            "DELETE FROM post_tags WHERE post_id = ? AND tag_id =
             (SELECT id FROM tags WHERE name = ?)",
            params![post_id, name],
        )?;
        conn.execute(
            "UPDATE tags SET count = MAX(count - 1, 0) WHERE id =
             (SELECT id FROM tags WHERE name = ?)",
            params![name],
        )?;
        // Clean up the tag row if no post carries it anymore
        conn.execute(
            "DELETE FROM tags WHERE name = ? AND id NOT IN (SELECT tag_id FROM post_tags)",
            params![name],
        )?;
        Ok(true)
    }

    /// Posts that share dimensions + filesize with this one but a different
    /// file hash — i.e. likely re-encodes/duplicates of the same artwork.
    pub fn find_similar_files(&self, post_id: i64) -> Result<Vec<Post>> {
        let base = self.query_post(
            &format!("{} WHERE id = ?", POST_SELECT),
            &[&post_id],
        )?;
        let base = match base {
            Some(b) => b,
            None => return Ok(vec![]),
        };
        if base.width.is_none() || base.filesize.is_none() {
            return Ok(vec![]);
        }
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "{} WHERE id != ? AND width = ? AND height = ? AND filesize = ?",
            POST_SELECT
        ))?;
        let posts = stmt
            .query_map(
                params![post_id, base.width, base.height, base.filesize],
                post_from_row,
            )?
            .filter_map(|r| r.ok())
            .collect();
        Ok(posts)
    }

    pub fn set_tag_status(&self, post_id: i64, status: &str) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE posts SET tag_status = ? WHERE id = ?",
            params![status, post_id],
        )?;
        Ok(())
    }

    // ---- Pools ----

    pub fn upsert_pool(&self, pool_id: i64, name: Option<&str>, description: Option<&str>) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO pools (id, name, description) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description",
            params![pool_id, name, description],
        )?;
        Ok(())
    }

    pub fn add_pool_post(&self, pool_id: i64, post_id: i64, position: i64) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO pool_posts (pool_id, post_id, position) VALUES (?, ?, ?)",
            params![pool_id, post_id, position],
        )?;
        Ok(())
    }

    pub fn clear_pool_posts(&self, pool_id: i64) -> Result<()> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM pool_posts WHERE pool_id = ?", params![pool_id])?;
        Ok(())
    }

    /// List all pools with their post counts.
    pub fn list_pools(&self) -> Result<Vec<PoolSummary>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.description, p.imported_at, COUNT(pp.post_id)
             FROM pools p LEFT JOIN pool_posts pp ON pp.pool_id = p.id
             GROUP BY p.id ORDER BY p.imported_at DESC",
        )?;
        let pools = stmt
            .query_map([], |row| {
                Ok(PoolSummary {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    imported_at: row.get(3)?,
                    post_count: row.get(4)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(pools)
    }

    /// Pools this post belongs to, with each pool's position of the post.
    pub fn get_pools_for_post(&self, post_id: i64) -> Result<Vec<PoolSummary>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.description, p.imported_at,
                    (SELECT COUNT(*) FROM pool_posts pp2 WHERE pp2.pool_id = p.id)
             FROM pool_posts pp
             JOIN pools p ON p.id = pp.pool_id
             WHERE pp.post_id = ?
             ORDER BY pp.position ASC",
        )?;
        let pools = stmt
            .query_map(params![post_id], |row| {
                Ok(PoolSummary {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    imported_at: row.get(3)?,
                    post_count: row.get(4)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(pools)
    }

    /// Posts of a pool in reading order (position).
    pub fn get_pool_posts(&self, pool_id: i64) -> Result<Vec<Post>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "{} JOIN pool_posts pp ON pp.post_id = posts.id WHERE pp.pool_id = ? ORDER BY pp.position ASC",
            POST_SELECT
        ))?;
        let posts = stmt
            .query_map(params![pool_id], post_from_row)?
            .filter_map(|r| r.ok())
            .collect();
        Ok(posts)
    }

    /// Pool metadata by e621 id.
    pub fn get_pool(&self, pool_id: i64) -> Result<Option<PoolSummary>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.description, p.imported_at, COUNT(pp.post_id)
             FROM pools p LEFT JOIN pool_posts pp ON pp.pool_id = p.id
             WHERE p.id = ? GROUP BY p.id",
        )?;
        let pool = stmt
            .query_row(params![pool_id], |row| {
                Ok(PoolSummary {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    imported_at: row.get(3)?,
                    post_count: row.get(4)?,
                })
            })
            .ok();
        Ok(pool)
    }

    #[allow(dead_code)]
    pub fn get_pending_posts(&self, limit: i64) -> Result<Vec<i64>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id FROM posts WHERE tag_status = 'pending' ORDER BY id ASC LIMIT ?",
        )?;
        let ids = stmt
            .query_map(params![limit], |row| row.get(0))?
            .filter_map(|r| r.ok())
            .collect();
        Ok(ids)
    }

    pub fn list_tags(
        &self,
        page: i64,
        limit: i64,
        query: Option<&str>,
        order: Option<&str>,
    ) -> Result<(Vec<Tag>, i64)> {
        let conn = self.0.lock().unwrap();
        let offset = (page - 1) * limit;

        let mut where_sql = String::new();
        let mut param_values: Vec<String> = Vec::new();

        if let Some(q) = query {
            where_sql = "WHERE name LIKE ?".to_string();
            param_values.push(format!("%{}%", q));
        }

        let count_sql = format!("SELECT COUNT(*) FROM tags {}", where_sql);
        let total: i64 = if param_values.is_empty() {
            conn.query_row(&count_sql, [], |row| row.get(0))?
        } else {
            conn.query_row(
                &count_sql,
                rusqlite::params_from_iter(param_values.iter()),
                |row| row.get(0),
            )?
        };

        let order_sql = match order {
            Some("name") => "ORDER BY name ASC",
            _ => "ORDER BY count DESC, name ASC",
        };

        let list_sql = format!(
            "SELECT id, name, category, count, type FROM tags {} {} LIMIT ? OFFSET ?",
            where_sql, order_sql
        );

        let mut stmt = conn.prepare(&list_sql)?;
        let tags = if param_values.is_empty() {
            stmt.query_map(params![limit, offset], tag_from_row)?
                .filter_map(|r| r.ok())
                .collect()
        } else {
            let mut all: Vec<String> = param_values.clone();
            all.push(limit.to_string());
            all.push(offset.to_string());
            stmt.query_map(rusqlite::params_from_iter(all.iter()), tag_from_row)?
                .filter_map(|r| r.ok())
                .collect()
        };

        Ok((tags, total))
    }

    pub fn tag_autocomplete(&self, prefix: &str, limit: i64) -> Result<Vec<TagAutocompleteResult>> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT name, count FROM tags WHERE name LIKE ? ORDER BY count DESC LIMIT ?",
        )?;
        let results = stmt
            .query_map(params![format!("{}%", prefix), limit], |row| {
                Ok(TagAutocompleteResult {
                    name: row.get(0)?,
                    count: row.get(1)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        Ok(results)
    }

    pub fn get_tag_by_name(&self, name: &str) -> Result<Option<Tag>> {
        let conn = self.0.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT id, name, category, count, type FROM tags WHERE name = ?")?;
        let tag = stmt
            .query_map(params![name], tag_from_row)?
            .next()
            .transpose()?;
        Ok(tag)
    }

    pub fn get_tag_by_id(&self, id: i64) -> Result<Option<Tag>> {
        let conn = self.0.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT id, name, category, count, type FROM tags WHERE id = ?")?;
        let tag = stmt
            .query_map(params![id], tag_from_row)?
            .next()
            .transpose()?;
        Ok(tag)
    }

    pub fn get_posts_by_tag(
        &self,
        tag_id: i64,
        page: i64,
        limit: i64,
    ) -> Result<(Vec<Post>, i64)> {
        let offset = (page - 1) * limit;

        let (posts, total) = {
            let conn = self.0.lock().unwrap();
            let total: i64 = conn.query_row(
                "SELECT COUNT(*) FROM post_tags WHERE tag_id = ?",
                params![tag_id],
                |row| row.get(0),
            )?;

            let mut stmt = conn.prepare(
                "SELECT p.id, p.hash, p.filename, p.width, p.height, p.filesize, p.mime_type, p.rating, p.source, p.created_at, p.score, p.tag_status, p.e621_id, p.favorite, p.source_site FROM posts p JOIN post_tags pt ON p.id = pt.post_id WHERE pt.tag_id = ? ORDER BY p.id DESC LIMIT ? OFFSET ?",
            )?;
            let posts = stmt
                .query_map(params![tag_id, limit, offset], post_from_row)?
                .filter_map(|r| r.ok())
                .collect::<Vec<Post>>();

            (posts, total)
        }; // lock released

        let mut result = Vec::new();
        for post in posts {
            let tags = self.get_post_tags(post.id)?;
            result.push(Post { tags, ..post });
        }

        Ok((result, total))
    }
}