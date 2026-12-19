//! The whole native pipeline (Engine: decode → resample → windows → BatchScheduler → top-K) against the TF.js
//! reference: for every golden clip and model, each reference top-10 entry ≥ 0.05 must come out of the engine as a
//! detection with the same class, at the same time, within the golden tolerance. Skipped like the golden test.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use nattraek_core::{AnalyseRequest, Engine, EngineConfig, JobEvent, JobStatus, Settings, Source};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn engine() -> Option<Arc<Engine>> {
    let required = std::env::var("NATTRAEK_GOLDEN_REQUIRED").is_ok_and(|v| v == "1");
    let dirs: Vec<PathBuf> = ["cpu", "cuda12", "cuda13"]
        .iter()
        .map(|v| root().join(".ort").join(v).join("lib"))
        .collect();
    let e = Engine::new(EngineConfig {
        gpu_pack_dir: None,
        download_dir: std::env::var_os("NATTRAEK_DOWNLOADS").map(Into::into),
        model_dir: root().join("models"),
        runtime_dirs: dirs,
        cache_dir: None,
        settings: Settings {
            gpu_batch: 32,
            cpu_batch: 8,
            ..Settings::default()
        },
    });
    if !e.available() {
        assert!(!required, "engine required but unavailable");
        eprintln!("SKIPPED engine test: {}", e.status().message);
        return None;
    }
    Some(Arc::new(e))
}

fn wait(e: &Engine, id: &str) -> nattraek_core::JobResult {
    for _ in 0..6000 {
        let r = e.result(id).unwrap();
        if r.status != JobStatus::Running {
            return r;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("job {id} did not finish");
}

#[test]
fn engine_matches_reference() {
    let Some(e) = engine() else { return };
    let status = e.status();
    eprintln!("provider: {} ({})", status.provider, status.device);
    for model in ["birdnet-v2.4", "chirpity-nocmig-2024-12"] {
        let exp: Value = serde_json::from_str(
            &std::fs::read_to_string(root().join(format!("tests/golden/expected/{model}.json"))).unwrap(),
        )
        .unwrap();
        let tol = if status.provider == "CPUExecutionProvider" {
            6e-3
        } else {
            2.5e-2
        };
        let mut checked = 0;
        for (clip, c) in exp["clips"].as_object().unwrap() {
            let events = Arc::new(Mutex::new(Vec::new()));
            let ev = Arc::clone(&events);
            let req = AnalyseRequest {
                source: Source::Path(clip.into()),
                model: model.into(),
                from: None,
                to: None,
                overlap: 0.0,
                threshold: 0.01,
                top_k: 10,
                band: None,
                geo: None,
                embeddings: false,
            };
            let id = e
                .analyse(
                    req,
                    root().join("tests/golden/clips").join(clip),
                    Arc::new(move |x| ev.lock().unwrap().push(x)),
                )
                .unwrap();
            let r = wait(&e, &id);
            assert_eq!(r.status, JobStatus::Finished, "{clip}: {:?}", r.error);
            let evs = events.lock().unwrap();
            assert!(matches!(evs.first(), Some(JobEvent::Started { .. })));
            assert!(matches!(evs.last(), Some(JobEvent::Finished { .. })));
            let streamed: usize = evs
                .iter()
                .map(|x| match x {
                    JobEvent::Detections { items } => items.len(),
                    _ => 0,
                })
                .sum();
            assert_eq!(streamed, r.detections.len(), "{clip}: streamed detections");
            assert_eq!(r.stats.windows, c["windows"].as_u64().unwrap(), "{clip}: windows");
            let step = exp["window_samples"].as_f64().unwrap() / exp["sample_rate"].as_f64().unwrap();
            for (w, top) in c["top10"].as_array().unwrap().iter().enumerate() {
                for pair in top.as_array().unwrap() {
                    let (k, p) = (pair[0].as_u64().unwrap() as usize, pair[1].as_f64().unwrap() as f32);
                    if p < 0.05 {
                        continue;
                    }
                    let t = (w as f64 * step * 1000.0).round() / 1000.0;
                    let d = r
                        .detections
                        .iter()
                        .find(|d| d.class == k && (d.t_start - t).abs() < 1e-3)
                        .unwrap_or_else(|| panic!("{model} {clip} w{w}: class {k} ({p}) missing"));
                    assert!(
                        (d.confidence - p).abs() <= tol,
                        "{model} {clip} w{w} class {k}: {} vs {p}",
                        d.confidence
                    );
                    checked += 1;
                }
            }
        }
        eprintln!("{model}: {checked} reference detections found");
        assert!(checked > 10);
    }
}

#[test]
fn cancel_and_errors() {
    let Some(e) = engine() else { return };
    let req = |m: &str| AnalyseRequest {
        source: Source::Path("x".into()),
        model: m.into(),
        from: None,
        to: None,
        overlap: 0.0,
        threshold: 0.1,
        top_k: 3,
        band: None,
        geo: None,
        embeddings: false,
    };
    let sink: nattraek_core::Sink = Arc::new(|_| {});
    // unknown model: refused at once with a stable code
    let err = e
        .analyse(req("nope"), PathBuf::from("x"), Arc::clone(&sink))
        .unwrap_err();
    assert_eq!(err.code(), "model_missing");
    // unreadable file: the job fails
    let id = e
        .analyse(req("birdnet-v2.4"), root().join("Cargo.toml"), Arc::clone(&sink))
        .unwrap();
    let r = wait(&e, &id);
    assert_eq!(r.status, JobStatus::Failed);
    // cancelling right away
    let id = e
        .analyse(
            req("birdnet-v2.4"),
            root().join("tests/golden/clips/noise01_wind.wav"),
            Arc::clone(&sink),
        )
        .unwrap();
    e.cancel(&id);
    let r = wait(&e, &id);
    assert!(matches!(r.status, JobStatus::Cancelled | JobStatus::Finished));
}

#[test]
fn geo_and_overlap() {
    let Some(e) = engine() else { return };
    let scores = e.geo_scores(None, 55.7, 12.6, 40).unwrap();
    let redwing = scores.iter().find(|(l, _)| l.sci == "Turdus iliacus").unwrap().1;
    let toucan = scores.iter().find(|(l, _)| l.sci == "Ramphastos toco").unwrap().1;
    assert!(
        redwing > 0.1 && toucan < 0.01,
        "geo: redwing {redwing}, toucan {toucan}"
    );
    let req = AnalyseRequest {
        source: Source::Path("x".into()),
        model: "birdnet-v2.4".into(),
        from: Some(1.0),
        to: Some(8.0),
        overlap: 1.5,
        threshold: 0.01,
        top_k: 5,
        band: Some((1000.0, 10000.0)),
        geo: Some(nattraek_core::GeoFilter {
            lat: 55.7,
            lon: 12.6,
            week: 40,
            threshold: 0.03,
            model: None,
        }),
        embeddings: true,
    };
    let id = e
        .analyse(
            req,
            root().join("tests/golden/clips/bird01_iliacus.wav"),
            Arc::new(|_| {}),
        )
        .unwrap();
    let r = wait(&e, &id);
    assert_eq!(r.status, JobStatus::Finished, "{:?}", r.error);
    // 7 s, 3 s windows, 1.5 s step: windows at 1, 2.5, 4, 5.5 (the last zero-padded) → 4
    assert_eq!(r.stats.windows, 4);
    assert!(r.detections.iter().all(|d| d.t_start >= 1.0 && d.t_start <= 5.5));
    let emb = r.embeddings.unwrap();
    assert_eq!(emb.dim, 1024);
    assert_eq!(emb.data.len(), 4 * 1024);
}

/// The downloadable models (downloads.rs), when NATTRAEK_DOWNLOADS points at a folder where they are installed
/// (`nattraek models install birdnet-v3.0` and `perch-v2`). They are too large for CI.
#[test]
fn downloaded_models() {
    let Some(dir) = std::env::var_os("NATTRAEK_DOWNLOADS") else {
        eprintln!("SKIPPED downloaded models: NATTRAEK_DOWNLOADS not set");
        return;
    };
    let Some(e) = engine() else { return };
    let ids: Vec<String> = e.models().into_iter().map(|m| m.id).collect();
    for id in ["birdnet-v3.0", "perch-v2", "birdnet-geo-v4.1"] {
        assert!(ids.iter().any(|x| x == id), "{id} not installed in {dir:?}");
    }
    for week in [40, -1] {
        let s = e.geo_scores(Some("birdnet-geo-v4.1"), 55.7, 12.6, week).unwrap();
        assert_eq!(s.len(), 17_612);
        let get = |sci: &str| s.iter().find(|(l, _)| l.sci == sci).map(|x| x.1).unwrap_or(-1.0);
        let (redwing, toucan) = (get("Turdus iliacus"), get("Ramphastos toco"));
        assert!(
            redwing > 0.1 && (0.0..0.05).contains(&toucan),
            "week {week}: redwing {redwing}, toucan {toucan}"
        );
    }
    for (model, clip, sci) in [
        ("birdnet-v3.0", "bird07_apricaria.wav", "Pluvialis apricaria"),
        ("perch-v2", "bird10_arquata.wav", "Numenius arquata"),
        ("birdnet-v3.0", "bird09_cinerea.wav", "Ardea cinerea"),
        ("perch-v2", "bird06_hypoleucos.wav", "Actitis hypoleucos"),
    ] {
        let req = AnalyseRequest {
            source: Source::Path("x".into()),
            model: model.into(),
            from: None,
            to: None,
            overlap: 0.0,
            threshold: 0.2,
            top_k: 3,
            band: None,
            geo: Some(nattraek_core::GeoFilter {
                lat: 55.7,
                lon: 12.6,
                week: 16,
                threshold: 0.01,
                model: None,
            }),
            embeddings: false,
        };
        let path = root().join("tests/golden/clips").join(clip);
        let id = e.analyse(req, path, Arc::new(|_| {})).unwrap();
        let r = wait(&e, &id);
        let best = r
            .detections
            .iter()
            .max_by(|a, b| a.confidence.total_cmp(&b.confidence))
            .map(|d| (d.species.clone(), d.confidence));
        assert_eq!(
            best.as_ref().map(|b| b.0.as_str()),
            Some(sci),
            "{model} on {clip}: {best:?}"
        );
    }
}
