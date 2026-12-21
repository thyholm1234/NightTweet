//! App state: the engine, the file registry and the settings file.

use nattraek_core::{Engine, EngineConfig, Settings};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// A file the user chose (dialog, drag-and-drop, command line). The web view only ever sees the id.
#[derive(Clone, Debug, Serialize)]
pub struct FileInfo {
    pub id: String,
    pub name: String,
    pub size: u64,
    /// Seconds since the Unix epoch (like `File.lastModified`, in ms).
    pub modified_ms: u64,
}

#[derive(Default)]
pub struct FileRegistry {
    files: Mutex<HashMap<String, PathBuf>>,
    next: AtomicU64,
}

pub const AUDIO_EXT: &[&str] = &["wav", "wave", "flac", "mp3", "m4a", "aac", "mp4", "ogg", "oga", "opus"];

pub fn is_audio(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| AUDIO_EXT.contains(&e.to_ascii_lowercase().as_str()))
}

impl FileRegistry {
    /// Registers an audio file; folders are searched recursively. Anything else is ignored.
    pub fn add_path(&self, p: &Path, out: &mut Vec<FileInfo>, depth: usize) {
        let Ok(meta) = std::fs::metadata(p) else { return };
        if meta.is_dir() && depth < 8 {
            let mut entries: Vec<PathBuf> = std::fs::read_dir(p)
                .map(|d| d.flatten().map(|e| e.path()).collect())
                .unwrap_or_default();
            entries.sort();
            for e in entries {
                self.add_path(&e, out, depth + 1);
            }
        } else if meta.is_file() && is_audio(p) {
            let Ok(path) = p.canonicalize() else { return };
            let mut files = self.files.lock().unwrap_or_else(|e| e.into_inner());
            // the same path gets the same id
            let existing = files.iter().find(|(_, v)| **v == path).map(|(k, _)| k.clone());
            let id = existing.unwrap_or_else(|| {
                let n = self.next.fetch_add(1, Ordering::Relaxed);
                let t = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                format!("f{n}-{:x}", t & 0xffff_ffff_ffff)
            });
            files.insert(id.clone(), path.clone());
            out.push(FileInfo {
                id,
                name: path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                size: meta.len(),
                modified_ms: meta
                    .modified()
                    .ok()
                    .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            });
        }
    }

    pub fn add_all(&self, paths: &[PathBuf]) -> Vec<FileInfo> {
        let mut out = Vec::new();
        for p in paths {
            self.add_path(p, &mut out, 0);
        }
        out
    }

    pub fn path(&self, id: &str) -> Option<PathBuf> {
        self.files.lock().ok()?.get(id).cloned()
    }

    pub fn forget(&self, id: &str) {
        if let Ok(mut f) = self.files.lock() {
            f.remove(id);
        }
    }
}

/// A running "Share on the network" server.
pub struct ServerHandle {
    pub shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    pub port: u16,
    pub state: Arc<nattraek_server::AppState>,
}

pub struct AppState {
    pub engine: Arc<Engine>,
    pub resource_dir: Option<PathBuf>,
    pub server: Mutex<Option<ServerHandle>>,
    pub files: FileRegistry,
    /// Files from the command line of the first start, until the page asks for them (`files_startup`).
    pub startup_files: Mutex<Vec<FileInfo>>,
    /// Open decoders of compressed files shown in the page (`audio_read`).
    pub audio: Mutex<std::collections::HashMap<String, Box<dyn nattraek_core::audio::AudioSource>>>,
    pub config_dir: PathBuf,
    /// The NVIDIA GPU pack (app data dir/gpu-pack) and the install in progress, if any.
    pub gpu_pack_dir: PathBuf,
    pub gpu_pack_job: Mutex<Option<nattraek_core::CancellationToken>>,
    /// The model download in progress (one at a time).
    pub model_job: Mutex<Option<nattraek_core::CancellationToken>>,
    /// Last progress of the running installs, so a page opened later (tab change) can show and follow them.
    pub gpu_pack_progress: Arc<Mutex<Option<serde_json::Value>>>,
    pub model_progress: Arc<Mutex<Option<serde_json::Value>>>,
}

impl AppState {
    pub fn settings_path(&self) -> PathBuf {
        self.config_dir.join("settings.json")
    }
}

/// Folders searched for the ONNX Runtime library, then the model folder.
pub fn locate(resource_dir: Option<PathBuf>) -> (Vec<PathBuf>, PathBuf) {
    let dev_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut runtime = Vec::new();
    let mut models = std::env::var_os("NATTRAEK_MODELS").map(PathBuf::from);
    if let Some(r) = &resource_dir {
        runtime.push(r.join("ort"));
        runtime.push(r.join("resources").join("ort"));
        for m in [r.join("models"), r.join("resources").join("models")] {
            if models.is_none() && m.join("manifest.json").exists() {
                models = Some(m);
            }
        }
    }
    for v in ["cuda12", "cuda13", "cpu"] {
        runtime.push(dev_root.join(".ort").join(v).join("lib"));
    }
    (runtime, models.unwrap_or_else(|| dev_root.join("models")))
}

pub fn load_settings(path: &Path) -> Settings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn build(
    resource_dir: Option<PathBuf>,
    config_dir: PathBuf,
    cache_dir: Option<PathBuf>,
    gpu_pack_dir: PathBuf,
    download_dir: PathBuf,
) -> AppState {
    let (mut runtime_dirs, model_dir) = locate(resource_dir.clone());
    // ONNX Runtime for CUDA from the GPU pack before the CPU build in the installer (ADR-025)
    if let Some(d) = nattraek_core::gpu_pack::ort_runtime_dir(&gpu_pack_dir) {
        runtime_dirs.insert(0, d);
    }
    let settings = load_settings(&config_dir.join("settings.json"));
    let engine = Engine::new(EngineConfig {
        model_dir,
        runtime_dirs,
        cache_dir,
        gpu_pack_dir: Some(gpu_pack_dir.clone()),
        download_dir: Some(download_dir),
        settings,
    });
    AppState {
        engine: Arc::new(engine),
        resource_dir,
        server: Mutex::new(None),
        files: FileRegistry::default(),
        startup_files: Mutex::new(Vec::new()),
        audio: Mutex::new(std::collections::HashMap::new()),
        config_dir,
        gpu_pack_dir,
        gpu_pack_job: Mutex::new(None),
        model_job: Mutex::new(None),
        gpu_pack_progress: Arc::new(Mutex::new(None)),
        model_progress: Arc::new(Mutex::new(None)),
    }
}
