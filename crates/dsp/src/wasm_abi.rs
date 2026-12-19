//! C-style exports for the browser (`dsp.wasm`), unchanged from the original `wasm/` crate so that
//! `src/assets/js/engine.js` keeps working without glue code: JavaScript allocates buffers in the
//! module's memory with `alloc_bytes`, copies samples in, calls a function and reads the result back.
//!
//! Every function only checks pointers and wraps them as slices; the work is done by the safe API.
//!
//! The functions take raw pointers but are not `unsafe fn`: they are a C ABI boundary called only from
//! JavaScript, which has no notion of Rust's `unsafe`. The pointer contract is stated at each `SAFETY:`.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use std::alloc::{alloc, dealloc, Layout};

#[no_mangle]
pub extern "C" fn alloc_bytes(n: usize) -> *mut u8 {
    match Layout::from_size_align(n.max(1), 16) {
        // SAFETY: the layout has a non-zero size.
        Ok(layout) => unsafe { alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn free_bytes(ptr: *mut u8, n: usize) {
    if ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(n.max(1), 16) {
        // SAFETY: `ptr` was returned by `alloc_bytes(n)` with this same layout.
        unsafe { dealloc(ptr, layout) }
    }
}

#[no_mangle]
pub extern "C" fn engine_version() -> u32 {
    crate::ENGINE_VERSION
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn spectrogram(
    samples: *const f32,
    n: usize,
    sample_rate: f32,
    fft_size: usize,
    cols: usize,
    rows: usize,
    fmin: f32,
    fmax: f32,
    db_floor: f32,
    db_ceil: f32,
    out: *mut u8,
) -> u32 {
    if samples.is_null() || out.is_null() {
        return 0;
    }
    let o = crate::SpecOpts {
        sample_rate,
        fft_size,
        cols,
        rows,
        fmin,
        fmax,
        db_floor,
        db_ceil,
    };
    let Some(len) = cols.checked_mul(rows) else {
        return 0;
    };
    // SAFETY: the caller passes buffers it allocated with `alloc_bytes` of at least `n` floats and `cols*rows` bytes.
    let (s, img) = unsafe {
        (
            std::slice::from_raw_parts(samples, n),
            std::slice::from_raw_parts_mut(out, len),
        )
    };
    crate::spectrogram_into(s, &o, img) as u32
}

#[no_mangle]
pub extern "C" fn denoise(img: *mut u8, cols: usize, rows: usize, strength: f32) {
    if img.is_null() || cols == 0 {
        return;
    }
    let Some(len) = cols.checked_mul(rows) else {
        return;
    };
    // SAFETY: `img` points to the `cols*rows` image written by `spectrogram`.
    let o = unsafe { std::slice::from_raw_parts_mut(img, len) };
    crate::denoise(o, cols, rows, strength);
}

#[no_mangle]
pub extern "C" fn pcm_to_mono(
    bytes: *const u8,
    n_bytes: usize,
    bits: u32,
    is_float: u32,
    channels: u32,
    out: *mut f32,
) -> usize {
    if bytes.is_null() || out.is_null() || channels == 0 {
        return 0;
    }
    let frame = (bits / 8) as usize * channels as usize;
    if frame == 0 {
        return 0;
    }
    let frames = n_bytes / frame;
    // SAFETY: `bytes` holds `n_bytes` bytes and `out` room for `n_bytes / frame` floats (allocated by the caller).
    let (b, o) = unsafe {
        (
            std::slice::from_raw_parts(bytes, frames * frame),
            std::slice::from_raw_parts_mut(out, frames),
        )
    };
    crate::pcm_to_mono_into(b, bits, is_float == 1, channels, o)
}

#[no_mangle]
pub extern "C" fn resample(
    input: *const f32,
    n_in: usize,
    sr_in: f32,
    sr_out: f32,
    out: *mut f32,
    n_out: usize,
) -> usize {
    if input.is_null() || out.is_null() {
        return 0;
    }
    // SAFETY: the caller allocated `n_in` input and `n_out` output floats.
    let (s, o) = unsafe {
        (
            std::slice::from_raw_parts(input, n_in),
            std::slice::from_raw_parts_mut(out, n_out),
        )
    };
    crate::resample_into(s, sr_in, sr_out, o)
}

#[no_mangle]
pub extern "C" fn peak(input: *const f32, n: usize) -> f32 {
    if input.is_null() {
        return 0.0;
    }
    // SAFETY: the caller allocated `n` floats.
    crate::peak(unsafe { std::slice::from_raw_parts(input, n) })
}

#[no_mangle]
pub extern "C" fn band_filter(samples: *mut f32, n: usize, sample_rate: f32, low_hz: f32, high_hz: f32) {
    if samples.is_null() || n == 0 || sample_rate <= 0.0 {
        return;
    }
    // SAFETY: the caller allocated `n` floats.
    let s = unsafe { std::slice::from_raw_parts_mut(samples, n) };
    crate::band_filter(s, sample_rate, low_hz, high_hz);
}
