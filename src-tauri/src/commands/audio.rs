//! Compressed files (FLAC, MP3, M4A, Ogg …) for the page's display: Rust decodes only the part on screen, so the
//! web view never has to unpack a whole night into memory. WAV is read by the page itself (Range requests).

use super::{ApiError, ApiResult};
use crate::state::AppState;
use nattraek_core::audio::{self, AudioSource};
use serde::Serialize;
use tauri::ipc::Response;
use tauri::State;

#[derive(Serialize)]
pub struct AudioInfo {
    pub sample_rate: u32,
    pub duration: f64,
}

fn open_source(state: &AppState, id: &str) -> ApiResult<Box<dyn AudioSource>> {
    let path = state
        .files
        .path(id)
        .ok_or_else(|| ApiError::new("not_found", "Filen er ikke åbnet i programmet"))?;
    Ok(audio::open(&path)?)
}

/// Sample rate and duration. Without a duration in the container the file is read through once to count it.
#[tauri::command]
pub async fn audio_info(state: State<'_, AppState>, id: String) -> ApiResult<AudioInfo> {
    let mut src = open_source(&state, &id)?;
    let sample_rate = src.sample_rate();
    let duration = match src.duration() {
        Some(d) => d,
        None => {
            let mut n = 0usize;
            loop {
                let b = src.read_mono(1 << 16)?;
                if b.is_empty() {
                    break;
                }
                n += b.len();
            }
            n as f64 / sample_rate as f64
        }
    };
    Ok(AudioInfo { sample_rate, duration })
}

/// Mono f32 samples (little endian) from `t0` to `t1` seconds, at the file's own rate.
#[tauri::command]
pub async fn audio_read(state: State<'_, AppState>, id: String, t0: f64, t1: f64) -> ApiResult<Response> {
    if !t0.is_finite() || !t1.is_finite() || t1 <= t0 || t1 - t0 > 3600.0 {
        return Err(ApiError::new("bad_request", "Ugyldigt tidsrum"));
    }
    let mut cache = state.audio.lock().map_err(|_| ApiError::new("internal", "låst"))?;
    if !cache.contains_key(&id) {
        // one open decoder per file is kept; the display reads page after page from the same one
        if cache.len() >= 4 {
            cache.clear();
        }
        cache.insert(id.clone(), open_source(&state, &id)?);
    }
    let src = cache.get_mut(&id).expect("inserted above");
    let rate = src.sample_rate() as f64;
    let want = ((t1 - t0) * rate).round() as usize;
    src.seek(t0)?;
    let mut out: Vec<f32> = Vec::with_capacity(want);
    while out.len() < want {
        let b = src.read_mono((want - out.len()).min(1 << 16))?;
        if b.is_empty() {
            break;
        }
        out.extend_from_slice(&b);
    }
    out.truncate(want);
    let mut bytes = Vec::with_capacity(out.len() * 4);
    for v in &out {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    Ok(Response::new(bytes))
}
