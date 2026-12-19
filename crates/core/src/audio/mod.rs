//! Audio input: decoding, mono conversion, resampling and windowing.

pub mod decode;
pub mod wav;

pub use decode::{open, AudioSource};

/// Number of windows for `samples` samples: back-to-back windows of `window` samples with `step` between starts;
/// at least one, the last zero-padded (same rule as the web app's analyseNative/analyseOnce).
pub fn window_count(samples: usize, window: usize, step: usize) -> usize {
    if step == 0 || window == 0 {
        return 0;
    }
    if samples <= window {
        return 1;
    }
    1 + (samples - window).div_ceil(step)
}

/// Copies window `i` (zero-padded) into `out`.
pub fn fill_window(audio: &[f32], i: usize, step: usize, out: &mut [f32]) {
    let start = i * step;
    out.fill(0.0);
    if start < audio.len() {
        let end = (start + out.len()).min(audio.len());
        out[..end - start].copy_from_slice(&audio[start..end]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts() {
        assert_eq!(window_count(0, 10, 10), 1);
        assert_eq!(window_count(10, 10, 10), 1);
        assert_eq!(window_count(11, 10, 10), 2);
        assert_eq!(window_count(30, 10, 10), 3);
        assert_eq!(window_count(31, 10, 5), 6);
        assert_eq!(window_count(5, 10, 0), 0);
    }

    #[test]
    fn padding() {
        let a = [1.0, 2.0, 3.0];
        let mut w = [9.0; 2];
        fill_window(&a, 1, 2, &mut w);
        assert_eq!(w, [3.0, 0.0]);
        fill_window(&a, 5, 2, &mut w);
        assert_eq!(w, [0.0, 0.0]);
    }
}
