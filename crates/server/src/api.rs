//! Routes and handlers.

use crate::auth::{self, COOKIE, SESSION_DAYS};
use crate::db::{now, Doc, JobRow, Upload, User};
use crate::files::{self, FileError};
use crate::jobs::{Cursor, JobLog};
use crate::{security, AppState};
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{middleware, Json, Router};
use futures_util::StreamExt;
use nattraek_core::{AnalyseRequest, Detection, JobEvent, JobResult, JobStats, JobStatus, Settings, Source};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tower_http::compression::CompressionLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::ServeDir;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;

type S = Arc<AppState>;
type R<T> = Result<T, ApiError>;

const MAX_RUNNING_PER_USER: usize = 8;
const JSON_LIMIT: usize = 1 << 20;

// ---------------------------------------------------------------- errors
pub struct ApiError(StatusCode, &'static str, String);

impl ApiError {
    fn new(s: StatusCode, code: &'static str, msg: impl Into<String>) -> Self {
        ApiError(s, code, msg.into())
    }
    fn bad(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", msg)
    }
    fn forbidden() -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", "Du har ikke adgang til det")
    }
    fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", "Findes ikke")
    }
    fn internal(e: impl std::fmt::Display) -> Self {
        tracing::error!("internal error: {e}");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "Der skete en intern fejl",
        )
    }
}

impl From<nattraek_core::Error> for ApiError {
    fn from(e: nattraek_core::Error) -> Self {
        let s = match e.code() {
            "unsupported_format" => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "model_missing" => StatusCode::NOT_FOUND,
            "engine_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        ApiError(s, e.code(), e.to_string())
    }
}

impl From<FileError> for ApiError {
    fn from(e: FileError) -> Self {
        match e {
            FileError::Forbidden => Self::forbidden(),
            FileError::NotFound => Self::not_found(),
        }
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        Self::internal(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code": self.1, "message": self.2}))).into_response()
    }
}

// ---------------------------------------------------------------- authentication
pub struct Auth {
    pub user: User,
    cookie: Option<String>,
}

impl Auth {
    fn admin(&self) -> R<()> {
        if self.user.admin {
            Ok(())
        } else {
            Err(ApiError::forbidden())
        }
    }
    fn can_see(&self, owner: i64) -> bool {
        self.user.admin || self.user.id == owner
    }
}

fn unauthorized() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "Log ind for at fortsætte")
}

impl FromRequestParts<S> for Auth {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> R<Auth> {
        let h = &parts.headers;
        let unsafe_method = !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS);
        // scripts: Authorization: Bearer <token> (no cookie, so no CSRF)
        if let Some(tok) = h
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
        {
            let user = verify_token(state, tok).await?;
            return Ok(Auth { user, cookie: None });
        }
        let value = auth::cookie_from(h.get(header::COOKIE).and_then(|v| v.to_str().ok())).ok_or_else(unauthorized)?;
        let (user, csrf) = state
            .db
            .session(&auth::session_hash(&value))?
            .ok_or_else(unauthorized)?;
        if unsafe_method {
            let sent = h.get("x-nattraek-csrf").and_then(|v| v.to_str().ok()).unwrap_or("");
            if !security::same_origin(h) || sent.is_empty() || !constant_eq(sent, &csrf) {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "CSRF-kontrollen fejlede",
                ));
            }
        }
        Ok(Auth {
            user,
            cookie: Some(value),
        })
    }
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

async fn verify_token(state: &S, token: &str) -> R<User> {
    let (id, secret) = auth::split_token(token).ok_or_else(unauthorized)?;
    let user = state.db.user_by_id(id)?.ok_or_else(unauthorized)?;
    let (secret, hash) = (secret.to_string(), user.token_hash.clone());
    let ok = tokio::task::spawn_blocking(move || auth::verify_secret(&secret, &hash))
        .await
        .map_err(ApiError::internal)?;
    if ok {
        Ok(user)
    } else {
        Err(unauthorized())
    }
}

#[derive(Deserialize)]
struct Login {
    token: String,
}

async fn login(
    State(st): State<S>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Login>,
) -> R<Response> {
    if !security::same_origin(&headers) {
        return Err(ApiError::forbidden());
    }
    if !st.rate.attempt(addr.ip()) {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "For mange forsøg – vent et minut og prøv igen",
        ));
    }
    let user = verify_token(&st, body.token.trim())
        .await
        .map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "Tokenet er ikke gyldigt"))?;
    let value = auth::new_session_value();
    let csrf = auth::base32(&auth::random_bytes::<20>());
    st.db
        .add_session(&auth::session_hash(&value), user.id, &csrf, SESSION_DAYS * 86400)?;
    let secure = if st.cfg.secure_cookie { "; Secure" } else { "" };
    let cookie = format!(
        "{COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{secure}",
        SESSION_DAYS * 86400
    );
    let mut res = Json(session_json(&st, &user, &csrf)).into_response();
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        res.headers_mut().insert(header::SET_COOKIE, v);
    }
    Ok(res)
}

/// `engine`: whether this server analyses (ONNX Runtime and models present); without it the page analyses in the
/// browser and the server only keeps the person's data.
fn session_json(st: &AppState, u: &User, csrf: &str) -> serde_json::Value {
    json!({"server": true, "user": {"id": u.id, "name": u.name, "admin": u.admin}, "csrf": csrf,
           "engine": st.engine.available(), "version": env!("CARGO_PKG_VERSION")})
}

async fn logout(State(st): State<S>, a: Auth) -> R<Response> {
    if let Some(c) = &a.cookie {
        st.db.delete_session(&auth::session_hash(c))?;
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("nattraek_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"),
    );
    Ok(res)
}

/// Tells the page whether it talks to a server (`"server": true`) and whether it is logged in.
async fn session(State(st): State<S>, headers: HeaderMap) -> Response {
    let value = auth::cookie_from(headers.get(header::COOKIE).and_then(|v| v.to_str().ok()));
    if let Some((u, csrf)) = value.and_then(|v| st.db.session(&auth::session_hash(&v)).ok().flatten()) {
        return Json(session_json(&st, &u, &csrf)).into_response();
    }
    (
        StatusCode::UNAUTHORIZED,
        Json(
            json!({"code": "unauthorized", "message": "Log ind for at fortsætte", "server": true,
                    "version": env!("CARGO_PKG_VERSION")}),
        ),
    )
        .into_response()
}

async fn healthz() -> String {
    format!("ok {}", env!("CARGO_PKG_VERSION"))
}

// ---------------------------------------------------------------- engine, models, settings
async fn engine_status(State(st): State<S>, _a: Auth) -> R<Json<nattraek_core::EngineStatus>> {
    let e = Arc::clone(&st.engine);
    Ok(Json(
        tokio::task::spawn_blocking(move || e.status())
            .await
            .map_err(ApiError::internal)?,
    ))
}

async fn models(State(st): State<S>, _a: Auth) -> Json<Vec<nattraek_core::ModelInfo>> {
    Json(st.engine.models())
}

async fn model_labels(State(st): State<S>, _a: Auth, Path(id): Path<String>) -> R<String> {
    let l = st.engine.labels(&id)?;
    Ok(l.iter().map(|l| l.line()).collect::<Vec<_>>().join("\n"))
}

async fn settings_get(State(st): State<S>, a: Auth) -> R<Json<Settings>> {
    a.admin()?;
    Ok(Json(st.engine.settings()))
}

async fn settings_put(State(st): State<S>, a: Auth, Json(s): Json<Settings>) -> R<Json<Settings>> {
    a.admin()?;
    let s = Settings {
        gpu_batch: s.gpu_batch.clamp(32, 512),
        cpu_batch: s.cpu_batch.clamp(1, 128),
        cpu_sessions: s.cpu_sessions.min(64),
        ..s
    };
    let json = serde_json::to_string_pretty(&s).map_err(ApiError::internal)?;
    std::fs::write(st.cfg.data_dir.join("settings.json"), json).map_err(ApiError::internal)?;
    st.engine.set_settings(s.clone());
    Ok(Json(s))
}

// ---------------------------------------------------------------- downloadable models (core downloads.rs)
#[derive(Clone, Serialize)]
pub struct DownloadJob {
    id: String,
    running: bool,
    progress: Option<nattraek_core::downloads::DownloadProgress>,
    error: Option<String>,
    #[serde(skip)]
    token: nattraek_core::CancellationToken,
}

async fn downloads_list(State(st): State<S>, _a: Auth) -> R<Json<serde_json::Value>> {
    let job = st.download.lock().map_err(ApiError::internal)?.clone();
    Ok(Json(json!({"models": st.engine.downloads(), "job": job})))
}

/// Starts fetching model `id` in the background (admin). Progress: GET /api/models/downloads.
async fn download_start(State(st): State<S>, a: Auth, Path(id): Path<String>) -> R<StatusCode> {
    a.admin()?;
    if !st.engine.downloads().iter().any(|d| d.id == id) {
        return Err(ApiError::not_found());
    }
    let token = nattraek_core::CancellationToken::new();
    {
        let mut cur = st.download.lock().map_err(ApiError::internal)?;
        if cur.as_ref().is_some_and(|j| j.running) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "busy",
                "Der hentes allerede en model",
            ));
        }
        *cur = Some(DownloadJob {
            id: id.clone(),
            running: true,
            progress: None,
            error: None,
            token: token.clone(),
        });
    }
    let st2 = Arc::clone(&st);
    tokio::task::spawn_blocking(move || {
        let r = st2.engine.install_model(&id, &token, &|p| {
            if let Ok(mut cur) = st2.download.lock() {
                if let Some(j) = cur.as_mut() {
                    j.progress = Some(p);
                }
            }
        });
        if let Ok(mut cur) = st2.download.lock() {
            if let Some(j) = cur.as_mut() {
                j.running = false;
                j.error = r.err().map(|e| e.to_string());
            }
        }
    });
    Ok(StatusCode::ACCEPTED)
}

/// Cancels the running download of `id`, or deletes the installed model (admin).
async fn download_delete(State(st): State<S>, a: Auth, Path(id): Path<String>) -> R<StatusCode> {
    a.admin()?;
    {
        let cur = st.download.lock().map_err(ApiError::internal)?;
        if let Some(j) = cur.as_ref().filter(|j| j.running) {
            if j.id == id {
                j.token.cancel();
                return Ok(StatusCode::NO_CONTENT);
            }
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "busy",
                "Vent til hentningen er færdig",
            ));
        }
    }
    st.engine.remove_model(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct GeoQ {
    model: Option<String>,
    lat: f32,
    lon: f32,
    week: i32,
}

/// Geomodel scores in that geomodel's label order.
async fn geo(State(st): State<S>, _a: Auth, Query(q): Query<GeoQ>) -> R<Json<Vec<f32>>> {
    if !(-90.0..=90.0).contains(&q.lat) || !(-180.0..=180.0).contains(&q.lon) || !(-1..=48).contains(&q.week) {
        return Err(ApiError::bad("lat, lon eller week er uden for området"));
    }
    let e = Arc::clone(&st.engine);
    let v = tokio::task::spawn_blocking(move || e.geo_scores(q.model.as_deref(), q.lat, q.lon, q.week))
        .await
        .map_err(ApiError::internal)??;
    Ok(Json(v.into_iter().map(|(_, s)| s).collect()))
}

#[derive(Deserialize)]
struct BenchQ {
    model: Option<String>,
    seconds: Option<f64>,
}

async fn benchmark(State(st): State<S>, a: Auth, Query(q): Query<BenchQ>) -> R<Json<Vec<nattraek_core::BenchRow>>> {
    a.admin()?;
    let e = Arc::clone(&st.engine);
    let model = q.model.unwrap_or_else(|| "birdnet-v2.4".into());
    let secs = q.seconds.unwrap_or(300.0).clamp(10.0, 3600.0);
    let rows = tokio::task::spawn_blocking(move || {
        e.benchmark(
            &model,
            secs,
            &[32, 64, 128, 256],
            &nattraek_core::CancellationToken::new(),
            &|_| {},
        )
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(Json(rows))
}

// ---------------------------------------------------------------- users (admin)
async fn users_list(State(st): State<S>, a: Auth) -> R<Json<serde_json::Value>> {
    a.admin()?;
    let us: Vec<_> = st
        .db
        .users()?
        .into_iter()
        .map(|u| json!({"id": u.id, "name": u.name, "admin": u.admin}))
        .collect();
    Ok(Json(json!(us)))
}

#[derive(Deserialize)]
struct NewUser {
    name: String,
    #[serde(default)]
    admin: bool,
}

async fn users_add(State(st): State<S>, a: Auth, Json(b): Json<NewUser>) -> R<Json<serde_json::Value>> {
    a.admin()?;
    if st.db.user_by_name(b.name.trim())?.is_some() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "conflict",
            "Brugernavnet er optaget",
        ));
    }
    let token = crate::create_user(&st.db, &b.name, b.admin).map_err(|e| ApiError::bad(e.to_string()))?;
    // shown once: only the hash is stored
    Ok(Json(json!({"name": b.name.trim(), "admin": b.admin, "token": token})))
}

async fn users_token(State(st): State<S>, a: Auth, Path(id): Path<i64>) -> R<Json<serde_json::Value>> {
    a.admin()?;
    let u = st.db.user_by_id(id)?.ok_or_else(ApiError::not_found)?;
    let (token, hash) = crate::new_token(u.id);
    st.db.set_token(u.id, &hash)?;
    Ok(Json(json!({"name": u.name, "token": token})))
}

async fn users_delete(State(st): State<S>, a: Auth, Path(id): Path<i64>) -> R<StatusCode> {
    a.admin()?;
    if id == a.user.id {
        return Err(ApiError::bad("Du kan ikke slette dig selv"));
    }
    st.db.delete_user(id)?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------- files
#[derive(Deserialize)]
struct DirQ {
    dir: Option<String>,
}

async fn files_list(State(st): State<S>, _a: Auth, Query(q): Query<DirQ>) -> R<Json<Vec<files::Entry>>> {
    let st2 = Arc::clone(&st);
    let r = tokio::task::spawn_blocking(move || files::list(&st2, q.dir.as_deref()))
        .await
        .map_err(ApiError::internal)??;
    Ok(Json(r))
}

#[derive(Deserialize)]
struct UploadQ {
    name: Option<String>,
}

/// Raw body upload: `POST /api/uploads?name=file.wav`. Streamed to disk; refused above `max_upload`; the format is
/// checked before it is accepted.
async fn upload(State(st): State<S>, a: Auth, Query(q): Query<UploadQ>, body: Body) -> R<Json<serde_json::Value>> {
    let name = files::clean_name(q.name.as_deref().unwrap_or(""));
    let id = hex::encode(auth::random_bytes::<16>());
    let path = st
        .cfg
        .data_dir
        .join("uploads")
        .join(format!("{id}.{}", files::clean_ext(&name)));
    let mut f = tokio::fs::File::create(&path).await.map_err(ApiError::internal)?;
    let mut size: u64 = 0;
    let mut stream = body.into_data_stream();
    let result: R<()> = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| ApiError::bad(format!("Overførslen blev afbrudt: {e}")))?;
            size += chunk.len() as u64;
            if size > st.cfg.max_upload {
                return Err(ApiError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "too_large",
                    "Filen er for stor",
                ));
            }
            f.write_all(&chunk).await.map_err(ApiError::internal)?;
        }
        f.flush().await.map_err(ApiError::internal)?;
        Ok(())
    }
    .await;
    drop(f);
    let checked = match result {
        Ok(()) if size == 0 => Err(ApiError::bad("Filen er tom")),
        Ok(()) => {
            let p = path.clone();
            tokio::task::spawn_blocking(move || nattraek_core::audio::open(&p).map(|_| ()))
                .await
                .map_err(ApiError::internal)?
                .map_err(ApiError::from)
        }
        Err(e) => Err(e),
    };
    if let Err(e) = checked {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(e);
    }
    st.db.add_upload(&Upload {
        id: id.clone(),
        user_id: a.user.id,
        name: name.clone(),
        path: path.display().to_string(),
        size: size as i64,
    })?;
    Ok(Json(json!({"id": id, "name": name, "size": size})))
}

// ---------------------------------------------------------------- jobs
fn resolve_source(st: &AppState, a: &Auth, src: &Source) -> R<(std::path::PathBuf, String)> {
    match src {
        Source::Upload(id) => {
            let u = files::upload_for(st, id, a.user.id, a.user.admin)?;
            Ok((u.path.into(), u.name))
        }
        Source::Path(p) => {
            let c = files::in_roots(st, p)?;
            let name = c
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok((c, name))
        }
        // file ids belong to the desktop app's own registry
        Source::File(_) => Err(ApiError::forbidden()),
    }
}

async fn job_start(
    State(st): State<S>,
    a: Auth,
    Json(req): Json<AnalyseRequest>,
) -> R<(StatusCode, Json<serde_json::Value>)> {
    let (path, name) = resolve_source(&st, &a, &req.source)?;
    let running = st
        .jobs
        .lock()
        .map(|j| j.values().filter(|l| l.owner == a.user.id && !l.is_done()).count())
        .unwrap_or(0);
    if running >= MAX_RUNNING_PER_USER {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "For mange analyser kører allerede",
        ));
    }
    let log = JobLog::new(a.user.id);
    let sink_log = Arc::clone(&log);
    let model = req.model.clone();
    let id = st
        .engine
        .analyse(req, path.clone(), Arc::new(move |ev| sink_log.push(ev)))?;
    st.db.add_job(&JobRow {
        id: id.clone(),
        user_id: a.user.id,
        model,
        source_name: name,
        source_path: path.display().to_string(),
        status: "running".into(),
        created: now(),
        result_json: None,
    })?;
    if let Ok(mut j) = st.jobs.lock() {
        j.insert(id.clone(), Arc::clone(&log));
    }
    // when the job ends, keep its result in the database
    let st2 = Arc::clone(&st);
    let id2 = id.clone();
    tokio::spawn(async move {
        let mut rx = log.subscribe();
        while !log.is_done() {
            if rx.changed().await.is_err() {
                break;
            }
        }
        let st3 = st2;
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(r) = st3.engine.result(&id2) {
                let status = format!("{:?}", r.status).to_lowercase();
                if let Ok(json) = serde_json::to_string(&r) {
                    let _ = st3.db.finish_job(&id2, &status, &json);
                }
            }
        })
        .await;
    });
    Ok((StatusCode::CREATED, Json(json!({"job_id": id}))))
}

fn owned_job(st: &AppState, a: &Auth, id: &str) -> R<JobRow> {
    let j = st.db.job(id)?.ok_or_else(ApiError::not_found)?;
    if a.can_see(j.user_id) {
        Ok(j)
    } else {
        Err(ApiError::not_found()) // other users' jobs do not exist for you
    }
}

#[derive(Serialize)]
struct JobView {
    id: String,
    status: String,
    model: String,
    source_name: String,
    created: i64,
    detections: Vec<Detection>,
    stats: JobStats,
    error: Option<String>,
}

async fn job_list(State(st): State<S>, a: Auth) -> R<Json<serde_json::Value>> {
    let rows = st.db.jobs_of(if a.user.admin { None } else { Some(a.user.id) })?;
    let live = |id: &str| st.engine.result(id).map(|r| format!("{:?}", r.status).to_lowercase());
    Ok(Json(json!(rows
        .into_iter()
        .map(|j| {
            let status = if j.status == "running" {
                live(&j.id).unwrap_or(j.status.clone())
            } else {
                j.status.clone()
            };
            json!({"id": j.id, "status": status, "model": j.model, "source_name": j.source_name, "created": j.created,
                   "user_id": j.user_id})
        })
        .collect::<Vec<_>>())))
}

async fn job_get(State(st): State<S>, a: Auth, Path(id): Path<String>) -> R<Json<JobView>> {
    let row = owned_job(&st, &a, &id)?;
    let live = st.engine.result(&id);
    let log = st.jobs.lock().ok().and_then(|j| j.get(&id).cloned());
    let (status, result) = match (&live, &row.result_json) {
        (Some(r), _) if r.status == JobStatus::Running => ("running".to_string(), None),
        (Some(r), _) => (format!("{:?}", r.status).to_lowercase(), Some(r.clone())),
        (None, Some(j)) => (row.status.clone(), serde_json::from_str::<JobResult>(j).ok()),
        (None, None) => (row.status.clone(), None),
    };
    let detections = match (&result, &log) {
        (Some(r), _) => r.detections.clone(),
        (None, Some(l)) => l.detections(),
        _ => Vec::new(),
    };
    Ok(Json(JobView {
        id,
        status,
        model: row.model,
        source_name: row.source_name,
        created: row.created,
        detections,
        stats: result.as_ref().map(|r| r.stats.clone()).unwrap_or_default(),
        error: result.and_then(|r| r.error),
    }))
}

async fn job_cancel(State(st): State<S>, a: Auth, Path(id): Path<String>) -> R<StatusCode> {
    owned_job(&st, &a, &id)?;
    st.engine.cancel(&id);
    Ok(StatusCode::NO_CONTENT)
}

async fn job_embeddings(State(st): State<S>, a: Auth, Path(id): Path<String>) -> R<Response> {
    owned_job(&st, &a, &id)?;
    let e = st
        .engine
        .result(&id)
        .filter(|r| r.status == JobStatus::Finished)
        .and_then(|r| r.embeddings)
        .filter(|e| e.dim > 0)
        .ok_or_else(ApiError::not_found)?;
    let rows = e.data.len() / e.dim;
    let mut out = Vec::with_capacity(8 + e.data.len() * 4);
    out.extend_from_slice(&(e.dim as u32).to_le_bytes());
    out.extend_from_slice(&(rows as u32).to_le_bytes());
    for v in &e.data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], out).into_response())
}

async fn job_events(
    State(st): State<S>,
    a: Auth,
    Path(id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> R<Response> {
    if !security::same_origin(&headers) {
        return Err(ApiError::forbidden());
    }
    let row = owned_job(&st, &a, &id)?;
    let log = st.jobs.lock().ok().and_then(|j| j.get(&id).cloned());
    Ok(ws.on_upgrade(move |sock| follow(sock, log, row)))
}

/// Sends the job's events from the start, then follows it until it ends. A job from an earlier run of the server
/// (no live log) is replayed from its stored result.
async fn follow(mut sock: WebSocket, log: Option<Arc<JobLog>>, row: JobRow) {
    async fn send(sock: &mut WebSocket, ev: &JobEvent) -> bool {
        match serde_json::to_string(ev) {
            Ok(s) => sock.send(Message::Text(s.into())).await.is_ok(),
            Err(_) => false,
        }
    }
    let Some(log) = log else {
        let r: Option<JobResult> = row.result_json.as_deref().and_then(|j| serde_json::from_str(j).ok());
        if let Some(r) = r {
            if !r.detections.is_empty() {
                let _ = send(
                    &mut sock,
                    &JobEvent::Detections {
                        items: r.detections.clone(),
                    },
                )
                .await;
            }
            let ev = match r.status {
                JobStatus::Finished => JobEvent::Finished { stats: r.stats },
                _ => JobEvent::Failed {
                    code: "internal".into(),
                    message: r.error.unwrap_or_default(),
                    detail: String::new(),
                },
            };
            let _ = send(&mut sock, &ev).await;
        }
        return;
    };
    let mut rx = log.subscribe();
    let mut cur = Cursor::default();
    loop {
        let done = log.is_done();
        for ev in log.since(&mut cur) {
            if !send(&mut sock, &ev).await {
                return;
            }
        }
        if done {
            break;
        }
        tokio::select! {
            c = rx.changed() => { if c.is_err() { break; } }
            m = sock.recv() => { if !matches!(m, Some(Ok(_))) { return; } }
        }
    }
    let _ = sock.send(Message::Close(None)).await;
}

// ---------------------------------------------------------------- audio and spectrogram of a job's file
#[derive(Deserialize)]
struct SpanQ {
    from: Option<f64>,
    to: Option<f64>,
    cols: Option<usize>,
    rows: Option<usize>,
    fmax: Option<f32>,
}

fn read_span(path: &std::path::Path, from: f64, to: f64) -> nattraek_core::Result<(u32, Vec<f32>)> {
    let mut src = nattraek_core::audio::open(path)?;
    let sr = src.sample_rate();
    src.seek(from)?;
    let want = ((to - from).max(0.0) * sr as f64) as usize;
    let mut out = Vec::with_capacity(want.min(1 << 24));
    while out.len() < want {
        let b = src.read_mono((want - out.len()).min(1 << 16))?;
        if b.is_empty() {
            break;
        }
        out.extend(b);
    }
    Ok((sr, out))
}

fn span(q: &SpanQ, max: f64) -> R<(f64, f64)> {
    let from = q.from.unwrap_or(0.0).max(0.0);
    let to = q.to.unwrap_or(from + 10.0);
    if !from.is_finite() || !to.is_finite() || to <= from {
        return Err(ApiError::bad("Ugyldigt tidsudsnit"));
    }
    if to - from > max {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "Udsnittet er for langt",
        ));
    }
    Ok((from, to))
}

async fn job_audio(State(st): State<S>, a: Auth, Path(id): Path<String>, Query(q): Query<SpanQ>) -> R<Response> {
    let row = owned_job(&st, &a, &id)?;
    let (from, to) = span(&q, 600.0)?;
    let (sr, samples) =
        tokio::task::spawn_blocking(move || read_span(std::path::Path::new(&row.source_path), from, to))
            .await
            .map_err(ApiError::internal)??;
    let mut wav = Vec::with_capacity(44 + samples.len() * 2);
    let data = (samples.len() * 2) as u32;
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&sr.to_le_bytes());
    wav.extend_from_slice(&(sr * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data.to_le_bytes());
    for s in samples {
        wav.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    Ok(([(header::CONTENT_TYPE, "audio/wav")], wav).into_response())
}

async fn job_spectrogram(State(st): State<S>, a: Auth, Path(id): Path<String>, Query(q): Query<SpanQ>) -> R<Response> {
    let row = owned_job(&st, &a, &id)?;
    let (from, to) = span(&q, 120.0)?;
    let cols = q.cols.unwrap_or(800).clamp(16, 4096);
    let rows = q.rows.unwrap_or(256).clamp(16, 1024);
    let fmax_q = q.fmax;
    let png = tokio::task::spawn_blocking(move || -> R<Vec<u8>> {
        let (sr, samples) = read_span(std::path::Path::new(&row.source_path), from, to)?;
        let opts = nattraek_dsp::SpecOpts {
            sample_rate: sr as f32,
            fft_size: 1024,
            cols,
            rows,
            fmin: 0.0,
            fmax: fmax_q.unwrap_or(12000.0).clamp(500.0, sr as f32 / 2.0),
            db_floor: -100.0,
            db_ceil: -20.0,
        };
        let img = nattraek_dsp::spectrogram(&samples, &opts).ok_or_else(|| ApiError::bad("Ugyldige indstillinger"))?;
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, cols as u32, rows as u32);
            enc.set_color(png::ColorType::Grayscale);
            enc.set_depth(png::BitDepth::Eight);
            let mut w = enc.write_header().map_err(ApiError::internal)?;
            w.write_image_data(&img).map_err(ApiError::internal)?;
        }
        Ok(out)
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(([(header::CONTENT_TYPE, "image/png")], png).into_response())
}

// ---------------------------------------------------------------- synced data
// The browser keeps working on its own copy (IndexedDB/localStorage) and syncs it here: projects, entries per night,
// analysed recordings (detections, start time) and own classifiers. Audio never leaves the person's computer.
const DATA_KINDS: [&str; 4] = ["project", "entry", "rec", "classifier"];
const DATA_LIMIT: usize = 32 << 20;
const DOC_MAX: usize = 8 << 20;
const USER_QUOTA: i64 = 1 << 30;
const PULL_PAGE: i64 = 2000;

#[derive(Deserialize)]
struct SinceQ {
    #[serde(default)]
    since: i64,
}

#[derive(Serialize, Deserialize)]
struct DocJson {
    kind: String,
    id: String,
    /// The document; null deletes it.
    body: Option<serde_json::Value>,
    updated: i64,
}

#[derive(Deserialize)]
struct PushJson {
    docs: Vec<DocJson>,
}

async fn data_pull(State(st): State<S>, a: Auth, Query(q): Query<SinceQ>) -> R<Json<serde_json::Value>> {
    let rows = st.db.docs_since(a.user.id, q.since.max(0), PULL_PAGE)?;
    let more = rows.len() as i64 == PULL_PAGE;
    let seq = rows.last().map(|d| d.seq).unwrap_or(q.since.max(0));
    let docs: Vec<DocJson> = rows
        .into_iter()
        .map(|d| DocJson {
            body: d.body.and_then(|b| serde_json::from_str(&b).ok()),
            kind: d.kind,
            id: d.id,
            updated: d.updated,
        })
        .collect();
    Ok(Json(json!({ "seq": seq, "more": more, "docs": docs })))
}

async fn data_push(State(st): State<S>, a: Auth, Json(p): Json<PushJson>) -> R<Json<serde_json::Value>> {
    let mut docs = Vec::with_capacity(p.docs.len());
    let mut added: i64 = 0;
    for d in p.docs {
        if !DATA_KINDS.contains(&d.kind.as_str()) {
            return Err(ApiError::bad(format!("ukendt datatype «{}»", d.kind)));
        }
        if d.id.is_empty() || d.id.len() > 512 {
            return Err(ApiError::bad("ugyldigt id"));
        }
        let body = match d.body {
            Some(v) => {
                let s = v.to_string();
                if s.len() > DOC_MAX {
                    return Err(ApiError::bad("et dokument er for stort"));
                }
                added += s.len() as i64;
                Some(s)
            }
            None => None,
        };
        docs.push(Doc {
            kind: d.kind,
            id: d.id,
            body,
            updated: d.updated,
            seq: 0,
        });
    }
    if added > 0 && st.db.docs_bytes(a.user.id)? + added > USER_QUOTA {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "quota",
            "Der er ikke mere plads til dine data på serveren",
        ));
    }
    let seq = st.db.docs_put(a.user.id, &docs)?;
    Ok(Json(json!({ "seq": seq })))
}

// ---------------------------------------------------------------- downloaded model files for the browser (ADR-024)
/// The installed ONNX file of a downloadable model, for the browser (onnxruntime-web). Supports Range requests.
async fn download_file(
    State(st): State<S>,
    _a: Auth,
    Path(id): Path<String>,
    req: axum::extract::Request,
) -> R<Response> {
    use tower::ServiceExt;
    let (model, _) = st.engine.download_paths(&id).ok_or_else(ApiError::not_found)?;
    let res = tower_http::services::ServeFile::new(model)
        .oneshot(req)
        .await
        .map_err(ApiError::internal)?;
    let mut res = res.map(Body::new);
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=86400"),
    );
    Ok(res)
}

/// The converted label list (`Scientific_Common` per class) of an installed downloadable model.
async fn download_labels(State(st): State<S>, _a: Auth, Path(id): Path<String>) -> R<Response> {
    let (_, labels) = st.engine.download_paths(&id).ok_or_else(ApiError::not_found)?;
    let text = tokio::fs::read_to_string(labels).await.map_err(ApiError::internal)?;
    Ok(([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response())
}

// ---------------------------------------------------------------- router
async fn api_not_found() -> ApiError {
    ApiError::not_found()
}

pub fn router(state: S) -> Router {
    let quick = Router::new()
        .route("/api/session", get(session))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/engine", get(engine_status))
        .route("/api/models", get(models))
        .route("/api/models/{id}/labels", get(model_labels))
        .route("/api/models/downloads", get(downloads_list))
        .route(
            "/api/models/downloads/{id}",
            post(download_start).delete(download_delete),
        )
        .route("/api/geo", get(geo))
        .route("/api/settings", get(settings_get).put(settings_put))
        .route("/api/users", get(users_list).post(users_add))
        .route("/api/users/{id}", delete(users_delete))
        .route("/api/users/{id}/token", post(users_token))
        .route("/api/files", get(files_list))
        .route("/api/jobs", get(job_list).post(job_start))
        .route("/api/jobs/{id}", get(job_get).delete(job_cancel))
        .layer(DefaultBodyLimit::max(JSON_LIMIT))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(120),
        ));
    // no timeout: long transfers, streams and measurements
    let data = Router::new()
        .route("/api/data", get(data_pull).post(data_push))
        .layer(DefaultBodyLimit::max(DATA_LIMIT));
    let uploads = Router::new()
        .route("/api/uploads", post(upload))
        .layer(DefaultBodyLimit::disable())
        .layer(RequestBodyLimitLayer::new(state.cfg.max_upload as usize + 1024));
    let slow = Router::new()
        .route("/api/jobs/{id}/events", get(job_events))
        .route("/api/jobs/{id}/audio", get(job_audio))
        .route("/api/jobs/{id}/spectrogram", get(job_spectrogram))
        .route("/api/jobs/{id}/embeddings", get(job_embeddings))
        .route("/api/engine/benchmark", post(benchmark))
        .route("/api/models/downloads/{id}/file", get(download_file))
        .route("/api/models/downloads/{id}/labels", get(download_labels));
    let mut app = Router::new()
        .route("/healthz", get(healthz))
        .merge(quick)
        .merge(slow)
        .merge(uploads)
        .merge(data)
        .route("/api/{*rest}", get(api_not_found).post(api_not_found));
    if let Some(dir) = &state.cfg.web_dir {
        app = app.fallback_service(ServeDir::new(dir).precompressed_gzip().precompressed_br());
    }
    app.layer(middleware::from_fn(security::headers))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
