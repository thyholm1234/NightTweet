//! The native build must give the same output as the browser's dsp.wasm. `vectors.json` was produced by
//! running the original wasm/ build through `tools/dsp-vectors/vectors.mjs --full`.
#![allow(clippy::unwrap_used)]

use nattraek_dsp as dsp;
use serde_json::Value;

/// Same signal as `signal()` in vectors.mjs (computed in f64, stored as f32).
fn signal(n: usize, seed: u32) -> Vec<f32> {
    let mut s = seed.wrapping_mul(2_654_435_761);
    if s == 0 {
        s = 1;
    }
    (0..n)
        .map(|i| {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            let noise = s as f64 / 4_294_967_295.0 - 0.5;
            let i = i as f64;
            ((i * 0.05).sin() * 0.3 + (i * 0.0031 + 1.0).sin() * 0.2 + noise * 0.1) as f32
        })
        .collect()
}

fn vectors() -> Value {
    serde_json::from_str(include_str!("vectors.json")).unwrap()
}

fn f32s(v: &Value) -> Vec<f32> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_f64().unwrap() as f32)
        .collect()
}
fn u8s(v: &Value) -> Vec<u8> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_u64().unwrap() as u8)
        .collect()
}

/// Floats may differ in the last bits where the platform's libm differs (sin/cos/log10).
fn close(name: &str, got: &[f32], want: &[f32]) {
    assert_eq!(got.len(), want.len(), "{name}: length");
    for (i, (a, b)) in got.iter().zip(want).enumerate() {
        assert!((a - b).abs() <= 1e-6 + 1e-6 * b.abs(), "{name}[{i}]: {a} vs {b}");
    }
}
/// 8-bit pixels may round to a neighbouring value for the same reason.
fn close_u8(name: &str, got: &[u8], want: &[u8]) {
    assert_eq!(got.len(), want.len(), "{name}: length");
    let off = got.iter().zip(want).filter(|(a, b)| a != b).count();
    assert!(
        got.iter().zip(want).all(|(a, b)| a.abs_diff(*b) <= 1),
        "{name}: pixel off by more than 1"
    );
    assert!(off * 200 <= got.len(), "{name}: {off} pixels differ");
}

#[test]
fn native_matches_wasm() {
    let v = vectors();
    let sig = signal(48_000, 11);

    for (name, sr, fft, cols, rows, fmin, fmax, lo, hi) in [
        ("spec_wide", 48_000.0, 1024, 64, 48, 0.0, 24_000.0, -120.0, -15.0),
        ("spec_narrow", 48_000.0, 512, 40, 100, 1500.0, 3000.0, -100.0, -20.0),
    ] {
        let o = dsp::SpecOpts {
            sample_rate: sr,
            fft_size: fft,
            cols,
            rows,
            fmin,
            fmax,
            db_floor: lo,
            db_ceil: hi,
        };
        let mut img = dsp::spectrogram(&sig, &o).unwrap();
        close_u8(name, &img, &u8s(&v[name]["u8"]));
        // denoise on the wasm's own image, so a one-off pixel above cannot spread
        let mut want_in = u8s(&v[name]["u8"]);
        dsp::denoise(&mut want_in, cols, rows, 0.6);
        assert_eq!(want_in, u8s(&v[format!("{name}_denoise")]["u8"]), "{name}_denoise");
        dsp::denoise(&mut img, cols, rows, 0.6);
    }

    for (a, b) in [(44_100, 48_000), (48_000, 24_000), (44_100, 24_000), (22_050, 48_000)] {
        let name = format!("resample_{a}_{b}");
        let got = dsp::resample(&sig[..4000], a as f32, b as f32);
        close(&name, &got, &f32s(&v[&name]["f32"]));
    }

    let mut s = sig[..4000].to_vec();
    dsp::band_filter(&mut s, 24_000.0, 300.0, 8_000.0);
    close("band_filter", &s, &f32s(&v["band_filter"]["f32"]));

    for (bits, is_float, ch) in [(8, 0, 1), (16, 0, 2), (24, 0, 2), (32, 0, 1), (32, 1, 2), (64, 1, 1)] {
        let name = format!("pcm_{bits}_{is_float}_{ch}");
        let input = u8s(&v[&name]["input"]);
        let got = dsp::pcm_to_mono(&input, bits, is_float == 1, ch);
        close(&name, &got, &f32s(&v[&name]["f32"]));
    }

    close("peak", &[dsp::peak(&sig)], &f32s(&v["peak"]["f32"]));
    assert_eq!(v["version"]["u32"][0].as_u64().unwrap(), dsp::ENGINE_VERSION as u64);
}
