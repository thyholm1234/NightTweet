//! Models fetched on request (BirdNET+ V3.0, Perch v2, BirdNET+ Geomodel V4.1; core downloads.rs) and the
//! geomodel through the engine.

use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::downloads::{DownloadProgress, DownloadStatus};
use nattraek_core::CancellationToken;
use tauri::ipc::Channel;
use tauri::State;

#[tauri::command]
pub fn model_downloads(state: State<'_, AppState>) -> Vec<DownloadStatus> {
    state.engine.downloads()
}

/// Downloads model `id` (with its companions) and makes it available; progress arrives on `on_progress`.
#[tauri::command]
pub async fn model_install(
    state: State<'_, AppState>,
    id: String,
    on_progress: Channel<DownloadProgress>,
) -> ApiResult<Vec<DownloadStatus>> {
    let token = CancellationToken::new();
    {
        let mut cur = state.model_job.lock().map_err(|_| ApiError::new("internal", "lås"))?;
        if cur.is_some() {
            return Err(ApiError::new("busy", "Der hentes allerede en model"));
        }
        *cur = Some(token.clone());
    }
    let engine = state.engine.clone();
    if let Ok(mut g) = state.model_progress.lock() {
        *g = Some(serde_json::json!({ "id": id }));
    }
    let shared = state.model_progress.clone();
    let mid = id.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        engine.install_model(&id, &token, &|p| {
            if let Ok(mut g) = shared.lock() {
                let mut v = serde_json::to_value(&p).unwrap_or_default();
                v["id"] = serde_json::Value::String(mid.clone());
                *g = Some(v);
            }
            let _ = on_progress.send(p);
        })?;
        Ok::<_, nattraek_core::Error>(engine.downloads())
    })
    .await;
    if let Ok(mut cur) = state.model_job.lock() {
        *cur = None;
    }
    let out = out
        .map_err(|e| ApiError::new("internal", e.to_string()))?
        .map_err(ApiError::from);
    // a page opened after a tab change learns the outcome from model_progress (running: false, progress.error)
    if let Ok(mut g) = state.model_progress.lock() {
        *g = match &out {
            Ok(_) => None,
            Err(e) => {
                tracing::warn!("model download failed: {}", e.message);
                Some(serde_json::json!({ "error": e.message, "code": e.code }))
            }
        };
    }
    out
}

/// The model download in progress (started from any page): {running, progress: {id, phase, file, done, total}|null}.
#[tauri::command]
pub fn model_install_progress(state: State<'_, AppState>) -> serde_json::Value {
    let running = state.model_job.lock().map(|c| c.is_some()).unwrap_or(false);
    let progress = state.model_progress.lock().ok().and_then(|g| g.clone());
    serde_json::json!({ "running": running, "progress": progress })
}

#[tauri::command]
pub fn model_install_cancel(state: State<'_, AppState>) {
    if let Ok(cur) = state.model_job.lock() {
        if let Some(t) = cur.as_ref() {
            t.cancel();
        }
    }
}

#[tauri::command]
pub fn model_remove(state: State<'_, AppState>, id: String) -> ApiResult<Vec<DownloadStatus>> {
    if state.model_job.lock().map(|c| c.is_some()).unwrap_or(true) {
        return Err(ApiError::new("busy", "Vent til hentningen er færdig eller annulleret"));
    }
    state.engine.remove_model(&id)?;
    Ok(state.engine.downloads())
}

/// Geomodel scores (label order of that geomodel) for a place and BirdNET week (-1 = whole year).
#[tauri::command]
pub async fn geo_scores(
    state: State<'_, AppState>,
    model: Option<String>,
    lat: f32,
    lon: f32,
    week: i32,
) -> ApiResult<Vec<f32>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.geo_scores(model.as_deref(), lat, lon, week))
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))?
        .map(|v| v.into_iter().map(|(_, s)| s).collect())
        .map_err(Into::into)
}
