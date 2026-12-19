//! `nattraek-file://localhost/<id>`: serves a registered file with Range support, so the web view can read slices of
//! multi-gigabyte recordings like it does with a `File`. Only ids from the `FileRegistry` resolve; nothing else.

use crate::state::AppState;
use std::io::{Read, Seek, SeekFrom};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{Manager, UriSchemeContext};

/// Largest slice served in one response (the web view asks for what it needs).
const MAX_SLICE: u64 = 256 << 20;

pub fn handle<R: tauri::Runtime>(ctx: UriSchemeContext<'_, R>, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    // the page's origin differs from the scheme's, so every answer (also the preflight) carries CORS headers
    let cors = |b: tauri::http::response::Builder| {
        // the page is cross-origin isolated (COEP require-corp), so what it loads must allow that
        b.header("cross-origin-resource-policy", "cross-origin")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "range")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "content-range, content-length, accept-ranges",
            )
    };
    let fail = |code: StatusCode| {
        cors(Response::builder().status(code))
            .body(Vec::new())
            .unwrap_or_default()
    };
    if req.method() == tauri::http::Method::OPTIONS {
        return fail(StatusCode::NO_CONTENT);
    }
    let Some(st) = ctx.app_handle().try_state::<AppState>() else {
        return fail(StatusCode::SERVICE_UNAVAILABLE);
    };
    let id = req.uri().path().trim_start_matches('/');
    let Some(path) = st.files.path(id) else {
        return fail(StatusCode::NOT_FOUND);
    };
    let Ok(mut f) = std::fs::File::open(&path) else {
        return fail(StatusCode::NOT_FOUND);
    };
    let Ok(len) = f.metadata().map(|m| m.len()) else {
        return fail(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let (start, end) = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("bytes="))
        .and_then(|v| v.split_once('-'))
        .map(|(a, b)| {
            let start = a.parse::<u64>().unwrap_or(0);
            let end = b.parse::<u64>().map(|e| e + 1).unwrap_or(len);
            (start, end.min(len))
        })
        .unwrap_or((0, len));
    if start >= end.max(1) && len > 0 {
        return fail(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let end = end.min(start + MAX_SLICE);
    let mut buf = vec![0u8; (end - start) as usize];
    if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() {
        return fail(StatusCode::INTERNAL_SERVER_ERROR);
    }
    cors(Response::builder())
        .status(if start == 0 && end == len {
            StatusCode::OK
        } else {
            StatusCode::PARTIAL_CONTENT
        })
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{len}", end.saturating_sub(1)),
        )
        .body(buf)
        .unwrap_or_default()
}
