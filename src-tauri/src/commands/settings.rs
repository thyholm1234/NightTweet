use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::Settings;
use tauri::State;

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.engine.settings()
}

/// Saved in the app's config folder (not localStorage) and applied at once: open sessions are rebuilt.
#[tauri::command]
pub fn settings_set(state: State<'_, AppState>, settings: Settings) -> ApiResult<Settings> {
    let s = Settings {
        gpu_batch: settings.gpu_batch.clamp(32, 512),
        cpu_batch: settings.cpu_batch.clamp(1, 128),
        cpu_sessions: settings.cpu_sessions.min(64),
        ..settings
    };
    let json = serde_json::to_string_pretty(&s).map_err(|e| ApiError::new("internal", e.to_string()))?;
    std::fs::write(state.settings_path(), json).map_err(|e| ApiError::new("internal", e.to_string()))?;
    state.engine.set_settings(s.clone());
    Ok(s)
}
