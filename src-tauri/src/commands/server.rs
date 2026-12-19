//! "Share on the network": the same server as `nattraek serve`, started in this process on the user's request.
//! Nothing listens until `server_start`; the first start creates an administrator and shows its token once.

use super::{ApiError, ApiResult};
use crate::state::{AppState, ServerHandle};
use nattraek_server::{bootstrap_admin, build_state, reset_token, serve_on, ServerConfig};
use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};

#[derive(Serialize, Default)]
pub struct ServerStatus {
    pub running: bool,
    pub port: u16,
    /// Addresses the server can be reached on, best first.
    pub urls: Vec<String>,
    /// Only on the call that created or reset it – never stored.
    pub token: Option<String>,
    /// SVG QR code of the first URL (with the token in the fragment when there is one to show).
    pub qr_svg: Option<String>,
    pub user_count: i64,
}

/// The address other devices on the network see this computer on (no packet is sent: connecting a UDP socket only
/// picks the route).
fn lan_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    s.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    s.local_addr()
        .ok()
        .map(|a| a.ip())
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

fn web_dir(st: &AppState) -> Option<PathBuf> {
    let mut c = Vec::new();
    if let Some(r) = &st.resource_dir {
        c.push(r.join("web"));
        c.push(r.join("resources").join("web"));
    }
    c.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("dist"));
    c.into_iter().find(|p| p.join("index.html").exists())
}

fn qr(url: &str) -> Option<String> {
    let code = qrcode::QrCode::new(url.as_bytes()).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(200, 200)
            .quiet_zone(true)
            .build(),
    )
}

fn status(st: &AppState, token: Option<String>) -> ServerStatus {
    let guard = st.server.lock().unwrap_or_else(|e| e.into_inner());
    let Some(h) = guard.as_ref() else {
        return ServerStatus::default();
    };
    let mut urls = Vec::new();
    if let Some(ip) = lan_ip() {
        urls.push(format!("http://{ip}:{}", h.port));
    }
    urls.push(format!("http://localhost:{}", h.port));
    let qr_url = urls.first().map(|u| match &token {
        Some(t) => format!("{u}/login/#token={t}"),
        None => format!("{u}/login/"),
    });
    ServerStatus {
        running: true,
        port: h.port,
        qr_svg: qr_url.as_deref().and_then(qr),
        urls,
        token,
        user_count: h.state.db.user_count().unwrap_or(0),
    }
}

/// Starts the server on `0.0.0.0:<port>` (default 8765). If it already runs, only reports.
#[tauri::command]
pub async fn server_start(app: AppHandle, state: State<'_, AppState>, port: Option<u16>) -> ApiResult<ServerStatus> {
    if state.server.lock().map(|g| g.is_some()).unwrap_or(false) {
        return Ok(status(&state, None));
    }
    let port = port.unwrap_or(8765);
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| ApiError::new("internal", e.to_string()))?
        .join("server");
    let mut cfg = ServerConfig::new(data);
    cfg.bind = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
    cfg.web_dir = web_dir(&state);
    let app_state = build_state(state.engine.clone(), cfg).map_err(|e| ApiError::new("internal", e.to_string()))?;
    let token = bootstrap_admin(&app_state).map_err(|e| ApiError::new("internal", e.to_string()))?;
    let listener = tokio::net::TcpListener::bind(app_state.cfg.bind)
        .await
        .map_err(|e| ApiError::new("internal", format!("Port {port} kan ikke bruges: {e}")))?;
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let serving = std::sync::Arc::clone(&app_state);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = serve_on(serving, listener, async {
            let _ = rx.await;
        })
        .await
        {
            tracing::error!("server stopped: {e}");
        }
    });
    *state.server.lock().unwrap_or_else(|e| e.into_inner()) = Some(ServerHandle {
        shutdown: Some(tx),
        port,
        state: app_state,
    });
    Ok(status(&state, token))
}

/// Stops the server (also called when the app quits).
pub fn stop(st: &AppState) {
    if let Some(mut h) = st.server.lock().unwrap_or_else(|e| e.into_inner()).take() {
        if let Some(tx) = h.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

#[tauri::command]
pub fn server_stop(state: State<'_, AppState>) -> ServerStatus {
    stop(&state);
    ServerStatus::default()
}

#[tauri::command]
pub fn server_status(state: State<'_, AppState>) -> ServerStatus {
    status(&state, None)
}

/// A new token for the administrator «admin» (the old one and all logins stop working); shown once.
#[tauri::command]
pub fn server_reset_token(state: State<'_, AppState>) -> ApiResult<ServerStatus> {
    let token = {
        let g = state.server.lock().unwrap_or_else(|e| e.into_inner());
        let h = g
            .as_ref()
            .ok_or_else(|| ApiError::new("not_found", "Deling på netværket er ikke slået til"))?;
        reset_token(&h.state.db, "admin").map_err(|e| ApiError::new("internal", e.to_string()))?
    };
    Ok(status(&state, Some(token)))
}
