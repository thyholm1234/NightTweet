use super::{ApiError, ApiResult};
use crate::state::{AppState, FileInfo, AUDIO_EXT};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

/// Opens the file dialog from Rust. `kind` is "files" or "folder"; folders are searched for audio files.
#[tauri::command]
pub async fn files_pick(app: AppHandle, state: State<'_, AppState>, kind: String) -> ApiResult<Vec<FileInfo>> {
    let dialog = app.dialog().file();
    let picked: Vec<std::path::PathBuf> = if kind == "folder" {
        tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
            .await
            .map_err(|e| ApiError::new("internal", e.to_string()))?
            .and_then(|p| p.into_path().ok())
            .into_iter()
            .collect()
    } else {
        tauri::async_runtime::spawn_blocking(move || dialog.add_filter("Lydfiler", AUDIO_EXT).blocking_pick_files())
            .await
            .map_err(|e| ApiError::new("internal", e.to_string()))?
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .collect()
    };
    Ok(state.files.add_all(&picked))
}

/// The command-line files of the first start, once (the page asks when it is ready for them).
#[tauri::command]
pub fn files_startup(state: State<'_, AppState>) -> Vec<FileInfo> {
    state
        .startup_files
        .lock()
        .map(|mut f| std::mem::take(&mut *f))
        .unwrap_or_default()
}

#[tauri::command]
pub fn files_forget(state: State<'_, AppState>, id: String) {
    state.files.forget(&id);
    if let Ok(mut a) = state.audio.lock() {
        a.remove(&id);
    }
}
