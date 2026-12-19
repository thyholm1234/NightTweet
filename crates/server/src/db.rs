//! SQLite store: users, sessions, uploads, finished jobs and each user's synced data (`<data>/nattraek.db`).
//! Short synchronous queries behind a mutex; nothing here blocks for long.

use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;

pub struct Db(Mutex<Connection>);

#[derive(Clone, Debug)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub admin: bool,
    pub token_hash: String,
}

#[derive(Clone, Debug)]
pub struct Upload {
    pub id: String,
    pub user_id: i64,
    pub name: String,
    pub path: String,
    pub size: i64,
}

#[derive(Clone, Debug)]
pub struct JobRow {
    pub id: String,
    pub user_id: i64,
    pub model: String,
    pub source_name: String,
    pub source_path: String,
    pub status: String,
    pub created: i64,
    pub result_json: Option<String>,
}

/// One synced document of a user.
#[derive(Clone, Debug)]
pub struct Doc {
    pub kind: String,
    pub id: String,
    pub body: Option<String>,
    pub updated: i64,
    pub seq: i64,
}

pub type DbResult<T> = Result<T, rusqlite::Error>;

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl Db {
    pub fn open(path: &Path) -> DbResult<Db> {
        let c = Connection::open(path)?;
        c.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS users (
               id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, token_hash TEXT NOT NULL,
               admin INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS sessions (
               id_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               csrf TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS uploads (
               id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               name TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS jobs (
               id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               model TEXT NOT NULL, source_name TEXT NOT NULL, source_path TEXT NOT NULL,
               status TEXT NOT NULL, created INTEGER NOT NULL, result_json TEXT);
             -- the person's own data synced from the browser (projects, nights, entries, analysed recordings);
             -- `seq` orders changes for pulls, `updated` (the browser's clock) decides which write wins,
             -- a NULL body is a deletion
             CREATE TABLE IF NOT EXISTS docs (
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT, updated INTEGER NOT NULL, seq INTEGER NOT NULL,
               PRIMARY KEY (user_id, kind, id));
             CREATE INDEX IF NOT EXISTS docs_seq ON docs (user_id, seq);",
        )?;
        Ok(Db(Mutex::new(c)))
    }

    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- synced data
    /// Changes after `since` (at most `limit`), oldest first.
    pub fn docs_since(&self, user: i64, since: i64, limit: i64) -> DbResult<Vec<Doc>> {
        let c = self.c();
        let mut q = c.prepare(
            "SELECT kind, id, body, updated, seq FROM docs WHERE user_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
        )?;
        let rows = q.query_map(params![user, since, limit], |r| {
            Ok(Doc {
                kind: r.get(0)?,
                id: r.get(1)?,
                body: r.get(2)?,
                updated: r.get(3)?,
                seq: r.get(4)?,
            })
        })?;
        rows.collect()
    }
    /// Bytes stored for `user` (bodies only).
    pub fn docs_bytes(&self, user: i64) -> DbResult<i64> {
        self.c().query_row(
            "SELECT COALESCE(SUM(LENGTH(body)), 0) FROM docs WHERE user_id = ?1",
            [user],
            |r| r.get(0),
        )
    }
    /// Stores the documents that are newer than what is there (last writer wins); returns the latest seq.
    pub fn docs_put(&self, user: i64, docs: &[Doc]) -> DbResult<i64> {
        let mut c = self.c();
        let t = c.transaction()?;
        let mut seq: i64 = t.query_row("SELECT COALESCE(MAX(seq), 0) FROM docs", [], |r| r.get(0))?;
        for d in docs {
            let cur: Option<i64> = t
                .query_row(
                    "SELECT updated FROM docs WHERE user_id = ?1 AND kind = ?2 AND id = ?3",
                    params![user, d.kind, d.id],
                    |r| r.get(0),
                )
                .optional()?;
            if cur.is_some_and(|u| u >= d.updated) {
                continue;
            }
            seq += 1;
            t.execute(
                "INSERT INTO docs (user_id, kind, id, body, updated, seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (user_id, kind, id) DO UPDATE SET body = ?4, updated = ?5, seq = ?6",
                params![user, d.kind, d.id, d.body, d.updated, seq],
            )?;
        }
        t.commit()?;
        drop(c);
        self.docs_seq(user)
    }
    pub fn docs_seq(&self, user: i64) -> DbResult<i64> {
        self.c().query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM docs WHERE user_id = ?1",
            [user],
            |r| r.get(0),
        )
    }

    // ---- users
    pub fn user_count(&self) -> DbResult<i64> {
        self.c().query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
    }
    pub fn admin_count(&self) -> DbResult<i64> {
        self.c()
            .query_row("SELECT COUNT(*) FROM users WHERE admin = 1", [], |r| r.get(0))
    }
    pub fn add_user(&self, name: &str, token_hash: &str, admin: bool) -> DbResult<i64> {
        let c = self.c();
        c.execute(
            "INSERT INTO users (name, token_hash, admin, created) VALUES (?1, ?2, ?3, ?4)",
            params![name, token_hash, admin as i64, now()],
        )?;
        Ok(c.last_insert_rowid())
    }
    pub fn set_token(&self, id: i64, token_hash: &str) -> DbResult<bool> {
        let n = self.c().execute(
            "UPDATE users SET token_hash = ?1 WHERE id = ?2",
            params![token_hash, id],
        )?;
        // a new token ends the old sessions
        self.c()
            .execute("DELETE FROM sessions WHERE user_id = ?1", params![id])?;
        Ok(n > 0)
    }
    pub fn delete_user(&self, id: i64) -> DbResult<bool> {
        Ok(self.c().execute("DELETE FROM users WHERE id = ?1", params![id])? > 0)
    }
    fn user_row(r: &rusqlite::Row<'_>) -> DbResult<User> {
        Ok(User {
            id: r.get(0)?,
            name: r.get(1)?,
            admin: r.get::<_, i64>(2)? != 0,
            token_hash: r.get(3)?,
        })
    }
    pub fn user_by_id(&self, id: i64) -> DbResult<Option<User>> {
        self.c()
            .query_row(
                "SELECT id, name, admin, token_hash FROM users WHERE id = ?1",
                [id],
                Self::user_row,
            )
            .optional()
    }
    pub fn user_by_name(&self, name: &str) -> DbResult<Option<User>> {
        self.c()
            .query_row(
                "SELECT id, name, admin, token_hash FROM users WHERE name = ?1",
                [name],
                Self::user_row,
            )
            .optional()
    }
    pub fn users(&self) -> DbResult<Vec<User>> {
        let c = self.c();
        let mut s = c.prepare("SELECT id, name, admin, token_hash FROM users ORDER BY id")?;
        let rows = s.query_map([], Self::user_row)?;
        rows.collect()
    }

    // ---- sessions (only a hash of the cookie value is stored)
    pub fn add_session(&self, id_hash: &str, user_id: i64, csrf: &str, ttl_secs: i64) -> DbResult<()> {
        let t = now();
        self.c().execute(
            "INSERT INTO sessions (id_hash, user_id, csrf, created, expires) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id_hash, user_id, csrf, t, t + ttl_secs],
        )?;
        Ok(())
    }
    pub fn session(&self, id_hash: &str) -> DbResult<Option<(User, String)>> {
        self.c()
            .query_row(
                "SELECT u.id, u.name, u.admin, u.token_hash, s.csrf FROM sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.id_hash = ?1 AND s.expires > ?2",
                params![id_hash, now()],
                |r| Ok((Self::user_row(r)?, r.get::<_, String>(4)?)),
            )
            .optional()
    }
    pub fn delete_session(&self, id_hash: &str) -> DbResult<()> {
        self.c().execute("DELETE FROM sessions WHERE id_hash = ?1", [id_hash])?;
        Ok(())
    }

    // ---- uploads
    pub fn add_upload(&self, u: &Upload) -> DbResult<()> {
        self.c().execute(
            "INSERT INTO uploads (id, user_id, name, path, size, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![u.id, u.user_id, u.name, u.path, u.size, now()],
        )?;
        Ok(())
    }
    pub fn upload(&self, id: &str) -> DbResult<Option<Upload>> {
        self.c()
            .query_row(
                "SELECT id, user_id, name, path, size FROM uploads WHERE id = ?1",
                [id],
                |r| {
                    Ok(Upload {
                        id: r.get(0)?,
                        user_id: r.get(1)?,
                        name: r.get(2)?,
                        path: r.get(3)?,
                        size: r.get(4)?,
                    })
                },
            )
            .optional()
    }
    /// Removes upload rows older than `before` and returns their files.
    pub fn expire_uploads(&self, before: i64) -> DbResult<Vec<String>> {
        let c = self.c();
        let mut s = c.prepare("SELECT path FROM uploads WHERE created < ?1")?;
        let paths: Vec<String> = s.query_map([before], |r| r.get(0))?.collect::<DbResult<_>>()?;
        c.execute("DELETE FROM uploads WHERE created < ?1", [before])?;
        Ok(paths)
    }

    // ---- jobs
    pub fn add_job(&self, j: &JobRow) -> DbResult<()> {
        self.c().execute(
            "INSERT INTO jobs (id, user_id, model, source_name, source_path, status, created)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                j.id,
                j.user_id,
                j.model,
                j.source_name,
                j.source_path,
                j.status,
                j.created
            ],
        )?;
        Ok(())
    }
    pub fn finish_job(&self, id: &str, status: &str, result_json: &str) -> DbResult<()> {
        self.c().execute(
            "UPDATE jobs SET status = ?1, result_json = ?2 WHERE id = ?3",
            params![status, result_json, id],
        )?;
        Ok(())
    }
    fn job_row(r: &rusqlite::Row<'_>) -> DbResult<JobRow> {
        Ok(JobRow {
            id: r.get(0)?,
            user_id: r.get(1)?,
            model: r.get(2)?,
            source_name: r.get(3)?,
            source_path: r.get(4)?,
            status: r.get(5)?,
            created: r.get(6)?,
            result_json: r.get(7)?,
        })
    }
    pub fn job(&self, id: &str) -> DbResult<Option<JobRow>> {
        self.c()
            .query_row(
                "SELECT id, user_id, model, source_name, source_path, status, created, result_json FROM jobs WHERE id = ?1",
                [id],
                Self::job_row,
            )
            .optional()
    }
    pub fn jobs_of(&self, user_id: Option<i64>) -> DbResult<Vec<JobRow>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT id, user_id, model, source_name, source_path, status, created, NULL FROM jobs
             WHERE (?1 IS NULL OR user_id = ?1) ORDER BY created DESC LIMIT 200",
        )?;
        let rows = s.query_map([user_id], Self::job_row)?;
        rows.collect()
    }
    pub fn expire(&self, jobs_before: i64) -> DbResult<()> {
        let c = self.c();
        c.execute("DELETE FROM jobs WHERE created < ?1", [jobs_before])?;
        c.execute("DELETE FROM sessions WHERE expires < ?1", [now()])?;
        // jobs that were running when the server stopped will never finish
        c.execute(
            "UPDATE jobs SET status = 'failed' WHERE status = 'running' AND created < ?1",
            [now() - 86400],
        )?;
        Ok(())
    }
    /// Marks every job that was still running at start-up as failed (the process that ran it is gone).
    pub fn fail_stale_jobs(&self) -> DbResult<()> {
        self.c()
            .execute("UPDATE jobs SET status = 'failed' WHERE status = 'running'", [])?;
        Ok(())
    }
}
