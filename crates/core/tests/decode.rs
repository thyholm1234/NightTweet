//! Decoding of every supported format (fixtures: 1 s, 3 kHz sine, stereo, 22.05 kHz, made with ffmpeg).
#![allow(clippy::unwrap_used, clippy::expect_used)]

use nattraek_core::audio;
use std::path::Path;

fn read_all(name: &str) -> (u32, Vec<f32>) {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name);
    let mut src = audio::open(&p).unwrap();
    let mut all = Vec::new();
    loop {
        let b = src.read_mono(4096).unwrap();
        if b.is_empty() {
            break;
        }
        assert!(b.len() <= 4096);
        all.extend(b);
    }
    (src.sample_rate(), all)
}

fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
}

#[test]
fn all_formats() {
    let (sr, wav) = read_all("tone.wav");
    assert_eq!((sr, wav.len()), (22050, 22050));
    let (_, flac) = read_all("tone.flac");
    assert_eq!(flac.len(), wav.len());
    // lossless: identical up to float rounding
    assert!(wav.iter().zip(&flac).all(|(a, b)| (a - b).abs() < 1e-6));
    for f in ["tone.mp3", "tone.ogg", "tone.m4a"] {
        let (sr, x) = read_all(f);
        assert_eq!(sr, 22050, "{f}");
        // lossy codecs add priming samples; length within 0.1 s, same loudness
        assert!((x.len() as i64 - 22050).abs() < 2205, "{f}: {} samples", x.len());
        assert!(
            (rms(&x) - rms(&wav)).abs() < 0.02,
            "{f}: rms {} vs {}",
            rms(&x),
            rms(&wav)
        );
    }
}

#[test]
fn seek_and_errors() {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for f in ["tone.wav", "tone.flac"] {
        let mut s = audio::open(&p.join(f)).unwrap();
        s.seek(0.5).unwrap();
        let mut n = 0;
        loop {
            let b = s.read_mono(8192).unwrap();
            if b.is_empty() {
                break;
            }
            n += b.len();
        }
        assert_eq!(n, 11025, "{f}");
    }
    let err = audio::open(&Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"))
        .err()
        .unwrap();
    assert_eq!(err.code(), "unsupported_format");
    assert!(audio::open(&p.join("missing.wav")).is_err());
}
