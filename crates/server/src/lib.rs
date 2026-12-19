//! Nattræk web server (axum): the static web app, the API of docs/api.md, token login with sessions, uploads, job
//! streaming over WebSocket. It runs `nattraek_core::Engine` in-process and is used by `nattraek serve` and by the
//! desktop app's "Share on the network".

#![deny(clippy::unwrap_used, clippy::expect_used)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

mod api;
mod auth;
mod db;
mod files;
mod jobs;
mod security;

pub use auth::{new_token, split_token};
pub use db::Db;

use nattraek_core::Engine;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    /// Uploads, job results and the database live here.
    pub data_dir: PathBuf,
    /// The built web app (`dist/`). None = API only.
    pub web_dir: Option<PathBuf>,
    /// Folders the server may list and analyse files from (`--root`).
    pub roots: Vec<PathBuf>,
    pub upload_ttl: Duration,
    pub job_ttl: Duration,
    pub max_upload: u64,
    /// Cookies get the `Secure` flag (set when the server runs TLS or sits behind an HTTPS proxy).
    pub secure_cookie: bool,
}

impl ServerConfig {
    pub fn new(data_dir: PathBuf) -> ServerConfig {
        ServerConfig {
            bind: SocketAddr::from(([127, 0, 0, 1], 8765)),
            data_dir,
            web_dir: None,
            roots: Vec::new(),
            upload_ttl: Duration::from_secs(24 * 3600),
            job_ttl: Duration::from_secs(7 * 24 * 3600),
            max_upload: 4 << 30,
            secure_cookie: false,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("{0}")]
    Config(String),
    #[error("databasen: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub struct AppState {
    pub engine: Arc<Engine>,
    pub db: Db,
    pub cfg: ServerConfig,
    pub(crate) roots: Vec<PathBuf>,
    pub(crate) rate: auth::RateLimit,
    pub(crate) jobs: Mutex<std::collections::HashMap<String, Arc<jobs::JobLog>>>,
    /// The model download in progress or last finished (one at a time).
    pub(crate) download: Mutex<Option<api::DownloadJob>>,
}

/// Opens the data folder and database. Roots are canonicalised here; a missing root is an error.
pub fn build_state(engine: Arc<Engine>, cfg: ServerConfig) -> Result<Arc<AppState>, ServerError> {
    std::fs::create_dir_all(cfg.data_dir.join("uploads"))?;
    let db = Db::open(&cfg.data_dir.join("nattraek.db"))?;
    db.fail_stale_jobs()?;
    let mut roots = Vec::new();
    for r in &cfg.roots {
        roots.push(
            r.canonicalize()
                .map_err(|e| ServerError::Config(format!("mappen {} kan ikke bruges som rod: {e}", r.display())))?,
        );
    }
    Ok(Arc::new(AppState {
        engine,
        db,
        cfg,
        roots,
        rate: auth::RateLimit::default(),
        jobs: Mutex::new(Default::default()),
        download: Mutex::new(None),
    }))
}

/// The first start has no users: creates the admin and returns its token (shown once, never stored in clear).
pub fn bootstrap_admin(state: &AppState) -> Result<Option<String>, ServerError> {
    if state.db.user_count()? > 0 {
        return Ok(None);
    }
    Ok(Some(create_user(&state.db, "admin", true)?))
}

/// Creates a user and returns its token.
pub fn create_user(db: &Db, name: &str, admin: bool) -> Result<String, ServerError> {
    let name = name.trim();
    if name.is_empty() || name.len() > 64 || name.chars().any(|c| c.is_control()) {
        return Err(ServerError::Config("ugyldigt brugernavn".into()));
    }
    let id = db.add_user(name, "-", admin)?;
    let (token, hash) = new_token(id);
    db.set_token(id, &hash)?;
    Ok(token)
}

/// New token for an existing user (the old one and its sessions stop working).
pub fn reset_token(db: &Db, name: &str) -> Result<String, ServerError> {
    let u = db
        .user_by_name(name)?
        .ok_or_else(|| ServerError::Config(format!("brugeren «{name}» findes ikke")))?;
    let (token, hash) = new_token(u.id);
    db.set_token(u.id, &hash)?;
    Ok(token)
}

/// Refuses to listen beyond loopback without an admin (a token must exist), then serves until `shutdown` resolves.
pub async fn serve(
    state: Arc<AppState>,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<(), ServerError> {
    if !state.cfg.bind.ip().is_loopback() && state.db.admin_count()? == 0 {
        return Err(ServerError::Config(
            "Serveren lytter uden for denne computer, så der skal findes en administrator med token. \
             Opret en med «nattraek user add NAVN --admin»."
                .into(),
        ));
    }
    let listener = tokio::net::TcpListener::bind(state.cfg.bind).await?;
    serve_on(state, listener, shutdown).await
}

/// Like [`serve`] on a listener you bound yourself (tests use port 0).
pub async fn serve_on(
    state: Arc<AppState>,
    listener: tokio::net::TcpListener,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<(), ServerError> {
    tokio::spawn(jobs::janitor(Arc::clone(&state)));
    let app = api::router(Arc::clone(&state)).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).with_graceful_shutdown(shutdown).await?;
    Ok(())
}

pub use api::router;
