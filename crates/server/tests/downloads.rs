//! Downloaded model files for the browser (ADR-024), end to end on a real listener. No models or ONNX Runtime
//! are needed: a fake installed Perch download is enough for the file endpoints.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use nattraek_core::{Engine, EngineConfig, Settings};
use nattraek_server::{build_state, create_user, serve_on, ServerConfig};
use reqwest::{Client, StatusCode};
use std::sync::Arc;

struct Srv {
    base: String,
    user_token: String,
    _dir: tempfile::TempDir,
}

/// A server with no models, and a fake installed Perch download (small files, enough for the file endpoints).
async fn start() -> Srv {
    let dir = tempfile::tempdir().unwrap();
    let dl = dir.path().join("data/models");
    std::fs::create_dir_all(&dl).unwrap();
    std::fs::write(
        dl.join("perch-v2.fp32.onnx"),
        (0..=255u8).cycle().take(4096).collect::<Vec<u8>>(),
    )
    .unwrap();
    std::fs::write(dl.join("perch-v2.labels.txt"), "Turdus philomelos_Song Thrush\n").unwrap();
    std::fs::write(dl.join("perch-v2.installed"), "labels-v2").unwrap();
    let engine = Arc::new(Engine::new(EngineConfig {
        gpu_pack_dir: None,
        download_dir: Some(dl),
        model_dir: dir.path().join("no-models"),
        runtime_dirs: Vec::new(),
        cache_dir: None,
        settings: Settings::default(),
    }));
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.bind = "127.0.0.1:0".parse().unwrap();
    let state = build_state(engine, cfg).unwrap();
    let user_token = create_user(&state.db, "alice", false).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(serve_on(state, listener, std::future::pending()));
    Srv {
        base: format!("http://{addr}"),
        user_token,
        _dir: dir,
    }
}

fn client() -> Client {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

#[tokio::test]
async fn downloaded_model_files_for_signed_in_users() {
    let s = start().await;
    let c = client();
    let auth = format!("Bearer {}", s.user_token);
    let r = c
        .get(format!("{}/api/models/downloads/perch-v2/file", s.base))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    let r = c
        .get(format!("{}/api/models/downloads/perch-v2/file", s.base))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.headers()["content-type"], "application/octet-stream");
    assert_eq!(r.bytes().await.unwrap().len(), 4096);
    // interrupted downloads resume
    let r = c
        .get(format!("{}/api/models/downloads/perch-v2/file", s.base))
        .header("authorization", &auth)
        .header("range", "bytes=4000-")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(r.bytes().await.unwrap().len(), 96);
    let r = c
        .get(format!("{}/api/models/downloads/perch-v2/labels", s.base))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.text().await.unwrap().starts_with("Turdus philomelos_Song Thrush"));
    // not installed, or not a downloadable model
    for id in ["birdnet-v3.0", "../perch-v2", "nope"] {
        let r = c
            .get(format!("{}/api/models/downloads/{id}/file", s.base))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::NOT_FOUND, "{id}");
    }
}
