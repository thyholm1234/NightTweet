//! In-app updates. Only release builds have them (`--features updater` plus `tauri.release.conf.json`, which
//! carries the public signing key and the update channel of the variant); other builds answer "not available".

use super::{ApiError, ApiResult};
use serde::Serialize;

#[derive(Serialize)]
pub struct UpdateInfo {
    /// False in builds without the updater (development builds, distro packages).
    pub available: bool,
    pub current: String,
    pub version: Option<String>,
    pub notes: Option<String>,
}

#[cfg(feature = "updater")]
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> ApiResult<UpdateInfo> {
    use tauri_plugin_updater::UpdaterExt;
    let current = app.package_info().version.to_string();
    let updater = app.updater().map_err(|e| ApiError::new("internal", e.to_string()))?;
    let found = updater
        .check()
        .await
        .map_err(|e| ApiError::new("internal", format!("Kunne ikke søge efter opdateringer: {e}")))?;
    Ok(UpdateInfo {
        available: true,
        current,
        version: found.as_ref().map(|u| u.version.clone()),
        notes: found.and_then(|u| u.body),
    })
}

#[cfg(not(feature = "updater"))]
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> ApiResult<UpdateInfo> {
    Ok(UpdateInfo {
        available: false,
        current: app.package_info().version.to_string(),
        version: None,
        notes: None,
    })
}

/// Downloads the update (signature checked by the plugin against the public key in the config) and installs it;
/// the web view then offers a restart.
#[cfg(feature = "updater")]
#[tauri::command]
pub async fn update_install(app: tauri::AppHandle) -> ApiResult<()> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| ApiError::new("internal", e.to_string()))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))?
    else {
        return Err(ApiError::new("not_found", "Der er ingen ny version"));
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| ApiError::new("internal", format!("Opdateringen mislykkedes: {e}")))?;
    Ok(())
}

#[cfg(not(feature = "updater"))]
#[tauri::command]
pub async fn update_install() -> ApiResult<()> {
    Err(ApiError::new("unavailable", "Denne udgave opdateres ikke i programmet"))
}
