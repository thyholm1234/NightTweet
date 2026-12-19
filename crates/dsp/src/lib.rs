//! Nattræk audio DSP, shared by the browser (WebAssembly) and the native engine.
//!
//! The functions here are plain safe Rust. The C-style exports that `engine.js` calls in the
//! browser live in [`wasm_abi`] behind the `wasm-abi` feature, so the same code builds both as
//! `dsp.wasm` and as an ordinary library for `nattraek-core`.
//!
//! * [`spectrogram`]  – short-time Fourier transform → 8-bit image (row 0 = highest frequency)
//! * [`denoise`]      – per-frequency background subtraction on such an image
//! * [`pcm_to_mono`]  – interleaved PCM (8/16/24/32-bit int, 32/64-bit float) → mono f32
//! * [`resample`]     – change sample rate (averaging when shrinking, linear when growing)
//! * [`band_filter`]  – 4th-order Butterworth high-/low-pass
//! * [`peak`]         – peak absolute value

#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::cell::RefCell;

#[cfg(feature = "wasm-abi")]
pub mod wasm_abi;

/// Version of the engine's behaviour; bump when an output changes.
pub const ENGINE_VERSION: u32 = 2;

// ---------------------------------------------------------------- FFT

struct Fft {
    n: usize,
    cos: Vec<f32>,
    sin: Vec<f32>,
    rev: Vec<u32>,
    window: Vec<f32>,
    norm: f32,
}

impl Fft {
    fn new(n: usize) -> Fft {
        let bits = n.trailing_zeros();
        let mut rev = vec![0u32; n];
        for (i, r) in rev.iter_mut().enumerate() {
            *r = (i as u32).reverse_bits() >> (32 - bits);
        }
        let half = n / 2;
        let mut cos = Vec::with_capacity(half);
        let mut sin = Vec::with_capacity(half);
        for k in 0..half {
            let a = -2.0 * std::f64::consts::PI * k as f64 / n as f64;
            cos.push(a.cos() as f32);
            sin.push(a.sin() as f32);
        }
        // Hann window; scale so that a full-scale sine reads 0 dB
        let window: Vec<f32> = (0..n)
            .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32)
            .collect();
        let sum: f32 = window.iter().sum();
        let norm = (2.0 / sum) * (2.0 / sum);
        Fft {
            n,
            cos,
            sin,
            rev,
            window,
            norm,
        }
    }

    fn run(&self, re: &mut [f32], im: &mut [f32]) {
        let n = self.n;
        for (i, &j) in self.rev.iter().enumerate() {
            let j = j as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut size = 2;
        while size <= n {
            let half = size / 2;
            let step = n / size;
            let mut start = 0;
            while start < n {
                let mut k = 0;
                for j in start..start + half {
                    let wr = self.cos[k];
                    let wi = self.sin[k];
                    let l = j + half;
                    let tr = re[l] * wr - im[l] * wi;
                    let ti = re[l] * wi + im[l] * wr;
                    re[l] = re[j] - tr;
                    im[l] = im[j] - ti;
                    re[j] += tr;
                    im[j] += ti;
                    k += step;
                }
                start += size;
            }
            size *= 2;
        }
    }
}

thread_local! {
    static FFT: RefCell<Option<Fft>> = const { RefCell::new(None) };
}

fn with_fft<R>(n: usize, f: impl FnOnce(&Fft) -> R) -> R {
    FFT.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.as_ref().map(|x| x.n) != Some(n) {
            *slot = None;
        }
        f(slot.get_or_insert_with(|| Fft::new(n)))
    })
}

// ---------------------------------------------------------------- spectrogram

/// Settings for [`spectrogram`].
#[derive(Clone, Debug, PartialEq)]
pub struct SpecOpts {
    pub sample_rate: f32,
    /// FFT length; a power of two, at least 16.
    pub fft_size: usize,
    pub cols: usize,
    pub rows: usize,
    pub fmin: f32,
    pub fmax: f32,
    pub db_floor: f32,
    pub db_ceil: f32,
}

impl SpecOpts {
    fn valid(&self) -> bool {
        self.cols > 0 && self.rows > 0 && self.fft_size.is_power_of_two() && self.fft_size >= 16
    }
}

/// Spectrogram of `samples` as a `cols` × `rows` 8-bit image (row-major, row 0 at the top = `fmax`).
/// Returns `None` when the options are invalid.
pub fn spectrogram(samples: &[f32], o: &SpecOpts) -> Option<Vec<u8>> {
    let mut out = vec![0u8; o.cols.checked_mul(o.rows)?];
    spectrogram_into(samples, o, &mut out).then_some(out)
}

/// Like [`spectrogram`], writing into `out` (at least `cols * rows` bytes). Returns `false` on invalid input.
///
/// Each column is one FFT frame centred on its share of the samples; each image row takes the
/// strongest FFT bin inside its frequency band. Values map `db_floor..db_ceil` to 0..255.
pub fn spectrogram_into(s: &[f32], o: &SpecOpts, out: &mut [u8]) -> bool {
    if !o.valid() || out.len() < o.cols * o.rows {
        return false;
    }
    let (cols, rows, fft_size, n) = (o.cols, o.rows, o.fft_size, s.len());
    let fmin = o.fmin;
    let fmax = o.fmax.min(o.sample_rate / 2.0).max(fmin + 1.0);
    let bin_hz = o.sample_rate / fft_size as f32;
    let nb = fft_size / 2;

    // band edges per image row (in FFT bins)
    let mut band: Vec<(usize, usize, f32)> = Vec::with_capacity(rows);
    for r in 0..rows {
        let f_hi = fmax - (fmax - fmin) * r as f32 / rows as f32;
        let f_lo = fmax - (fmax - fmin) * (r + 1) as f32 / rows as f32;
        let k0 = ((f_lo / bin_hz).floor() as usize).min(nb);
        let k1 = ((f_hi / bin_hz).ceil() as usize).min(nb).max(k0 + 1).min(nb + 1);
        let centre = ((f_lo + f_hi) * 0.5) / bin_hz; // for interpolation when band < 1 bin
        band.push((k0, k1, centre));
    }

    let range = (o.db_ceil - o.db_floor).max(1.0);
    let db_floor = o.db_floor;
    with_fft(fft_size, |fft| {
        let mut re = vec![0f32; fft_size];
        let mut im = vec![0f32; fft_size];
        let mut pw = vec![0f32; nb + 1];
        let hop = n as f64 / cols as f64;
        for c in 0..cols {
            let centre = (c as f64 + 0.5) * hop;
            let start = centre as i64 - (fft_size / 2) as i64;
            for i in 0..fft_size {
                let idx = start + i as i64;
                let v = if idx >= 0 && (idx as usize) < n {
                    s[idx as usize]
                } else {
                    0.0
                };
                re[i] = v * fft.window[i];
                im[i] = 0.0;
            }
            fft.run(&mut re, &mut im);
            for k in 0..=nb {
                pw[k] = (re[k] * re[k] + im[k] * im[k]) * fft.norm;
            }
            for (r, &(k0, k1, centre)) in band.iter().enumerate() {
                let p = if k1 - k0 <= 1 {
                    // narrow band: interpolate between neighbouring bins
                    let a = centre.floor() as usize;
                    let b = (a + 1).min(nb);
                    let t = centre - a as f32;
                    pw[a.min(nb)] * (1.0 - t) + pw[b] * t
                } else {
                    let mut m = 0f32;
                    for &v in &pw[k0..k1.min(nb + 1)] {
                        if v > m {
                            m = v;
                        }
                    }
                    m
                };
                let db = 10.0 * (p + 1e-14).log10();
                let v = ((db - db_floor) / range).clamp(0.0, 1.0);
                out[r * cols + c] = (v * 255.0 + 0.5) as u8;
            }
        }
    });
    true
}

/// Subtract each frequency row's background level (its 35th percentile) and stretch the rest.
/// `strength` 0..1 – how much of the background to remove.
pub fn denoise(img: &mut [u8], cols: usize, rows: usize, strength: f32) {
    if cols == 0 || img.len() < cols * rows {
        return;
    }
    let strength = strength.clamp(0.0, 1.0);
    for row in img[..cols * rows].chunks_exact_mut(cols) {
        let mut hist = [0u32; 256];
        for &v in row.iter() {
            hist[v as usize] += 1;
        }
        let target = (cols as f32 * 0.35) as u32;
        let mut acc = 0u32;
        let mut p = 0usize;
        for (i, &h) in hist.iter().enumerate() {
            acc += h;
            if acc >= target {
                p = i;
                break;
            }
        }
        let base = p as f32 * strength;
        let scale = 255.0 / (255.0 - base).max(1.0);
        for v in row.iter_mut() {
            let x = ((*v as f32 - base) * scale).clamp(0.0, 255.0);
            *v = x as u8;
        }
    }
}

// ---------------------------------------------------------------- PCM

/// Interleaved PCM bytes → mono f32 (channels averaged).
/// `bits`: 8, 16, 24, 32 or 64. `is_float`: IEEE float data (32/64-bit).
pub fn pcm_to_mono(bytes: &[u8], bits: u32, is_float: bool, channels: u32) -> Vec<f32> {
    let frame = (bits / 8) as usize * channels as usize;
    if frame == 0 {
        return Vec::new();
    }
    let mut out = vec![0f32; bytes.len() / frame];
    pcm_to_mono_into(bytes, bits, is_float, channels, &mut out);
    out
}

/// Like [`pcm_to_mono`], writing into `out`. Returns the number of frames written.
pub fn pcm_to_mono_into(b: &[u8], bits: u32, is_float: bool, channels: u32, out: &mut [f32]) -> usize {
    let bps = (bits / 8) as usize;
    let ch = channels as usize;
    let frame = bps * ch;
    if frame == 0 {
        return 0;
    }
    let frames = (b.len() / frame).min(out.len());
    let inv_ch = 1.0 / ch as f32;
    for (f, o) in out.iter_mut().enumerate().take(frames) {
        let mut sum = 0f32;
        for c in 0..ch {
            let i = f * frame + c * bps;
            sum += sample(&b[i..i + bps], bits, is_float);
        }
        *o = sum * inv_ch;
    }
    frames
}

fn sample(b: &[u8], bits: u32, is_float: bool) -> f32 {
    match (bits, is_float) {
        (8, _) => (b[0] as f32 - 128.0) / 128.0,
        (16, _) => i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0,
        (24, _) => {
            let x = (b[0] as i32) | ((b[1] as i32) << 8) | ((b[2] as i8 as i32) << 16);
            x as f32 / 8_388_608.0
        }
        (32, true) => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        (32, false) => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0,
        (64, _) => f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32,
        _ => 0.0,
    }
}

// ---------------------------------------------------------------- resampling

/// Number of samples [`resample`] produces.
pub fn resampled_len(n_in: usize, sr_in: f32, sr_out: f32) -> usize {
    if n_in == 0 || sr_in <= 0.0 || sr_out <= 0.0 {
        return 0;
    }
    let ratio = sr_in as f64 / sr_out as f64;
    (n_in as f64 / ratio).floor() as usize
}

/// Resample from `sr_in` to `sr_out` (averaging when shrinking, linear interpolation when growing).
pub fn resample(input: &[f32], sr_in: f32, sr_out: f32) -> Vec<f32> {
    let mut out = vec![0f32; resampled_len(input.len(), sr_in, sr_out)];
    let n = resample_into(input, sr_in, sr_out, &mut out);
    out.truncate(n);
    out
}

/// Like [`resample`], writing into `out`. Returns samples written.
pub fn resample_into(s: &[f32], sr_in: f32, sr_out: f32, o: &mut [f32]) -> usize {
    let n_in = s.len();
    if n_in == 0 || sr_in <= 0.0 || sr_out <= 0.0 {
        return 0;
    }
    let ratio = sr_in as f64 / sr_out as f64;
    let count = resampled_len(n_in, sr_in, sr_out).min(o.len());
    if (ratio - 1.0).abs() < 1e-9 {
        o[..count].copy_from_slice(&s[..count]);
        return count;
    }
    if ratio > 1.0 {
        // shrinking: average the input samples that fall into each output sample (simple low-pass)
        for (i, v) in o.iter_mut().enumerate().take(count) {
            let a = (i as f64 * ratio) as usize;
            let b = (((i + 1) as f64 * ratio) as usize).min(n_in).max(a + 1);
            let mut acc = 0f32;
            for &x in &s[a..b] {
                acc += x;
            }
            *v = acc / (b - a) as f32;
        }
    } else {
        for (i, v) in o.iter_mut().enumerate().take(count) {
            let pos = i as f64 * ratio;
            let a = pos.floor() as usize;
            let t = (pos - a as f64) as f32;
            let x0 = s[a.min(n_in - 1)];
            let x1 = s[(a + 1).min(n_in - 1)];
            *v = x0 + (x1 - x0) * t;
        }
    }
    count
}

/// Streaming version of [`resample`] for long files: feed blocks in order and get the same samples as
/// one call on the whole input would give (bit for bit), without holding the whole input in memory.
#[derive(Clone, Debug)]
pub struct Resampler {
    ratio: f64,
    /// Input samples consumed before `buf[0]`.
    base: usize,
    buf: Vec<f32>,
    /// Next output index.
    next: usize,
}

impl Resampler {
    pub fn new(sr_in: f32, sr_out: f32) -> Resampler {
        Resampler {
            ratio: sr_in as f64 / sr_out as f64,
            base: 0,
            buf: Vec::new(),
            next: 0,
        }
    }

    /// Adds input and appends every output sample that is complete to `out`.
    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.buf.extend_from_slice(input);
        self.drain(out, false);
    }

    /// Ends the stream and appends the last output samples.
    pub fn finish(&mut self, out: &mut Vec<f32>) {
        self.drain(out, true);
    }

    fn drain(&mut self, out: &mut Vec<f32>, last: bool) {
        let total = self.base + self.buf.len();
        let count = if last {
            (total as f64 / self.ratio).floor() as usize
        } else {
            usize::MAX
        };
        let r = self.ratio;
        loop {
            let i = self.next;
            if i >= count {
                break;
            }
            let v = if (r - 1.0).abs() < 1e-9 {
                if i >= total {
                    break;
                }
                self.buf[i - self.base]
            } else if r > 1.0 {
                let a = (i as f64 * r) as usize;
                let b_raw = ((i + 1) as f64 * r) as usize;
                // more input will come: leave a margin so the final count is never overshot
                if !last && ((i + 2) as f64 * r) as usize >= total {
                    break;
                }
                let b = b_raw.min(total).max(a + 1);
                let mut acc = 0f32;
                for &x in &self.buf[a - self.base..b - self.base] {
                    acc += x;
                }
                acc / (b - a) as f32
            } else {
                let pos = i as f64 * r;
                let a = pos.floor() as usize;
                if !last && a + 2 >= total {
                    break;
                }
                let t = (pos - a as f64) as f32;
                let x0 = self.buf[a.min(total - 1) - self.base];
                let x1 = self.buf[(a + 1).min(total - 1) - self.base];
                x0 + (x1 - x0) * t
            };
            out.push(v);
            self.next += 1;
        }
        // drop input that no later output sample needs
        let keep_from = ((self.next as f64 * r) as usize).saturating_sub(1).max(self.base);
        let drop = (keep_from - self.base).min(self.buf.len());
        if drop > 0 {
            self.buf.drain(..drop);
            self.base += drop;
        }
    }
}

// ---------------------------------------------------------------- misc

/// Peak absolute value (used to warn about clipping and to scale playback).
pub fn peak(s: &[f32]) -> f32 {
    s.iter().fold(0f32, |m, &x| m.max(x.abs()))
}

/// Butterworth band filter applied in place before a model listens to the audio:
/// `low_hz` > 0 removes rumble below it (high-pass), `high_hz` > 0 removes hiss above it (low-pass).
/// Each side is two cascaded 2nd-order sections (4th order, 24 dB/octave).
pub fn band_filter(s: &mut [f32], sample_rate: f32, low_hz: f32, high_hz: f32) {
    let mut f = BandFilter::new(sample_rate, low_hz, high_hz);
    f.process(s);
}

/// The filter of [`band_filter`] with its state kept, so a long recording can be filtered block by block
/// with the same result as one call on the whole signal.
#[derive(Clone, Debug)]
pub struct BandFilter {
    stages: Vec<Biquad>,
}

impl BandFilter {
    pub fn new(sample_rate: f32, low_hz: f32, high_hz: f32) -> BandFilter {
        let mut stages = Vec::new();
        if sample_rate > 0.0 {
            let nyq = sample_rate * 0.5;
            // Q values of a 4th-order Butterworth split into two biquads
            const QS: [f64; 2] = [0.541_196_1, 1.306_563];
            if low_hz > 0.0 && low_hz < nyq * 0.98 {
                for q in QS {
                    stages.push(Biquad::new(sample_rate as f64, low_hz as f64, q, true));
                }
            }
            if high_hz > 0.0 && high_hz < nyq * 0.98 {
                for q in QS {
                    stages.push(Biquad::new(sample_rate as f64, high_hz as f64, q, false));
                }
            }
        }
        BandFilter { stages }
    }

    pub fn is_active(&self) -> bool {
        !self.stages.is_empty()
    }

    /// Filters a block in place. Like the original, each stage runs over the whole block before the next.
    pub fn process(&mut self, s: &mut [f32]) {
        for st in &mut self.stages {
            st.process(s);
        }
    }
}

#[derive(Clone, Debug)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl Biquad {
    fn new(sr: f64, f0: f64, q: f64, high: bool) -> Biquad {
        let w0 = 2.0 * std::f64::consts::PI * f0 / sr;
        let (sin, cos) = w0.sin_cos();
        let alpha = sin / (2.0 * q);
        let (b0, b1, b2) = if high {
            ((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0)
        } else {
            ((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0)
        };
        let a0 = 1.0 + alpha;
        Biquad {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }

    fn process(&mut self, s: &mut [f32]) {
        let (b0, b1, b2, a1, a2) = (self.b0, self.b1, self.b2, self.a1, self.a2);
        let (mut x1, mut x2, mut y1, mut y2) = (self.x1, self.x2, self.y1, self.y2);
        for v in s.iter_mut() {
            let x0 = *v as f64;
            let y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1;
            x1 = x0;
            y2 = y1;
            y1 = y0;
            *v = y0 as f32;
        }
        (self.x1, self.x2, self.y1, self.y2) = (x1, x2, y1, y2);
    }
}

#[cfg(test)]
mod tests;
