#![allow(clippy::unwrap_used)]

use super::*;

/// Deterministic test signal: two tones plus pseudo-random noise.
pub(crate) fn signal(n: usize, seed: u32) -> Vec<f32> {
    let mut x = seed.wrapping_mul(2_654_435_761).max(1);
    (0..n)
        .map(|i| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            let noise = (x as f32 / u32::MAX as f32) - 0.5;
            (i as f32 * 0.05).sin() * 0.3 + (i as f32 * 0.0031 + 1.0).sin() * 0.2 + noise * 0.1
        })
        .collect()
}

#[test]
fn streaming_resampler_matches_one_call() {
    let input = signal(50_000, 7);
    for (a, b) in [
        (44_100.0, 48_000.0),
        (48_000.0, 24_000.0),
        (44_100.0, 24_000.0),
        (96_000.0, 48_000.0),
        (22_050.0, 48_000.0),
        (48_000.0, 48_000.0),
        (32_000.0, 24_000.0),
    ] {
        let whole = resample(&input, a, b);
        for block in [1usize, 7, 333, 4096, 50_000] {
            let mut r = Resampler::new(a, b);
            let mut out = Vec::new();
            for c in input.chunks(block) {
                r.push(c, &mut out);
            }
            r.finish(&mut out);
            assert_eq!(out.len(), whole.len(), "{a}->{b} block {block}");
            assert!(
                out.iter().zip(&whole).all(|(x, y)| x.to_bits() == y.to_bits()),
                "{a}->{b} block {block}"
            );
        }
    }
}

#[test]
fn blockwise_band_filter_matches_one_call() {
    let input = signal(20_000, 3);
    let mut whole = input.clone();
    band_filter(&mut whole, 24_000.0, 300.0, 8_000.0);
    let mut f = BandFilter::new(24_000.0, 300.0, 8_000.0);
    let mut blocks = input.clone();
    for c in blocks.chunks_mut(999) {
        f.process(c);
    }
    assert!(whole.iter().zip(&blocks).all(|(x, y)| x.to_bits() == y.to_bits()));
}

#[test]
fn band_filter_off_is_identity() {
    let input = signal(1000, 1);
    let mut y = input.clone();
    band_filter(&mut y, 48_000.0, 0.0, 0.0);
    assert_eq!(input, y);
    assert!(!BandFilter::new(48_000.0, 0.0, 30_000.0).is_active());
}

#[test]
fn spectrogram_puts_a_tone_in_the_right_row() {
    let sr = 24_000.0;
    let f = 3_000.0;
    let s: Vec<f32> = (0..24_000)
        .map(|i| (2.0 * std::f32::consts::PI * f * i as f32 / sr).sin())
        .collect();
    let o = SpecOpts {
        sample_rate: sr,
        fft_size: 512,
        cols: 10,
        rows: 120,
        fmin: 0.0,
        fmax: 12_000.0,
        db_floor: -120.0,
        db_ceil: 0.0,
    };
    let img = spectrogram(&s, &o).unwrap();
    // brightest row of a middle column
    let c = 5;
    let row = (0..o.rows).max_by_key(|&r| img[r * o.cols + c]).unwrap();
    let hz = 12_000.0 - (row as f32 + 0.5) * 100.0;
    assert!((hz - f).abs() <= 100.0, "tone found at {hz} Hz");
}

#[test]
fn spectrogram_rejects_bad_options() {
    let o = SpecOpts {
        sample_rate: 48_000.0,
        fft_size: 500,
        cols: 4,
        rows: 4,
        fmin: 0.0,
        fmax: 1.0,
        db_floor: 0.0,
        db_ceil: 1.0,
    };
    assert!(spectrogram(&[0.0; 10], &o).is_none());
}

#[test]
fn pcm_formats() {
    // stereo 16-bit: (+half, -half) averages to 0; (max, max) to ~1
    let b = [0x00, 0x40, 0x00, 0xC0, 0xFF, 0x7F, 0xFF, 0x7F];
    let m = pcm_to_mono(&b, 16, false, 2);
    assert_eq!(m.len(), 2);
    assert_eq!(m[0], 0.0);
    assert!((m[1] - 32767.0 / 32768.0).abs() < 1e-7);
    // 24-bit negative
    let m = pcm_to_mono(&[0x00, 0x00, 0x80], 24, false, 1);
    assert_eq!(m, vec![-1.0]);
    // float 32
    let m = pcm_to_mono(&0.25f32.to_le_bytes(), 32, true, 1);
    assert_eq!(m, vec![0.25]);
    // 8-bit
    assert_eq!(pcm_to_mono(&[128, 0], 8, false, 1), vec![0.0, -1.0]);
    // unknown width gives nothing usable but no panic
    assert!(pcm_to_mono(&[1, 2, 3], 0, false, 1).is_empty());
}

#[test]
fn denoise_removes_flat_background() {
    let mut img = vec![100u8; 40];
    img[3] = 200;
    denoise(&mut img, 20, 2, 1.0);
    assert_eq!(img[0], 0);
    assert!(img[3] > 150);
}

#[test]
fn peak_and_lengths() {
    assert_eq!(peak(&[0.1, -0.7, 0.3]), 0.7);
    assert_eq!(resampled_len(48_000, 48_000.0, 24_000.0), 24_000);
    assert_eq!(resampled_len(0, 48_000.0, 24_000.0), 0);
    assert!(resample(&[1.0], -1.0, 1.0).is_empty());
}
