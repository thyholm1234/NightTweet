//! The server end to end: a real listener on a free port, real HTTP and WebSocket clients.
//! Security tests need no models; the analysis test runs when models/ and ONNX Runtime are there (like the golden
//! test: skipped unless NATTRAEK_GOLDEN_REQUIRED=1).
#![allow(clippy::unwrap_used, clippy::expect_used)]

use futures_util::StreamExt;
use nattraek_core::{Engine, EngineConfig, Settings};
use nattraek_server::{build_state, create_user, serve_on, ServerConfig};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

struct Srv {
    base: String,
    host: String,
    admin: String,
    alice: String,
    bob: String,
    root: PathBuf,
    outside: PathBuf,
    engine: bool,
    eng: Arc<Engine>,
    dir: tempfile::TempDir,
}

async fn start(max_upload: u64) -> Srv {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("recordings");
    let outside = dir.path().join("secret");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::copy(
        repo().join("tests/golden/clips/bird01_iliacus.wav"),
        root.join("bird.wav"),
    )
    .unwrap();
    std::fs::copy(
        repo().join("tests/golden/clips/bird01_iliacus.wav"),
        outside.join("secret.wav"),
    )
    .unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
    let dirs: Vec<PathBuf> = ["cpu", "cuda12", "cuda13"]
        .iter()
        .map(|v| repo().join(".ort").join(v).join("lib"))
        .collect();
    let engine = Arc::new(Engine::new(EngineConfig {
        gpu_pack_dir: None,
        download_dir: None,
        model_dir: repo().join("models"),
        runtime_dirs: dirs,
        cache_dir: None,
        settings: Settings {
            provider: nattraek_core::ProviderMode::Cpu,
            ..Settings::default()
        },
    }));
    let has_engine = engine.available();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.bind = "127.0.0.1:0".parse().unwrap();
    cfg.roots = vec![root.clone()];
    cfg.max_upload = max_upload;
    let state = build_state(Arc::clone(&engine), cfg).unwrap();
    let admin = create_user(&state.db, "admin", true).unwrap();
    let alice = create_user(&state.db, "alice", false).unwrap();
    let bob = create_user(&state.db, "bob", false).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(serve_on(state, listener, std::future::pending()));
    Srv {
        base: format!("http://{addr}"),
        host: addr.to_string(),
        admin,
        alice,
        bob,
        root,
        outside,
        engine: has_engine,
        eng: engine,
        dir,
    }
}

fn client() -> Client {
    Client::builder()
        .cookie_store(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

/// A logged-in client, its CSRF value and the raw cookie (for WebSocket clients).
async fn login(s: &Srv, token: &str) -> (Client, String, String) {
    let c = client();
    let r = c
        .post(format!("{}/api/login", s.base))
        .json(&json!({"token": token}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let cookie = r.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let v: Value = r.json().await.unwrap();
    (c, v["csrf"].as_str().unwrap().to_string(), cookie)
}

fn wav_bytes(secs: usize) -> Vec<u8> {
    let n = 8000 * secs;
    let mut v = Vec::new();
    v.extend_from_slice(b"RIFF");
    v.extend_from_slice(&((36 + n * 2) as u32).to_le_bytes());
    v.extend_from_slice(b"WAVEfmt ");
    v.extend_from_slice(&16u32.to_le_bytes());
    v.extend_from_slice(&[1, 0, 1, 0]);
    v.extend_from_slice(&8000u32.to_le_bytes());
    v.extend_from_slice(&16000u32.to_le_bytes());
    v.extend_from_slice(&[2, 0, 16, 0]);
    v.extend_from_slice(b"data");
    v.extend_from_slice(&((n * 2) as u32).to_le_bytes());
    for i in 0..n {
        v.extend_from_slice(&(((i as f32 * 0.3).sin() * 8000.0) as i16).to_le_bytes());
    }
    v
}

#[tokio::test]
async fn headers_and_anonymous_access() {
    let s = start(1 << 20).await;
    let c = client();
    let r = c.get(format!("{}/healthz", s.base)).send().await.unwrap();
    assert!(r.text().await.unwrap().starts_with("ok "));
    let r = c.get(format!("{}/api/session", s.base)).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    let h = r.headers().clone();
    assert_eq!(h["cross-origin-opener-policy"], "same-origin");
    assert_eq!(h["cross-origin-embedder-policy"], "require-corp");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(h["referrer-policy"], "no-referrer");
    let csp = h["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("object-src 'none'") && csp.contains(&format!("ws://{}", s.host)));
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["server"], true);
    for path in [
        "/api/engine",
        "/api/models",
        "/api/jobs",
        "/api/files",
        "/api/users",
        "/api/settings",
    ] {
        let r = c.get(format!("{}{path}", s.base)).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
    let r = c.get(format!("{}/api/nothing", s.base)).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn login_rate_limit() {
    let s = start(1 << 20).await;
    let c = client();
    let mut codes = Vec::new();
    for _ in 0..7 {
        codes.push(
            c.post(format!("{}/api/login", s.base))
                .json(&json!({"token": "1.wrong"}))
                .send()
                .await
                .unwrap()
                .status(),
        );
    }
    assert!(codes[..5].iter().all(|c| *c == StatusCode::UNAUTHORIZED), "{codes:?}");
    assert!(
        codes[5..].iter().all(|c| *c == StatusCode::TOO_MANY_REQUESTS),
        "{codes:?}"
    );
}

#[tokio::test]
async fn cookie_session_and_csrf() {
    let s = start(1 << 20).await;
    let c = client();
    let r = c
        .post(format!("{}/api/login", s.base))
        .json(&json!({"token": s.alice}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let cookie = r.headers()["set-cookie"].to_str().unwrap().to_string();
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict") && cookie.contains("Path=/"));
    let v: Value = r.json().await.unwrap();
    let csrf = v["csrf"].as_str().unwrap().to_string();
    assert_eq!(v["user"]["name"], "alice");
    assert_eq!(
        c.get(format!("{}/api/session", s.base)).send().await.unwrap().status(),
        StatusCode::OK
    );
    let url = format!("{}/api/logout", s.base);
    assert_eq!(c.post(&url).send().await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(
        c.post(&url)
            .header("x-nattraek-csrf", "wrong")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let r = c
        .post(&url)
        .header("x-nattraek-csrf", &csrf)
        .header("origin", "http://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::FORBIDDEN);
    let r = c
        .post(&url)
        .header("x-nattraek-csrf", &csrf)
        .header("origin", format!("http://{}", s.host))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        c.get(format!("{}/api/session", s.base)).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn bearer_tokens_and_roles() {
    let s = start(1 << 20).await;
    let c = Client::new();
    let get = |tok: &str, p: &str| c.get(format!("{}{p}", s.base)).bearer_auth(tok).send();
    assert_eq!(get(&s.alice, "/api/models").await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        get("1.nope", "/api/models").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get("garbage", "/api/models").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get(&s.alice, "/api/users").await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get(&s.alice, "/api/settings").await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(get(&s.admin, "/api/users").await.unwrap().status(), StatusCode::OK);
    let r = c
        .post(format!("{}/api/users", s.base))
        .bearer_auth(&s.admin)
        .json(&json!({"name": "carol"}))
        .send()
        .await
        .unwrap();
    let tok = r.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string();
    assert_eq!(get(&tok, "/api/models").await.unwrap().status(), StatusCode::OK);
    let users: Value = get(&s.admin, "/api/users").await.unwrap().json().await.unwrap();
    let id = users.as_array().unwrap().iter().find(|u| u["name"] == "carol").unwrap()["id"]
        .as_i64()
        .unwrap();
    let r = c
        .post(format!("{}/api/users/{id}/token", s.base))
        .bearer_auth(&s.admin)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(
        get(&tok, "/api/models").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn paths_stay_inside_the_roots() {
    let s = start(1 << 20).await;
    let c = Client::new();
    let job = |p: String| {
        c.post(format!("{}/api/jobs", s.base))
            .bearer_auth(&s.alice)
            .json(&json!({"source": {"kind": "path", "id": p}, "model": "birdnet-v2.4"}))
            .send()
    };
    let root = s.root.display().to_string();
    for bad in [
        "/etc/passwd".to_string(),
        format!("{root}/../secret/secret.wav"),
        format!("{root}/link/secret.wav"),
        s.outside.join("secret.wav").display().to_string(),
        "relative/../../etc/passwd".to_string(),
        "/nonexistent/file.wav".to_string(),
    ] {
        let r = job(bad.clone()).await.unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN, "{bad}");
    }
    let r = job(format!("{root}/bird.wav")).await.unwrap();
    assert!(
        r.status() == StatusCode::CREATED || (!s.engine && r.status() == StatusCode::SERVICE_UNAVAILABLE),
        "{}",
        r.status()
    );
    assert_eq!(
        job(format!("{root}/gone.wav")).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let r = c
        .post(format!("{}/api/jobs", s.base))
        .bearer_auth(&s.alice)
        .json(&json!({"source": {"kind": "file", "id": "f1"}, "model": "birdnet-v2.4"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::FORBIDDEN);
    let list = |dir: &str| {
        c.get(format!("{}/api/files", s.base))
            .query(&[("dir", dir)])
            .bearer_auth(&s.alice)
            .send()
    };
    let names: Vec<String> = list(&root)
        .await
        .unwrap()
        .json::<Vec<Value>>()
        .await
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["bird.wav"]);
    assert_eq!(
        list(&format!("{root}/..")).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(list("/etc").await.unwrap().status(), StatusCode::FORBIDDEN);
    let roots: Vec<Value> = c
        .get(format!("{}/api/files", s.base))
        .bearer_auth(&s.alice)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(roots.len(), 1);
}

#[tokio::test]
async fn uploads_are_checked_limited_and_private() {
    let s = start(200_000).await;
    let c = Client::new();
    let up = |tok: &str, name: &str, body: Vec<u8>| {
        c.post(format!("{}/api/uploads", s.base))
            .query(&[("name", name)])
            .bearer_auth(tok)
            .body(body)
            .send()
    };
    let r = up(&s.alice, "notes.txt", b"hello world, this is no audio".to_vec())
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(r.json::<Value>().await.unwrap()["code"], "unsupported_format");
    assert_eq!(
        up(&s.alice, "a.wav", Vec::new()).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let r = up(&s.alice, "big.wav", wav_bytes(30)).await.unwrap();
    assert_eq!(r.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let r = up(&s.alice, "../../etc/evil.wav", wav_bytes(2)).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["name"], "evil.wav");
    let id = v["id"].as_str().unwrap().to_string();
    let job = |tok: &str, id: &str| {
        c.post(format!("{}/api/jobs", s.base))
            .bearer_auth(tok)
            .json(&json!({"source": {"kind": "upload", "id": id}, "model": "birdnet-v2.4"}))
            .send()
    };
    assert_eq!(job(&s.bob, &id).await.unwrap().status(), StatusCode::FORBIDDEN);
    let ok = job(&s.alice, &id).await.unwrap().status();
    assert!(
        ok == StatusCode::CREATED || (!s.engine && ok == StatusCode::SERVICE_UNAVAILABLE),
        "{ok}"
    );
    assert_eq!(job(&s.alice, "../../x").await.unwrap().status(), StatusCode::NOT_FOUND);
    let names: Vec<String> = std::fs::read_dir(s.dir.path().join("data/uploads"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names.len(), 1, "{names:?}");
    assert!(names[0].ends_with(".wav") && !names[0].contains("evil"));
}

#[tokio::test]
async fn job_lifecycle_isolation_and_streaming() {
    let s = start(1 << 20).await;
    if !s.engine {
        assert!(
            std::env::var("NATTRAEK_GOLDEN_REQUIRED").map_or(true, |v| v != "1"),
            "engine required but unavailable"
        );
        eprintln!("SKIPPED: no models/ONNX Runtime");
        return;
    }
    let (alice, csrf, cookie) = login(&s, &s.alice).await;
    let r = alice
        .post(format!("{}/api/jobs", s.base))
        .header("x-nattraek-csrf", &csrf)
        .json(
            &json!({"source": {"kind": "path", "id": s.root.join("bird.wav")}, "model": "birdnet-v2.4",
                      "threshold": 0.05, "top_k": 3, "embeddings": true}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::CREATED);
    let id = r.json::<Value>().await.unwrap()["job_id"].as_str().unwrap().to_string();

    let ws_url = format!("ws://{}/api/jobs/{id}/events", s.host);
    let mut req = ws_url.clone().into_client_request().unwrap();
    req.headers_mut().insert("cookie", cookie.parse().unwrap());
    req.headers_mut()
        .insert("origin", "http://evil.example".parse().unwrap());
    assert!(
        tokio_tungstenite::connect_async(req).await.is_err(),
        "cross-origin WebSocket must be refused"
    );
    let mut req = ws_url.into_client_request().unwrap();
    req.headers_mut().insert("cookie", cookie.parse().unwrap());
    req.headers_mut()
        .insert("origin", format!("http://{}", s.host).parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let mut types = Vec::new();
    let mut dets = 0;
    while let Some(m) = ws.next().await {
        let Ok(tokio_tungstenite::tungstenite::Message::Text(t)) = m else {
            continue;
        };
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["type"] == "detections" {
            dets += v["items"].as_array().unwrap().len();
        }
        types.push(v["type"].as_str().unwrap().to_string());
    }
    assert_eq!(types.first().map(String::as_str), Some("started"), "{types:?}");
    assert_eq!(types.last().map(String::as_str), Some("finished"), "{types:?}");
    assert!(dets > 0);

    let g = |p: String| alice.get(format!("{}{p}", s.base)).send();
    let v: Value = g(format!("/api/jobs/{id}")).await.unwrap().json().await.unwrap();
    assert_eq!(v["status"], "finished");
    assert_eq!(v["detections"].as_array().unwrap().len(), dets);
    let list: Vec<Value> = g("/api/jobs".into()).await.unwrap().json().await.unwrap();
    assert_eq!(list.len(), 1);
    let wav = g(format!("/api/jobs/{id}/audio?from=1&to=3")).await.unwrap();
    assert_eq!(wav.headers()["content-type"], "audio/wav");
    let wav = wav.bytes().await.unwrap();
    assert_eq!(&wav[..4], b"RIFF");
    let sr = u32::from_le_bytes(wav[24..28].try_into().unwrap()) as usize;
    assert_eq!(wav.len(), 44 + 2 * sr * 2);
    let png = g(format!("/api/jobs/{id}/spectrogram?from=0&to=3&cols=200&rows=64"))
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(
        g(format!("/api/jobs/{id}/audio?from=0&to=100000"))
            .await
            .unwrap()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        g(format!("/api/jobs/{id}/audio?from=5&to=1")).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let emb = g(format!("/api/jobs/{id}/embeddings"))
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(u32::from_le_bytes(emb[..4].try_into().unwrap()), 1024);

    // another user sees nothing of it; the admin sees everything
    let (bob, _, _) = login(&s, &s.bob).await;
    for p in [
        format!("/api/jobs/{id}"),
        format!("/api/jobs/{id}/audio"),
        format!("/api/jobs/{id}/embeddings"),
    ] {
        assert_eq!(
            bob.get(format!("{}{p}", s.base)).send().await.unwrap().status(),
            StatusCode::NOT_FOUND,
            "{p}"
        );
    }
    assert!(bob
        .get(format!("{}/api/jobs", s.base))
        .send()
        .await
        .unwrap()
        .json::<Vec<Value>>()
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        Client::new()
            .get(format!("{}/api/jobs/{id}", s.base))
            .bearer_auth(&s.admin)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let url = format!("{}/api/jobs/{id}", s.base);
    assert_eq!(alice.delete(&url).send().await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(
        alice
            .delete(&url)
            .header("x-nattraek-csrf", &csrf)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    // close the ONNX Runtime sessions before the test binary exits: their worker threads and thread pools were still
    // alive during ONNX Runtime's own teardown at exit, which crashed the process now and then (SIGSEGV after all tests
    // had passed). New settings drop the open sessions; their threads end when the scheduler's queue closes.
    s.eng.cancel_all();
    s.eng.set_settings(s.eng.settings());
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
}

#[tokio::test]
async fn synced_data_is_private_newest_wins_and_deletes() {
    let s = start(1 << 20).await;
    let c = Client::new();
    let push = |tok: &str, docs: Value| {
        c.post(format!("{}/api/data", s.base))
            .bearer_auth(tok)
            .json(&json!({ "docs": docs }))
            .send()
    };
    let pull = |tok: &str, since: i64| {
        c.get(format!("{}/api/data?since={since}", s.base))
            .bearer_auth(tok)
            .send()
    };
    // alice stores a project and a recording
    let r = push(
        &s.alice,
        json!([
            {"kind": "project", "id": "p1", "body": {"id": "p1", "name": "Hjem"}, "updated": 10},
            {"kind": "rec", "id": "night.wav|1", "body": {"name": "night.wav", "dets": [1, 2]}, "updated": 10}
        ]),
    )
    .await
    .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let all: Value = pull(&s.alice, 0).await.unwrap().json().await.unwrap();
    assert_eq!(all["docs"].as_array().unwrap().len(), 2);
    let seq = all["seq"].as_i64().unwrap();
    // bob sees nothing of it
    let b: Value = pull(&s.bob, 0).await.unwrap().json().await.unwrap();
    assert_eq!(b["docs"].as_array().unwrap().len(), 0);
    // an older write loses, a newer one wins and shows up after the cursor
    push(
        &s.alice,
        json!([{"kind": "project", "id": "p1", "body": {"name": "Gammel"}, "updated": 5}]),
    )
    .await
    .unwrap();
    let none: Value = pull(&s.alice, seq).await.unwrap().json().await.unwrap();
    assert_eq!(none["docs"].as_array().unwrap().len(), 0);
    push(
        &s.alice,
        json!([{"kind": "project", "id": "p1", "body": {"name": "Ny"}, "updated": 20}]),
    )
    .await
    .unwrap();
    let one: Value = pull(&s.alice, seq).await.unwrap().json().await.unwrap();
    assert_eq!(one["docs"][0]["body"]["name"], "Ny");
    // a deletion is a null body
    push(
        &s.alice,
        json!([{"kind": "rec", "id": "night.wav|1", "body": null, "updated": 30}]),
    )
    .await
    .unwrap();
    let del: Value = pull(&s.alice, one["seq"].as_i64().unwrap())
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del["docs"][0]["id"], "night.wav|1");
    assert!(del["docs"][0]["body"].is_null());
    // unknown kinds, no login and a cookie session without CSRF are refused
    let r = push(
        &s.alice,
        json!([{"kind": "audio", "id": "x", "body": {}, "updated": 1}]),
    )
    .await
    .unwrap();
    assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    let r = c.get(format!("{}/api/data", s.base)).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    let (cc, csrf, _) = login(&s, &s.alice).await;
    let r = cc
        .post(format!("{}/api/data", s.base))
        .header("Origin", &s.base)
        .json(&json!({"docs": []}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::FORBIDDEN);
    let r = cc
        .post(format!("{}/api/data", s.base))
        .header("Origin", &s.base)
        .header("X-Nattraek-CSRF", csrf)
        .json(&json!({"docs": []}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    // the session says whether this server analyses
    let me: Value = cc
        .get(format!("{}/api/session", s.base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["engine"].as_bool().unwrap(), s.engine);
}
