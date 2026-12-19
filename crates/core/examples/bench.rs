//! Quick benchmark until `nattraek bench` exists (phase 3):
//!     cargo run -p nattraek-core --release --example bench -- [model] [seconds] [cpu|auto|gpu] [audio file]
//! With a file, the whole pipeline (decode → resample → inference) is timed on it instead.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use nattraek_core::{CancellationToken, Engine, EngineConfig, ProviderMode, Settings};
use std::path::{Path, PathBuf};

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let model = a.first().cloned().unwrap_or_else(|| "birdnet-v2.4".into());
    let seconds: f64 = a.get(1).and_then(|s| s.parse().ok()).unwrap_or(600.0);
    let provider = match a.get(2).map(String::as_str) {
        Some("gpu") => ProviderMode::Gpu,
        Some("auto") => ProviderMode::Auto,
        _ => ProviderMode::Cpu,
    };
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let dirs: Vec<PathBuf> = ["cuda12", "cuda13", "cpu"]
        .iter()
        .map(|v| root.join(".ort").join(v).join("lib"))
        .collect();
    let e = Engine::new(EngineConfig {
        gpu_pack_dir: None,
        download_dir: std::env::var_os("NATTRAEK_DOWNLOADS").map(Into::into),
        model_dir: root.join("models"),
        runtime_dirs: dirs,
        cache_dir: Some(std::env::temp_dir().join("nattraek-bench")),
        settings: Settings {
            provider,
            ..Settings::default()
        },
    });
    let st = e.status();
    println!(
        "{} | {} | {} cores ({} physical) | {}",
        st.provider, st.device, st.cores, st.physical_cores, st.message
    );
    if let Some(f) = a.get(3) {
        let e = std::sync::Arc::new(e);
        let req = nattraek_core::AnalyseRequest {
            source: nattraek_core::Source::Path(f.into()),
            model: model.clone(),
            from: None,
            to: None,
            overlap: 0.0,
            threshold: 0.1,
            top_k: 5,
            band: None,
            geo: None,
            embeddings: false,
        };
        let id = e.analyse(req, f.into(), std::sync::Arc::new(|_| {})).unwrap();
        loop {
            let r = e.result(&id).unwrap();
            if r.status != nattraek_core::JobStatus::Running {
                println!("{:?}: {:?} {:?}", r.status, r.stats, r.error);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    println!(
        "{:<28} {:>5} {:>6} {:>9} {:>12} {:>9} {:>8}",
        "provider", "prec", "batch", "sessions", "× realtime", "1st ms", "RSS MB"
    );
    e.benchmark(
        &model,
        seconds,
        &[16, 32, 64, 128, 256],
        &CancellationToken::new(),
        &|r| {
            println!(
                "{:<28} {:>5} {:>6} {:>9} {:>12.0} {:>9.0} {:>8.0}",
                r.provider, r.precision, r.batch, r.sessions, r.x_realtime, r.first_result_ms, r.max_rss_mb
            )
        },
    )
    .unwrap();
}
