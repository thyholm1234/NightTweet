use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::{AnalyseRequest, Engine, JobEvent, JobResult, JobStatus, Source};
use std::sync::Arc;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, State};
use tauri_plugin_notification::NotificationExt;

/// Starts a job. The request may only name a `file` id from the registry: the web view cannot make Rust read an
/// arbitrary path. Events (progress, detections, finished/failed) arrive on `on_event`.
#[tauri::command]
pub async fn analyse_start(
    app: AppHandle,
    state: State<'_, AppState>,
    request: AnalyseRequest,
    on_event: Channel<JobEvent>,
) -> ApiResult<String> {
    let Source::File(id) = &request.source else {
        return Err(ApiError::new(
            "forbidden",
            "Kun filer valgt i programmet kan analyseres",
        ));
    };
    let path = state
        .files
        .path(id)
        .ok_or_else(|| ApiError::new("forbidden", "Filen er ikke åbnet i programmet"))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let sink: nattraek_core::Sink = Arc::new(move |ev| {
        if let JobEvent::Finished { stats } = &ev {
            // long jobs: tell the user, who may be doing something else
            if stats.seconds > 30.0 {
                let _ = app
                    .notification()
                    .builder()
                    .title("Nattræk")
                    .body(format!("Analysen af {name} er færdig ({} fund)", stats.detections))
                    .show();
            }
        }
        let _ = on_event.send(ev);
    });
    let engine: Arc<Engine> = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || engine.analyse(request, path, sink))
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))?
        .map_err(Into::into)
}

#[tauri::command]
pub fn analyse_cancel(state: State<'_, AppState>, job_id: String) -> bool {
    state.engine.cancel(&job_id)
}

#[tauri::command]
pub fn analyse_result(state: State<'_, AppState>, job_id: String) -> ApiResult<JobResult> {
    state
        .engine
        .result(&job_id)
        .ok_or_else(|| ApiError::new("not_found", "Analysen findes ikke"))
}

/// Embeddings of a finished job as raw bytes: u32 dim, u32 rows (little endian), then rows × dim float32.
#[tauri::command]
pub fn analyse_embeddings(state: State<'_, AppState>, job_id: String) -> ApiResult<Response> {
    let r = state
        .engine
        .result(&job_id)
        .filter(|r| r.status == JobStatus::Finished)
        .ok_or_else(|| ApiError::new("not_found", "Analysen findes ikke eller er ikke færdig"))?;
    let e = r
        .embeddings
        .filter(|e| e.dim > 0)
        .ok_or_else(|| ApiError::new("not_found", "Analysen har ingen embeddings"))?;
    let rows = e.data.len() / e.dim;
    let mut out = Vec::with_capacity(8 + e.data.len() * 4);
    out.extend_from_slice(&(e.dim as u32).to_le_bytes());
    out.extend_from_slice(&(rows as u32).to_le_bytes());
    for v in &e.data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(Response::new(out))
}
