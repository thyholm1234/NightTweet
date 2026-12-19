//! Types shared by both transports (Tauri IPC and HTTP/WebSocket). See docs/api.md.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Where the audio comes from. The Tauri app only sends `File` (an id from its file registry, never a raw path);
/// the server resolves `Path` inside its configured roots and `Upload` from its upload folder.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum Source {
    File(String),
    Path(PathBuf),
    Upload(String),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct GeoFilter {
    pub lat: f32,
    pub lon: f32,
    /// BirdNET week 1–48, or -1 for the whole year.
    pub week: i32,
    pub threshold: f32,
    /// Geomodel id (default: the classifier's companion, else the first geomodel).
    #[serde(default)]
    pub model: Option<String>,
}

fn default_threshold() -> f32 {
    0.005
}
fn default_top_k() -> usize {
    8
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AnalyseRequest {
    pub source: Source,
    /// Manifest id, e.g. "birdnet-v2.4".
    pub model: String,
    #[serde(default)]
    pub from: Option<f64>,
    #[serde(default)]
    pub to: Option<f64>,
    /// Seconds of overlap between windows (step = window − overlap, at least 0.5 s).
    #[serde(default)]
    pub overlap: f64,
    /// Lowest confidence kept. The default keeps almost everything, like the browser, so the UI can filter later.
    #[serde(default = "default_threshold")]
    pub threshold: f32,
    #[serde(default = "default_top_k")]
    pub top_k: usize,
    /// Band filter (low, high) in Hz; 0 = side off.
    #[serde(default)]
    pub band: Option<(f32, f32)>,
    #[serde(default)]
    pub geo: Option<GeoFilter>,
    #[serde(default)]
    pub embeddings: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Detection {
    /// Seconds from the start of the file.
    pub t_start: f64,
    pub t_end: f64,
    /// Class index in the model's label list.
    pub class: usize,
    /// Scientific name (the key).
    pub species: String,
    /// Common name from the labels.
    pub common: String,
    /// 0..1 after sigmoid.
    pub confidence: f32,
    /// Manifest id.
    pub model: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct JobStats {
    pub duration: f64,
    pub windows: u64,
    pub detections: u64,
    pub seconds: f64,
    pub speed_x_realtime: f32,
    pub provider: String,
    pub batch_size: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobEvent {
    Started {
        job_id: String,
        duration: f64,
        windows: u64,
        provider: String,
    },
    Progress {
        done: u64,
        total: u64,
        speed_x_realtime: f32,
    },
    /// Sent continuously in chunks.
    Detections {
        items: Vec<Detection>,
    },
    /// E.g. fell back to the CPU.
    Warning {
        message: String,
    },
    Finished {
        stats: JobStats,
    },
    Failed {
        code: String,
        message: String,
        detail: String,
    },
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    #[default]
    Running,
    Finished,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct JobResult {
    pub status: JobStatus,
    pub detections: Vec<Detection>,
    pub stats: JobStats,
    /// Embeddings (float32, `dim` per window, window starts `step` apart from `from`), only when asked for.
    #[serde(skip)]
    pub embeddings: Option<Embeddings>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Embeddings {
    pub dim: usize,
    pub step: f64,
    pub from: f64,
    pub data: Vec<f32>,
}

/// Which execution providers the user allows.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderMode {
    #[default]
    Auto,
    Gpu,
    Cpu,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Settings {
    #[serde(default)]
    pub provider: ProviderMode,
    /// Windows per inference call on a GPU (32–512).
    #[serde(default = "Settings::default_gpu_batch")]
    pub gpu_batch: usize,
    /// Windows per inference call on the CPU.
    #[serde(default = "Settings::default_cpu_batch")]
    pub cpu_batch: usize,
    /// Number of CPU sessions (logical cores shared between them); 0 = automatic (physical cores ÷ 3).
    #[serde(default)]
    pub cpu_sessions: usize,
    /// Use the FP16 model files on a GPU. Off by default: measured on a GTX 1650 (2026-12-17) FP32 was faster
    /// (669× vs 534× realtime), and Chirpity is wrong in FP16 on CUDA (see registry::FP16_WRONG_ON_GPU).
    #[serde(default)]
    pub fp16_on_gpu: bool,
}

impl Settings {
    fn default_gpu_batch() -> usize {
        128
    }
    fn default_cpu_batch() -> usize {
        16
    }
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            provider: ProviderMode::Auto,
            gpu_batch: 128,
            cpu_batch: 16,
            cpu_sessions: 0,
            fp16_on_gpu: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct EngineStatus {
    pub available: bool,
    /// Provider analyses run on, e.g. "CUDAExecutionProvider", or "" when unavailable.
    pub provider: String,
    /// Providers this build can use.
    pub providers: Vec<String>,
    /// Human description, e.g. "GPU: NVIDIA GeForce GTX 1650 via CUDA".
    pub device: String,
    pub cores: usize,
    pub physical_cores: usize,
    pub version: String,
    pub runtime: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub sample_rate: u32,
    pub window_samples: usize,
    pub classes: usize,
    pub labels_url: String,
    pub licence: String,
    pub source: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct BenchRow {
    pub provider: String,
    pub precision: String,
    pub batch: usize,
    pub sessions: usize,
    pub x_realtime: f32,
    pub x_realtime_inference: f32,
    pub first_result_ms: f32,
    pub max_rss_mb: f32,
}
