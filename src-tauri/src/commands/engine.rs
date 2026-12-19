use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::{BenchRow, CancellationToken, EngineStatus, ModelInfo};
use tauri::ipc::Channel;
use tauri::State;

/// Opens a test session (may take a moment the first time), so it runs on a blocking thread.
#[tauri::command]
pub async fn engine_status(state: State<'_, AppState>) -> ApiResult<EngineStatus> {
    let e = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || e.status())
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))
}

#[tauri::command]
pub fn models_list(state: State<'_, AppState>) -> Vec<ModelInfo> {
    state.engine.models()
}

/// Times the engine on synthetic audio; one row per provider/batch/session combination arrives on `on_row`.
#[tauri::command]
pub async fn engine_benchmark(
    state: State<'_, AppState>,
    model: Option<String>,
    seconds: Option<f64>,
    on_row: Channel<BenchRow>,
) -> ApiResult<Vec<BenchRow>> {
    let e = state.engine.clone();
    let model = model.unwrap_or_else(|| "birdnet-v2.4".into());
    let secs = seconds.unwrap_or(600.0).clamp(10.0, 3600.0);
    tauri::async_runtime::spawn_blocking(move || {
        e.benchmark(&model, secs, &[16, 32, 64, 128, 256], &CancellationToken::new(), &|r| {
            let _ = on_row.send(r.clone());
        })
    })
    .await
    .map_err(|e| ApiError::new("internal", e.to_string()))?
    .map_err(Into::into)
}

/// The model's class labels in the label-file format ("Genus species_Common name").
#[tauri::command]
pub fn model_labels(state: State<'_, AppState>, id: String) -> ApiResult<Vec<String>> {
    let l = state.engine.labels(&id)?;
    Ok(l.iter().map(|l| l.line()).collect())
}
