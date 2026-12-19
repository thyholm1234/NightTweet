//! Golden test: native ONNX scores against the TF.js reference (tests/golden/expected), same rules as
//! tools/convert/validate.py. Audio goes through the native pipeline (WAV reader → dsp::pcm_to_mono →
//! dsp::resample), and its SHA-256 must equal the one the reference recorded, so both sides saw the same windows.
//!
//! Needs models/ (tools/convert/build_models.py) and ONNX Runtime (NATTRAEK_ORT_DYLIB or tools/fetch_ort.py).
//! Without them the test is skipped, unless NATTRAEK_GOLDEN_REQUIRED=1 (CI).
//!
//!     cargo test -p nattraek-core --test golden -- --nocapture
//!     NATTRAEK_GOLDEN_PRECISION=fp16 cargo test -p nattraek-core --features cuda --test golden   # GPU, locally
#![allow(clippy::unwrap_used, clippy::expect_used)]

use nattraek_core::audio::{self, wav};
use nattraek_core::manifest::{Manifest, Precision};
use nattraek_core::model::{Model, SessionOptions};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const CONST_RUN: usize = 2048;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn has_constant_run(w: &[f32]) -> bool {
    let mut n = 0;
    for i in 1..w.len() {
        n = if w[i].to_bits() == w[i - 1].to_bits() { n + 1 } else { 0 };
        if n >= CONST_RUN - 1 {
            return true;
        }
    }
    false
}

fn setup() -> Option<Manifest> {
    let required = std::env::var("NATTRAEK_GOLDEN_REQUIRED").is_ok_and(|v| v == "1");
    let models = std::env::var_os("NATTRAEK_MODELS")
        .map(PathBuf::from)
        .unwrap_or_else(|| root().join("models"));
    let mut dirs = vec![];
    for v in ["cpu", "cuda12", "cuda13"] {
        dirs.push(root().join(".ort").join(v).join("lib"));
    }
    let skip = |why: String| {
        assert!(!required, "golden test required but {why}");
        eprintln!("SKIPPED golden test: {why}");
        None
    };
    if !models.join("manifest.json").exists() {
        return skip(format!("{} has no manifest.json", models.display()));
    }
    if let Err(e) = nattraek_core::runtime::init(&dirs) {
        return skip(e.to_string());
    }
    // CUDA builds: NVIDIA's libraries from an installed GPU pack (`nattraek gpu-pack install`)
    if let Some(pack) = std::env::var_os("NATTRAEK_GPU_PACK") {
        match nattraek_core::gpu_pack::preload(Path::new(&pack)) {
            Ok(true) => eprintln!("GPU pack loaded from {}", Path::new(&pack).display()),
            Ok(false) => eprintln!("no GPU pack in {}", Path::new(&pack).display()),
            Err(e) => panic!("{e}"),
        }
    }
    Some(Manifest::load(&models).unwrap())
}

#[allow(clippy::vec_init_then_push)]
fn options() -> SessionOptions {
    let precision = match std::env::var("NATTRAEK_GOLDEN_PRECISION").as_deref() {
        Ok("fp16") => Precision::Fp16,
        _ => Precision::Fp32,
    };
    #[allow(unused_mut)]
    let mut eps = Vec::new();
    #[cfg(feature = "cuda")]
    eps.push(ort::ep::CUDA::default().with_device_id(0).build().error_on_failure());
    SessionOptions {
        precision,
        intra_threads: 4,
        execution_providers: eps,
    }
}

fn tolerance(p: &Precision) -> f32 {
    match p {
        Precision::Fp32 => 1e-3,
        Precision::Fp16 => 2e-2,
    }
}

fn check_classifier(manifest: &Manifest, id: &str) -> Result<String, String> {
    let opts = options();
    let tol = tolerance(&opts.precision);
    let mut model = Model::open(manifest, id, &opts)
        .map_err(|e| e.to_string())?
        .with_embeddings(true);
    let reference: Value = serde_json::from_str(
        &std::fs::read_to_string(root().join(format!("tests/golden/expected/{id}.json"))).unwrap(),
    )
    .unwrap();
    let sr = model.entry.sample_rate;
    let n_win = model.entry.window_samples;
    let loose = id.starts_with("birdnet") || id.starts_with("frognet"); // BirdNET's mel layer
    let full: Vec<&Value> = reference["full"].as_array().unwrap().iter().collect();
    let (mut total, mut agree, mut n_const) = (0usize, 0usize, 0usize);
    let (mut max_d, mut const_d) = (0f32, 0f32);
    let mut worst = String::new();
    for (clip, c) in reference["clips"].as_object().unwrap() {
        let (mono, rate) = wav::read_mono_file(&root().join("tests/golden/clips").join(clip)).unwrap();
        let resampled = nattraek_dsp::resample(&mono, rate as f32, sr as f32);
        let audio_ref = if rate == sr { &mono } else { &resampled };
        let bytes: Vec<u8> = audio_ref.iter().flat_map(|v| v.to_le_bytes()).collect();
        let sha = hex::encode(Sha256::digest(&bytes));
        if sha != c["audio_sha256"].as_str().unwrap() {
            return Err(format!("{clip}: native audio differs from the reference's"));
        }
        let wins = c["windows"].as_u64().unwrap() as usize;
        assert_eq!(
            wins,
            audio::window_count(audio_ref.len(), n_win, n_win),
            "{clip}: window count"
        );
        let mut x = vec![0f32; wins * n_win];
        for (i, w) in x.chunks_mut(n_win).enumerate() {
            audio::fill_window(audio_ref, i, n_win, w);
        }
        let out = model.run(&x, wins).map_err(|e| e.to_string())?;
        for (w, top) in c["top10"].as_array().unwrap().iter().enumerate() {
            let top: Vec<(usize, f32)> = top
                .as_array()
                .unwrap()
                .iter()
                .map(|p| (p[0].as_u64().unwrap() as usize, p[1].as_f64().unwrap() as f32))
                .collect();
            let row = &out.scores[w * out.classes..(w + 1) * out.classes];
            let best = row
                .iter()
                .enumerate()
                .fold((0, f32::MIN), |a, (i, &v)| if v > a.1 { (i, v) } else { a })
                .0;
            let constant = loose && has_constant_run(&x[w * n_win..(w + 1) * n_win]);
            let t = if constant { 2e-2 } else { tol };
            total += 1;
            agree += usize::from(best == top[0].0 || top[1..].iter().any(|&(c, p)| c == best && top[0].1 - p < t));
            let d = top.iter().map(|&(c, p)| (row[c] - p).abs()).fold(0f32, f32::max);
            if constant {
                n_const += 1;
                const_d = const_d.max(d);
                continue;
            }
            if d > max_d {
                max_d = d;
                worst = format!("{clip} w{w}");
            }
            for f in &full {
                if f["clip"] == clip.as_str() && f["window"].as_u64() == Some(w as u64) {
                    for (i, v) in f["scores"].as_array().unwrap().iter().enumerate() {
                        let d = (row[i] - v.as_f64().unwrap() as f32).abs();
                        if d > max_d {
                            max_d = d;
                            worst = format!("{clip} w{w} full vector");
                        }
                    }
                    if let (Some(emb), true) = (f["embedding"].as_array(), out.dim > 0) {
                        let e = &out.embeddings[w * out.dim..(w + 1) * out.dim];
                        for (i, v) in emb.iter().enumerate() {
                            let d = (e[i] - v.as_f64().unwrap() as f32).abs();
                            if d > max_d {
                                max_d = d;
                                worst = format!("{clip} w{w} embedding");
                            }
                        }
                    }
                }
            }
        }
    }
    let rate = agree as f64 / total.max(1) as f64;
    let msg = format!(
        "{id}: top-1 {agree}/{total}, max |Δ| {max_d:.2e} (≤ {tol}) at {worst}; {n_const} constant windows max |Δ| {const_d:.2e}"
    );
    if rate >= 0.995 && max_d <= tol && const_d <= 2e-2 {
        Ok(msg)
    } else {
        Err(msg)
    }
}

fn check_geo(manifest: &Manifest) -> Result<String, String> {
    let opts = SessionOptions::default(); // the geomodel always runs on the CPU, in FP32
    let mut model = Model::open(manifest, "birdnet-geo-v2.4", &opts).map_err(|e| e.to_string())?;
    let reference: Value = serde_json::from_str(
        &std::fs::read_to_string(root().join("tests/golden/expected/birdnet-geo-v2.4.json")).unwrap(),
    )
    .unwrap();
    let inputs: Vec<f32> = reference["inputs"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|r| r.as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32))
        .collect();
    let n = inputs.len() / 3;
    let out = model.run(&inputs, n).map_err(|e| e.to_string())?;
    let mut max_d = 0f32;
    for (i, row) in reference["scores"].as_array().unwrap().iter().enumerate() {
        for (c, v) in row.as_array().unwrap().iter().enumerate() {
            max_d = max_d.max((out.scores[i * out.classes + c] - v.as_f64().unwrap() as f32).abs());
        }
    }
    let msg = format!("birdnet-geo-v2.4: {n} inputs, max |Δ| {max_d:.2e} (≤ 1e-3)");
    if max_d <= 1e-3 {
        Ok(msg)
    } else {
        Err(msg)
    }
}

#[test]
fn golden() {
    let Some(manifest) = setup() else { return };
    let mut failed = vec![];
    for id in [
        "birdnet-v2.4",
        "chirpity-nocmig-2024-12",
        "chirpity-nocmig-2023-05",
        "frognet-v1.0.2",
        "nighthawk-v0.3.1",
    ] {
        match check_classifier(&manifest, id) {
            Ok(m) => eprintln!("PASS {m}"),
            Err(m) => {
                eprintln!("FAIL {m}");
                failed.push(m);
            }
        }
    }
    match check_geo(&manifest) {
        Ok(m) => eprintln!("PASS {m}"),
        Err(m) => failed.push(m),
    }
    assert!(failed.is_empty(), "{failed:#?}");
}
