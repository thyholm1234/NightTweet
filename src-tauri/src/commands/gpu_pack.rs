//! The NVIDIA GPU pack from the System page: status, install (with progress), cancel and remove (gpu_pack.rs).

use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::gpu_pack::{self, GpuPackProgress, GpuPackStatus};
use nattraek_core::CancellationToken;
use tauri::ipc::Channel;
use tauri::State;

#[tauri::command]
pub async fn gpu_pack_status(state: State<'_, AppState>) -> ApiResult<GpuPackStatus> {
    let dir = state.gpu_pack_dir.clone();
    tauri::async_runtime::spawn_blocking(move || gpu_pack::status(&dir, nattraek_core::providers::has_cuda()))
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))
}

/// Downloads and installs the pack, then loads it; progress arrives on `on_progress`. One install at a time.
#[tauri::command]
pub async fn gpu_pack_install(
    state: State<'_, AppState>,
    own: Option<bool>,
    on_progress: Channel<GpuPackProgress>,
) -> ApiResult<GpuPackStatus> {
    let token = CancellationToken::new();
    {
        let mut cur = state
            .gpu_pack_job
            .lock()
            .map_err(|_| ApiError::new("internal", "lås"))?;
        if cur.is_some() {
            return Err(ApiError::new("busy", "GPU-pakken er allerede ved at blive hentet"));
        }
        *cur = Some(token.clone());
    }
    let dir = state.gpu_pack_dir.clone();
    let engine = state.engine.clone();
    let shared = state.gpu_pack_progress.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        gpu_pack::install(&dir, own.unwrap_or(false), &token, &|p| {
            if let Ok(mut g) = shared.lock() {
                *g = serde_json::to_value(&p).ok();
            }
            // the page may have changed tab: the install goes on, the page asks gpu_pack_progress
            let _ = on_progress.send(p);
        })?;
        engine.load_gpu_pack(&dir)?;
        Ok::<_, nattraek_core::Error>(gpu_pack::status(&dir, nattraek_core::providers::has_cuda()))
    })
    .await;
    if let Ok(mut cur) = state.gpu_pack_job.lock() {
        *cur = None;
    }
    let out = out
        .map_err(|e| ApiError::new("internal", e.to_string()))?
        .map_err(ApiError::from);
    // a page opened after a tab change learns the outcome from gpu_pack_progress (running: false, progress.error)
    if let Ok(mut g) = state.gpu_pack_progress.lock() {
        *g = match &out {
            Ok(_) => None,
            Err(e) => {
                tracing::warn!("GPU pack failed: {}", e.message);
                Some(serde_json::json!({ "error": e.message, "code": e.code }))
            }
        };
    }
    out
}

#[tauri::command]
pub fn gpu_pack_cancel(state: State<'_, AppState>) {
    if let Ok(cur) = state.gpu_pack_job.lock() {
        if let Some(t) = cur.as_ref() {
            t.cancel();
        }
    }
}

/// Deletes the pack. The libraries stay loaded until the program is restarted.
#[tauri::command]
pub fn gpu_pack_remove(state: State<'_, AppState>) -> ApiResult<()> {
    if state.gpu_pack_job.lock().map(|c| c.is_some()).unwrap_or(true) {
        return Err(ApiError::new("busy", "Vent til hentningen er færdig eller annulleret"));
    }
    gpu_pack::remove(&state.gpu_pack_dir).map_err(Into::into)
}

/// The install in progress (started from any page): {running, progress|null}.
#[tauri::command]
pub fn gpu_pack_progress(state: State<'_, AppState>) -> serde_json::Value {
    let running = state.gpu_pack_job.lock().map(|c| c.is_some()).unwrap_or(false);
    let progress = state.gpu_pack_progress.lock().ok().and_then(|g| g.clone());
    serde_json::json!({ "running": running, "progress": progress })
}
