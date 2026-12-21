//! Nattræk desktop: the web app in a Tauri 2 window plus the native engine from `nattraek-core`.
//!
//! The web view talks to Rust only through the commands in `commands/` (permissions in capabilities/main.json).
//! It never gets a file path: files come from the dialog, drag-and-drop or the command line, are kept in the
//! `FileRegistry` and referred to by id.

mod commands;
mod protocol;
mod state;

use state::AppState;
use tauri::{DragDropEvent, Emitter, Manager, RunEvent, WindowEvent};

pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Warn)
                .level_for("nattraek_core", log::LevelFilter::Info)
                .level_for("nattraek_desktop_lib", log::LevelFilter::Info)
                // local time, like the clock on the user's screen (the default is UTC)
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // a second start focuses the window and passes on files from the command line
            let paths: Vec<std::path::PathBuf> = argv.iter().skip(1).map(std::path::PathBuf::from).collect();
            announce(app, &paths);
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .register_uri_scheme_protocol("nattraek-file", protocol::handle)
        .setup(|app| {
            let resources = app.path().resource_dir().ok();
            let config = app.path().app_config_dir()?;
            let cache = app.path().app_cache_dir().ok();
            let data = app.path().app_data_dir()?;
            let _ = std::fs::create_dir_all(&config);
            let st = state::build(resources, config, cache, data.join("gpu-pack"), data.join("models"));
            // files given on the command line of the first start wait until the page asks for them: an event
            // sent before the page listens would be lost
            let paths: Vec<std::path::PathBuf> = std::env::args_os().skip(1).map(Into::into).collect();
            if let Ok(mut f) = st.startup_files.lock() {
                *f = st.files.add_all(&paths);
            }
            app.manage(st);
            #[cfg(debug_assertions)]
            commands::selftest::arm(app);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                announce(window.app_handle(), paths);
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::engine::engine_status,
            commands::engine::models_list,
            commands::engine::model_labels,
            commands::engine::engine_benchmark,
            commands::files::files_pick,
            commands::files::files_forget,
            commands::files::files_startup,
            commands::audio::audio_info,
            commands::audio::audio_read,
            commands::analyse::analyse_start,
            commands::analyse::analyse_cancel,
            commands::analyse::analyse_result,
            commands::analyse::analyse_embeddings,
            commands::server::server_start,
            commands::server::server_stop,
            commands::server::server_status,
            commands::server::server_reset_token,
            commands::update::update_check,
            commands::update::update_install,
            commands::settings::settings_get,
            commands::settings::settings_set,
            commands::selftest::selftest_report,
            commands::gpu_pack::gpu_pack_status,
            commands::gpu_pack::gpu_pack_install,
            commands::gpu_pack::gpu_pack_cancel,
            commands::gpu_pack::gpu_pack_progress,
            commands::gpu_pack::gpu_pack_remove,
            commands::downloads::model_downloads,
            commands::downloads::model_install,
            commands::downloads::model_install_cancel,
            commands::downloads::model_install_progress,
            commands::downloads::model_remove,
            commands::downloads::geo_scores,
        ])
        .build(tauri::generate_context!())
        .expect("kunne ikke starte Nattræk");

    app.run(|handle, event| {
        if let RunEvent::ExitRequested { .. } = event {
            if let Some(st) = handle.try_state::<AppState>() {
                st.engine.cancel_all();
                commands::server::stop(&st);
            }
        }
    });
}

/// Registers `paths` (files or folders) and tells the web view about them.
fn announce(app: &tauri::AppHandle, paths: &[std::path::PathBuf]) {
    let Some(st) = app.try_state::<AppState>() else { return };
    let files = st.files.add_all(paths);
    if !files.is_empty() {
        let _ = app.emit("files-dropped", files);
    }
}
