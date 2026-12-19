//! Development hook (debug builds only): with NATTRAEK_SELFTEST_JS=<file> the window runs that script a few seconds
//! after start-up; the script reports back with `selftest_report`, which writes NATTRAEK_SELFTEST_OUT and exits.

#[cfg(debug_assertions)]
pub fn arm(app: &mut tauri::App) {
    use tauri::Manager;
    if let Ok(file) = std::env::var("NATTRAEK_SELFTEST_JS") {
        if let Some(win) = app.get_webview_window("main") {
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(5));
                if let Ok(js) = std::fs::read_to_string(file) {
                    let _ = win.eval(&js);
                }
            });
        }
    }
}

#[tauri::command]
pub fn selftest_report(text: String) {
    #[cfg(debug_assertions)]
    if let Ok(path) = std::env::var("NATTRAEK_SELFTEST_OUT") {
        let _ = std::fs::write(path, text);
        std::process::exit(0);
    }
    #[cfg(not(debug_assertions))]
    let _ = text;
}
