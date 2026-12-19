//! The NVIDIA GPU pack: the CUDA 12 and cuDNN 9 libraries the CUDA execution provider needs (ADR-016).
//!
//! The installers ship the CUDA build of ONNX Runtime, but not NVIDIA's libraries (about 2 GB). On request the app
//! downloads them from NVIDIA's redistributable archives (developer.download.nvidia.com), checks each archive against
//! the SHA-256 pinned here, keeps only the libraries it needs and stores them in its data folder. At start-up, and
//! right after an install, [`preload`] loads them by absolute path, so ONNX Runtime's CUDA provider finds them without
//! `LD_LIBRARY_PATH`/`PATH` (the loader reuses a library that is already loaded under the same name).
//!
//! The NVIDIA driver itself is not part of the pack: it needs administrator rights and comes from the system.

use crate::error::{Error, Result};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

/// Version of the pack; a folder with this name under the pack dir holds it.
pub const PACK_VERSION: &str = "cuda-12.9.1-cudnn-9.29.0";
/// Lowest CUDA version the driver must support (`cuDriverGetVersion`, 12000 = 12.0).
const MIN_DRIVER_CUDA: i32 = 12000;
const BASE_CUDA: &str = "https://developer.download.nvidia.com/compute/cuda/redist/";
const BASE_CUDNN: &str = "https://developer.download.nvidia.com/compute/cudnn/redist/";

/// One archive of the pack. Digests and sizes are from NVIDIA's redistrib_12.9.1.json and redistrib_9.29.0.json.
pub struct Archive {
    pub name: &'static str,
    pub url: String,
    pub sha256: &'static str,
    pub size: u64,
    /// File names (or prefixes ending in `*`) to keep from the archive's lib/ or bin/ folder.
    pub keep: &'static [&'static str],
    /// The files that make this part usable when it is already on the computer (ADR-026); empty = always fetched.
    pub files: &'static [&'static str],
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn archives() -> Vec<Archive> {
    vec![
        Archive {
            name: "CUDA runtime 12.9",
            url: format!("{BASE_CUDA}cuda_cudart/linux-x86_64/cuda_cudart-linux-x86_64-12.9.79-archive.tar.xz"),
            sha256: "1f6ad42d4f530b24bfa35894ccf6b7209d2354f59101fd62ec4a6192a184ce99",
            size: 1_700_000,
            keep: &["libcudart.so.12*"],
            files: &["libcudart.so.12"],
        },
        Archive {
            name: "cuBLAS 12.9",
            url: format!("{BASE_CUDA}libcublas/linux-x86_64/libcublas-linux-x86_64-12.9.1.4-archive.tar.xz"),
            sha256: "546addc4a9d82b8f23aa9ba9274b6bc0429a63008a31c759884ac24880796057",
            size: 934_000_000,
            keep: &["libcublas.so.12*", "libcublasLt.so.12*"],
            files: &["libcublas.so.12", "libcublasLt.so.12"],
        },
        Archive {
            name: "cuRAND 10.3",
            url: format!("{BASE_CUDA}libcurand/linux-x86_64/libcurand-linux-x86_64-10.3.10.19-archive.tar.xz"),
            sha256: "48281b4caadb1cf790d44ac76b23c77d06f474c0b1799814f314aafec9258ad6",
            size: 90_000_000,
            keep: &["libcurand.so.10*"],
            files: &["libcurand.so.10"],
        },
        Archive {
            name: "cuDNN 9.29",
            url: format!("{BASE_CUDNN}cudnn/linux-x86_64/cudnn-linux-x86_64-9.29.0.40_cuda12-archive.tar.xz"),
            sha256: "d941ed10c4e61ad05e6d13d6047bb5bba5d2be0d2385acc38bf238ae870f3226",
            size: 1_013_000_000,
            keep: &["libcudnn.so.9*", "libcudnn_*.so.9*"],
            files: &[
                "libcudnn.so.9",
                "libcudnn_graph.so.9",
                "libcudnn_ops.so.9",
                "libcudnn_cnn.so.9",
                "libcudnn_heuristic.so.9",
                "libcudnn_engines_precompiled.so.9",
            ],
        },
    ]
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
pub fn archives() -> Vec<Archive> {
    vec![
        Archive {
            name: "CUDA runtime 12.9",
            url: format!("{BASE_CUDA}cuda_cudart/windows-x86_64/cuda_cudart-windows-x86_64-12.9.79-archive.zip"),
            sha256: "179e9c43b0735ffe67207b3da556eb5a0c50f3047961882b7657d3b822d34ef8",
            size: 4_000_000,
            keep: &["cudart64_12.dll"],
            files: &["cudart64_12.dll"],
        },
        Archive {
            name: "cuBLAS 12.9",
            url: format!("{BASE_CUDA}libcublas/windows-x86_64/libcublas-windows-x86_64-12.9.1.4-archive.zip"),
            sha256: "d534d98b0b453a98914dbf3adf47d7e84b55037abf02f87466439e1dcef581ed",
            size: 550_000_000,
            keep: &["cublas64_12.dll", "cublasLt64_12.dll"],
            files: &["cublas64_12.dll", "cublasLt64_12.dll"],
        },
        Archive {
            name: "cuRAND 10.3",
            url: format!("{BASE_CUDA}libcurand/windows-x86_64/libcurand-windows-x86_64-10.3.10.19-archive.zip"),
            sha256: "d0411f0b8c07e90d0fb6e01bfa7a54c9cb80f2ddf67e4ded2d96a50e19aadad6",
            size: 68_000_000,
            keep: &["curand64_10.dll"],
            files: &["curand64_10.dll"],
        },
        Archive {
            name: "cuDNN 9.29",
            url: format!("{BASE_CUDNN}cudnn/windows-x86_64/cudnn-windows-x86_64-9.29.0.40_cuda12-archive.zip"),
            sha256: "f7329baaed1fcbd950ac3375574c0ce6c540d71abe7895073920a0517b6c7e2d",
            size: 1_888_000_000,
            keep: &["cudnn64_9.dll", "cudnn_*64_9.dll"],
            files: &[
                "cudnn64_9.dll",
                "cudnn_graph64_9.dll",
                "cudnn_ops64_9.dll",
                "cudnn_cnn64_9.dll",
                "cudnn_heuristic64_9.dll",
                "cudnn_engines_precompiled64_9.dll",
            ],
        },
    ]
}

/// No pack on other platforms (macOS uses CoreML; NVIDIA publishes no CUDA 12 for Linux on ARM desktops here).
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "x86_64")
)))]
pub fn archives() -> Vec<Archive> {
    Vec::new()
}

/// Load order: dependencies before the libraries that need them. The cuDNN sub-libraries are loaded by cuDNN
/// itself on demand; preloading them is best effort.
#[cfg(not(windows))]
const REQUIRED: &[&str] = &[
    "libcudart.so.12",
    "libcublasLt.so.12",
    "libcublas.so.12",
    "libcurand.so.10",
    "libcudnn.so.9",
];
#[cfg(not(windows))]
const OPTIONAL: &[&str] = &[
    "libcudnn_graph.so.9",
    "libcudnn_ops.so.9",
    "libcudnn_heuristic.so.9",
    "libcudnn_cnn.so.9",
    "libcudnn_adv.so.9",
    "libcudnn_engines_precompiled.so.9",
    "libcudnn_engines_runtime_compiled.so.9",
];
#[cfg(windows)]
const REQUIRED: &[&str] = &[
    "cudart64_12.dll",
    "cublasLt64_12.dll",
    "cublas64_12.dll",
    "curand64_10.dll",
    "cudnn64_9.dll",
];
#[cfg(windows)]
const OPTIONAL: &[&str] = &[
    "cudnn_graph64_9.dll",
    "cudnn_ops64_9.dll",
    "cudnn_heuristic64_9.dll",
    "cudnn_cnn64_9.dll",
    "cudnn_adv64_9.dll",
    "cudnn_engines_precompiled64_9.dll",
    "cudnn_engines_runtime_compiled64_9.dll",
];

/// ONNX Runtime built with the CUDA provider (ADR-025): not in the installers, which carry the small CPU build. It is
/// part of the GPU pack and kept in its own folder, so a pack from before keeps its NVIDIA libraries. Digests are the
/// ones GitHub shows for the release (as in tools/fetch_ort.py).
pub const ORT_GPU_VERSION: &str = "onnxruntime-1.31.1-cuda12";

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn ort_archive() -> Option<Archive> {
    Some(Archive {
        name: "ONNX Runtime 1.31.1 (CUDA 12)",
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.31.1/onnxruntime-linux-x64-gpu_cuda12-1.31.1.tgz".into(),
        sha256: "57cd51f677eca19a269cdba31b0c16c15d73a8feea41f170aa8b750447ab1f70",
        size: 450_233_079,
        keep: &["libonnxruntime.so*", "libonnxruntime_providers_cuda.so", "libonnxruntime_providers_shared.so"],
        files: &[],
    })
}
#[cfg(all(windows, target_arch = "x86_64"))]
fn ort_archive() -> Option<Archive> {
    Some(Archive {
        name: "ONNX Runtime 1.31.1 (CUDA 12)",
        url: "https://github.com/microsoft/onnxruntime/releases/download/v1.31.1/onnxruntime-win-x64-gpu_cuda12-1.31.1.zip".into(),
        sha256: "5cbf65edc93dc7bb3296249b1b6e1b2228e575902af64d6163d0da2103cef9d5",
        size: 392_924_457,
        keep: &["onnxruntime.dll", "onnxruntime_providers_cuda.dll", "onnxruntime_providers_shared.dll"],
        files: &[],
    })
}
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64")
)))]
fn ort_archive() -> Option<Archive> {
    None
}

#[cfg(windows)]
const ORT_LIB: &str = "onnxruntime.dll";
#[cfg(not(windows))]
const ORT_LIB: &str = "libonnxruntime.so.1.31.1";

fn ort_dir(pack_dir: &Path) -> PathBuf {
    pack_dir.join(ORT_GPU_VERSION)
}

fn ort_installed(pack_dir: &Path) -> bool {
    ort_dir(pack_dir).join("ort.json").exists()
}

/// The folder with ONNX Runtime for CUDA, when it is installed: the engine looks there first.
pub fn ort_runtime_dir(pack_dir: &Path) -> Option<PathBuf> {
    ort_installed(pack_dir).then(|| ort_dir(pack_dir))
}

/// What the System page shows about the pack.
#[derive(Clone, Debug, Serialize, Default)]
pub struct GpuPackStatus {
    /// This build has the CUDA provider and NVIDIA publishes the pack for this platform.
    pub supported: bool,
    /// An NVIDIA driver was found (libcuda / nvcuda.dll).
    pub driver: bool,
    /// Highest CUDA version the driver supports, e.g. "13.0".
    pub driver_cuda: String,
    /// The driver is new enough for CUDA 12.
    pub driver_ok: bool,
    /// First GPU's name, e.g. "NVIDIA GeForce GTX 1650".
    pub device: String,
    pub installed: bool,
    /// The libraries are loaded in this process.
    pub loaded: bool,
    pub version: String,
    /// Bytes to download / bytes the installed pack takes.
    pub download_bytes: u64,
    pub disk_bytes: u64,
    pub message: String,
    /// Installed, but this process runs the ONNX Runtime it started with: the program must be restarted.
    pub restart: bool,
    /// Parts already on the computer that are (or would be) used from there: "cuDNN 9.29 – /opt/resolve/libs".
    pub reused: Vec<String>,
}

/// Progress of an install: phase is "download", "verify", "extract" or "done".
#[derive(Clone, Debug, Serialize)]
pub struct GpuPackProgress {
    pub phase: String,
    pub archive: String,
    pub index: usize,
    pub count: usize,
    pub done: u64,
    pub total: u64,
}

static LOADED: AtomicBool = AtomicBool::new(false);

fn installed_dir(pack_dir: &Path) -> PathBuf {
    pack_dir.join(PACK_VERSION)
}

fn is_installed(pack_dir: &Path) -> bool {
    let dir = installed_dir(pack_dir);
    // a part reused from elsewhere on the computer must still be there (another program may have removed it)
    dir.join("pack.json").exists()
        && archives().iter().all(|a| {
            a.files.iter().all(|f| dir.join(f).exists())
                || system_parts(pack_dir)
                    .iter()
                    .any(|(n, d)| n == a.name && a.files.iter().all(|f| d.join(f).exists()))
        })
}

/// Parts of the pack that are used from elsewhere on the computer: (archive name, folder), from pack.json.
fn system_parts(pack_dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(text) = std::fs::read_to_string(installed_dir(pack_dir).join("pack.json")) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Vec::new();
    };
    v.get("system")
        .and_then(|s| s.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, d)| d.as_str().map(|d| (k.clone(), PathBuf::from(d))))
                .collect()
        })
        .unwrap_or_default()
}

/// Folders where CUDA 12 and cuDNN 9 may already be (ADR-026): the toolkit, the distribution, conda, pip's nvidia-*
/// wheels, then programs known to ship complete sets. Only existing folders, each once, in this order.
fn search_dirs() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    #[cfg(not(windows))]
    {
        for k in ["CUDA_PATH", "CUDA_HOME", "CUDNN_PATH"] {
            if let Some(p) = env(k) {
                out.push(p.join("lib64"));
                out.push(p.join("lib"));
            }
        }
        if let Some(p) = env("CONDA_PREFIX") {
            out.push(p.join("lib"));
        }
        let home = env("HOME")
            .map(|h| h.to_string_lossy().into_owned())
            .unwrap_or_default();
        for pattern in [
            "/usr/local/cuda/lib64".to_string(),
            "/usr/local/cuda-12*/lib64".into(),
            "/opt/cuda/lib64".into(),
            "/usr/lib/x86_64-linux-gnu".into(),
            "/usr/lib64".into(),
            "/usr/lib".into(),
            "/usr/local/lib".into(),
            format!("{home}/.local/lib/python3*/site-packages/nvidia/*/lib"),
            "/usr/lib/python3*/site-packages/nvidia/*/lib".into(),
            "/usr/lib64/python3*/site-packages/nvidia/*/lib".into(),
            "/usr/local/lib/python3*/dist-packages/nvidia/*/lib".into(),
            "/usr/lib/python3/dist-packages/nvidia/*/lib".into(),
            "/opt/resolve/libs".into(),
            "/usr/local/lib/ollama/cuda_v12".into(),
            "/usr/lib/ollama/cuda_v12".into(),
        ] {
            out.extend(expand(&pattern));
        }
    }
    #[cfg(windows)]
    {
        if let Some(p) = env("CUDA_PATH") {
            out.push(p.join("bin"));
        }
        for (k, v) in std::env::vars_os() {
            if k.to_string_lossy().starts_with("CUDA_PATH_V12") {
                out.push(PathBuf::from(v).join("bin"));
            }
        }
        for pattern in [
            "C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v12*/bin",
            "C:/Program Files/NVIDIA/CUDNN/v9*/bin/12*",
            "C:/Program Files/NVIDIA/CUDNN/v9*/bin",
        ] {
            out.extend(expand(pattern));
        }
        if let Some(path) = env("PATH") {
            out.extend(std::env::split_paths(&path));
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|d| d.is_dir() && seen.insert(d.clone()));
    out
}

/// A path pattern with `*` in some components (glob() rules per component), expanded to the folders that exist.
fn expand(pattern: &str) -> Vec<PathBuf> {
    let mut cur: Vec<PathBuf> = vec![PathBuf::new()];
    for (i, comp) in pattern.split('/').enumerate() {
        if comp.is_empty() {
            if i == 0 {
                cur = vec![PathBuf::from("/")];
            }
            continue;
        }
        if !comp.contains('*') {
            for p in cur.iter_mut() {
                p.push(comp);
            }
            continue;
        }
        let mut next = Vec::new();
        for p in &cur {
            if let Ok(rd) = std::fs::read_dir(p) {
                let mut names: Vec<_> = rd
                    .flatten()
                    .filter(|e| glob(comp, &e.file_name().to_string_lossy()))
                    .map(|e| e.path())
                    .collect();
                names.sort();
                names.reverse(); // newest version first
                next.extend(names);
            }
        }
        cur = next;
    }
    cur.into_iter().filter(|p| p.is_dir()).collect()
}

/// "cuDNN 9.29" → "cuDNN 9".
fn major_only(name: &str) -> String {
    match name.rsplit_once(' ') {
        Some((head, v)) if v.chars().next().is_some_and(|c| c.is_ascii_digit()) => {
            format!("{head} {}", v.split('.').next().unwrap_or(v))
        }
        _ => name.to_string(),
    }
}

/// The first folder on the computer that has every file of part `a`.
fn find_on_computer(a: &Archive) -> Option<PathBuf> {
    if a.files.is_empty() {
        return None;
    }
    search_dirs()
        .into_iter()
        .find(|d| a.files.iter().all(|f| d.join(f).exists()))
}

/// Where library `name` of the pack is: the pack's own folder, else a part reused from the computer.
fn lib_path(pack_dir: &Path, name: &str) -> Option<PathBuf> {
    let own = installed_dir(pack_dir).join(name);
    if own.exists() {
        return Some(own);
    }
    system_parts(pack_dir)
        .into_iter()
        .map(|(_, d)| d.join(name))
        .find(|p| p.exists())
}

fn dir_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

/// Pack and driver state. `cuda_build`: the engine was compiled with the CUDA provider.
pub fn status(pack_dir: &Path, cuda_build: bool) -> GpuPackStatus {
    let archives = archives();
    let nvidia = is_installed(pack_dir);
    let ort = ort_installed(pack_dir) || ort_archive().is_none();
    let reused: Vec<(String, PathBuf)> = if nvidia {
        system_parts(pack_dir)
    } else {
        archives
            .iter()
            .filter_map(|a| find_on_computer(a).map(|d| (a.name.to_string(), d)))
            .collect()
    };
    let missing: u64 = archives
        .iter()
        .filter(|a| !reused.iter().any(|(n, _)| n == a.name))
        .map(|a| a.size)
        .sum();
    let mut s = GpuPackStatus {
        supported: cuda_build && !archives.is_empty(),
        version: PACK_VERSION.to_string(),
        // "cuBLAS 12" and not "cuBLAS 12.9": a copy found on the computer may be another minor version
        reused: reused
            .iter()
            .map(|(n, d)| format!("{} – {}", major_only(n), d.display()))
            .collect(),
        download_bytes: (if nvidia { 0 } else { missing })
            + (if ort {
                0
            } else {
                ort_archive().map(|a| a.size).unwrap_or(0)
            }),
        installed: nvidia && ort,
        loaded: LOADED.load(Ordering::Relaxed),
        ..Default::default()
    };
    if s.installed {
        s.disk_bytes = dir_size(&installed_dir(pack_dir)) + dir_size(&ort_dir(pack_dir));
        // the runtime is loaded once per process: a pack installed while the program ran needs a restart
        s.restart =
            ort_archive().is_some() && !crate::runtime::loaded_path().is_some_and(|p| p.starts_with(ort_dir(pack_dir)));
    }
    match driver::probe() {
        Some(d) => {
            s.driver = true;
            s.driver_cuda = format!("{}.{}", d.cuda / 1000, (d.cuda % 1000) / 10);
            s.driver_ok = d.cuda >= MIN_DRIVER_CUDA;
            s.device = d.device;
        }
        None => s.message = "Ingen NVIDIA-driver fundet".into(),
    }
    if s.driver && !s.driver_ok {
        s.message = format!(
            "NVIDIA-driveren understøtter kun CUDA {}; GPU-pakken kræver en driver til CUDA 12 eller nyere",
            s.driver_cuda
        );
    }
    s
}

/// Loads the installed pack's libraries into the process. Returns false when no pack is installed.
pub fn preload(pack_dir: &Path) -> Result<bool> {
    if !is_installed(pack_dir) {
        return Ok(false);
    }
    if LOADED.load(Ordering::Relaxed) {
        return Ok(true);
    }
    let dir = installed_dir(pack_dir);
    for name in REQUIRED {
        let path = lib_path(pack_dir, name).ok_or_else(|| Error::RuntimeUnavailable {
            reason: format!("GPU-pakken: {name} findes ikke længere"),
        })?;
        ort::util::preload_dylib(&path).map_err(|e| Error::RuntimeUnavailable {
            reason: format!("GPU-pakken: {name} kunne ikke indlæses: {e}"),
        })?;
    }
    for name in OPTIONAL {
        if let Some(path) = lib_path(pack_dir, name) {
            if let Err(e) = ort::util::preload_dylib(path) {
                tracing::debug!("GPU pack: optional {name} not loaded: {e}");
            }
        }
    }
    LOADED.store(true, Ordering::Relaxed);
    tracing::info!(dir = %dir.display(), "NVIDIA GPU pack loaded");
    Ok(true)
}

/// Removes the pack (all versions and partial downloads). The libraries stay loaded until the program restarts.
pub fn remove(pack_dir: &Path) -> Result<()> {
    if pack_dir.exists() {
        std::fs::remove_dir_all(pack_dir).map_err(|e| Error::GpuPack(e.to_string()))?;
    }
    Ok(())
}

fn io(e: impl std::fmt::Display) -> Error {
    Error::GpuPack(e.to_string())
}

/// Downloads, checks and unpacks the pack into `pack_dir`/PACK_VERSION. Partial downloads are resumed. Older
/// versions are removed when the new one is complete.
/// `own`: fetch every NVIDIA part from NVIDIA even when the computer already has it (when the reused libraries do not
/// work with the graphics card).
pub fn install(
    pack_dir: &Path,
    own: bool,
    token: &CancellationToken,
    progress: &dyn Fn(GpuPackProgress),
) -> Result<()> {
    if archives().is_empty() {
        return Err(Error::GpuPack("findes ikke til denne platform".into()));
    }
    if !is_installed(pack_dir) || (own && !system_parts(pack_dir).is_empty()) {
        install_nvidia(pack_dir, own, token, progress)?;
    }
    if let Some(a) = ort_archive().filter(|_| !ort_installed(pack_dir)) {
        install_ort(pack_dir, &a, token, progress)?;
    }
    let _ = std::fs::remove_dir_all(pack_dir.join("downloads"));
    progress(GpuPackProgress {
        phase: "done".into(),
        archive: String::new(),
        index: 1,
        count: 1,
        done: 1,
        total: 1,
    });
    Ok(())
}

/// ONNX Runtime for CUDA into its own folder of the pack.
fn install_ort(
    pack_dir: &Path,
    a: &Archive,
    token: &CancellationToken,
    progress: &dyn Fn(GpuPackProgress),
) -> Result<()> {
    let downloads = pack_dir.join("downloads");
    let staging = pack_dir.join(format!("{ORT_GPU_VERSION}.tmp"));
    std::fs::create_dir_all(&downloads).map_err(io)?;
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(io)?;
    let file = downloads.join(a.url.rsplit('/').next().unwrap_or("onnxruntime"));
    let report = |phase: &str, done: u64, total: u64| {
        progress(GpuPackProgress {
            phase: phase.into(),
            archive: a.name.into(),
            index: 0,
            count: 1,
            done,
            total,
        })
    };
    download(a, &file, token, &|d, t| report("download", d, t))?;
    report("extract", 0, 1);
    extract(&file, &staging, a.keep, token)?;
    if !staging.join(ORT_LIB).exists() {
        return Err(Error::GpuPack(format!("{ORT_LIB} mangler i ONNX Runtime-arkivet")));
    }
    std::fs::write(
        staging.join("ort.json"),
        serde_json::json!({"url": a.url, "sha256": a.sha256}).to_string(),
    )
    .map_err(io)?;
    let dest = ort_dir(pack_dir);
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&staging, &dest).map_err(io)?;
    let _ = std::fs::remove_file(&file);
    report("extract", 1, 1);
    Ok(())
}

/// CUDA and cuDNN from NVIDIA into `pack_dir`/PACK_VERSION.
fn install_nvidia(
    pack_dir: &Path,
    own: bool,
    token: &CancellationToken,
    progress: &dyn Fn(GpuPackProgress),
) -> Result<()> {
    let archives = archives();
    // parts already on the computer are used from where they are (ADR-026)
    let found: Vec<(&Archive, PathBuf)> = if own {
        Vec::new()
    } else {
        archives
            .iter()
            .filter_map(|a| find_on_computer(a).map(|d| (a, d)))
            .collect()
    };
    let downloads = pack_dir.join("downloads");
    let staging = pack_dir.join(format!("{PACK_VERSION}.tmp"));
    std::fs::create_dir_all(&downloads).map_err(io)?;
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(io)?;
    let todo: Vec<&Archive> = archives
        .iter()
        .filter(|a| !found.iter().any(|(f, _)| f.name == a.name))
        .collect();
    let count = todo.len();
    for (a, d) in &found {
        tracing::info!(part = a.name, dir = %d.display(), "GPU pack: using the copy already on this computer");
    }
    for (index, a) in todo.iter().enumerate() {
        let file = downloads.join(a.url.rsplit('/').next().unwrap_or("archive"));
        let report = |phase: &str, done: u64, total: u64| {
            progress(GpuPackProgress {
                phase: phase.into(),
                archive: a.name.into(),
                index,
                count,
                done,
                total,
            })
        };
        download(a, &file, token, &|d, t| report("download", d, t))?;
        report("extract", 0, 1);
        extract(&file, &staging, a.keep, token)?;
        let _ = std::fs::remove_file(&file);
        report("extract", 1, 1);
    }
    for name in REQUIRED {
        if !staging.join(name).exists() && !found.iter().any(|(_, d)| d.join(name).exists()) {
            return Err(Error::GpuPack(format!("{name} mangler i NVIDIA's arkiv")));
        }
    }
    let system: serde_json::Map<String, serde_json::Value> = found
        .iter()
        .map(|(a, d)| {
            (
                a.name.to_string(),
                serde_json::Value::String(d.to_string_lossy().into_owned()),
            )
        })
        .collect();
    let meta = serde_json::json!({
        "version": PACK_VERSION,
        "archives": todo.iter().map(|a| serde_json::json!({"url": a.url, "sha256": a.sha256})).collect::<Vec<_>>(),
        "system": system,
        "licence": "NVIDIA CUDA Toolkit EULA and NVIDIA cuDNN Software License Agreement",
    });
    std::fs::write(staging.join("pack.json"), meta.to_string()).map_err(io)?;
    let dest = installed_dir(pack_dir);
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&staging, &dest).map_err(io)?;
    // older pack versions
    if let Ok(rd) = std::fs::read_dir(pack_dir) {
        for e in rd.flatten() {
            let n = e.file_name();
            if n != PACK_VERSION && n != ORT_GPU_VERSION && n != "downloads" && e.path().is_dir() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
    Ok(())
}

/// One file to fetch: where from and the SHA-256 it must have (`size` only for progress before the server answers).
pub(crate) struct Fetch<'a> {
    pub name: &'a str,
    pub url: &'a str,
    pub sha256: &'a str,
    pub size: u64,
}

/// Streams `a` to `file` (resuming a `.part`), hashing as it goes; fails on a digest mismatch.
pub(crate) fn download(a: &Archive, file: &Path, token: &CancellationToken, progress: &dyn Fn(u64, u64)) -> Result<()> {
    let f = Fetch {
        name: a.name,
        url: &a.url,
        sha256: a.sha256,
        size: a.size,
    };
    download_file(&f, file, token, progress)
}

pub(crate) fn download_file(
    a: &Fetch,
    file: &Path,
    token: &CancellationToken,
    progress: &dyn Fn(u64, u64),
) -> Result<()> {
    use sha2::{Digest, Sha256};
    let part = file.with_extension("part");
    let mut hasher = Sha256::new();
    let mut have = 0u64;
    if file.exists() {
        // finished earlier but not unpacked: check again
        let mut f = std::fs::File::open(file).map_err(io)?;
        std::io::copy(&mut f, &mut hasher).map_err(io)?;
        if hex::encode(hasher.finalize()) == a.sha256 {
            return Ok(());
        }
        let _ = std::fs::remove_file(file);
        hasher = Sha256::new();
    }
    if let Ok(mut f) = std::fs::File::open(&part) {
        have = std::io::copy(&mut f, &mut hasher).map_err(io)?;
    }
    // ring is deprecated in rustls only for lacking post-quantum key exchange; this is a public download that is
    // checked against a pinned SHA-256 anyway
    #[allow(deprecated)]
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(rustls::crypto::ring::default_provider()))
        .build();
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_connect(Some(std::time::Duration::from_secs(20)))
        .timeout_recv_body(None)
        .user_agent(concat!("nattraek/", env!("CARGO_PKG_VERSION")))
        .build()
        .into();
    let mut req = agent.get(a.url);
    if have > 0 {
        req = req.header("Range", &format!("bytes={have}-"));
    }
    let resp = req.call().map_err(|e| Error::GpuPack(format!("{}: {e}", a.name)))?;
    let resumed = resp.status().as_u16() == 206;
    let mut out = if resumed {
        std::fs::OpenOptions::new().append(true).open(&part).map_err(io)?
    } else {
        have = 0;
        hasher = Sha256::new();
        std::fs::File::create(&part).map_err(io)?
    };
    let total = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .map(|n| n + have)
        .unwrap_or(a.size);
    let mut body = resp.into_body().into_reader();
    let mut buf = vec![0u8; 1 << 20];
    let mut last = std::time::Instant::now();
    progress(have, total);
    loop {
        if token.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let n = body
            .read(&mut buf)
            .map_err(|e| Error::GpuPack(format!("{}: {e}", a.name)))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).map_err(io)?;
        hasher.update(&buf[..n]);
        have += n as u64;
        if last.elapsed() > std::time::Duration::from_millis(250) {
            progress(have, total);
            last = std::time::Instant::now();
        }
    }
    out.flush().map_err(io)?;
    drop(out);
    progress(have, total);
    let got = hex::encode(hasher.finalize());
    if got != a.sha256 {
        let _ = std::fs::remove_file(&part);
        return Err(Error::GpuPack(format!(
            "{}: kontrolsummen passer ikke (fik {got}); filen er slettet, prøv igen",
            a.name
        )));
    }
    std::fs::rename(&part, file).map_err(io)?;
    Ok(())
}

/// `*` matches any run of characters.
fn glob(pattern: &str, name: &str) -> bool {
    let mut parts = pattern.split('*');
    let first = parts.next().unwrap_or("");
    let Some(mut rest) = name.strip_prefix(first) else {
        return false;
    };
    let parts: Vec<&str> = parts.collect();
    let Some((last, middle)) = parts.split_last() else {
        return rest.is_empty();
    };
    for p in middle {
        match rest.find(p) {
            Some(i) => rest = &rest[i + p.len()..],
            None => return false,
        }
    }
    rest.ends_with(last)
}

fn wanted(name: &str, keep: &[&str]) -> bool {
    keep.iter().any(|k| glob(k, name))
}

/// Copies the kept libraries (flat, by file name) out of a .tar.xz or .zip archive.
fn extract(archive: &Path, dest: &Path, keep: &[&str], token: &CancellationToken) -> Result<()> {
    let f = std::fs::File::open(archive).map_err(io)?;
    let name = archive.to_string_lossy();
    if name.ends_with(".tgz") || name.ends_with(".tar.gz") {
        let mut t = tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(f)));
        return untar(&mut t, dest, keep, token);
    }
    if name.ends_with(".zip") {
        let mut z = zip::ZipArchive::new(f).map_err(io)?;
        for i in 0..z.len() {
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let mut e = z.by_index(i).map_err(io)?;
            let base = e.name().map_err(io)?.rsplit('/').next().unwrap_or("").to_string();
            if e.is_file() && wanted(&base, keep) {
                let mut out = std::fs::File::create(dest.join(&base)).map_err(io)?;
                std::io::copy(&mut e, &mut out).map_err(io)?;
            }
        }
    } else {
        let xz = liblzma::read::XzDecoder::new_multi_decoder(std::io::BufReader::new(f));
        let mut t = tar::Archive::new(xz);
        untar(&mut t, dest, keep, token)?;
    }
    Ok(())
}

/// Copies the kept files (flat, by file name; symbolic links too) out of a tar stream.
fn untar<R: std::io::Read>(
    t: &mut tar::Archive<R>,
    dest: &Path,
    keep: &[&str],
    token: &CancellationToken,
) -> Result<()> {
    {
        for e in t.entries().map_err(io)? {
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let mut e = e.map_err(io)?;
            let path = e.path().map_err(io)?.into_owned();
            let base = path
                .file_name()
                .map(|b| b.to_string_lossy().into_owned())
                .unwrap_or_default();
            let kind = e.header().entry_type();
            if (kind.is_file() || kind.is_symlink()) && wanted(&base, keep) {
                let target = dest.join(&base);
                let _ = std::fs::remove_file(&target);
                e.unpack(&target).map_err(io)?;
            }
        }
    }
    Ok(())
}

/// The NVIDIA driver API, loaded only to ask for its CUDA version and the first GPU's name.
mod driver {
    use std::ffi::{c_char, c_int, c_uint};

    pub struct Driver {
        pub cuda: i32,
        pub device: String,
    }

    #[cfg(windows)]
    const LIB: &str = "nvcuda.dll";
    #[cfg(not(windows))]
    const LIB: &str = "libcuda.so.1";

    pub fn probe() -> Option<Driver> {
        if cfg!(target_os = "macos") {
            return None;
        }
        // SAFETY: the driver library and its documented C entry points; the library stays loaded for the process
        // (the CUDA provider loads it again anyway).
        unsafe {
            let lib = libloading::Library::new(LIB).ok()?;
            let init: libloading::Symbol<unsafe extern "C" fn(c_uint) -> c_int> = lib.get(b"cuInit\0").ok()?;
            let version: libloading::Symbol<unsafe extern "C" fn(*mut c_int) -> c_int> =
                lib.get(b"cuDriverGetVersion\0").ok()?;
            let get: libloading::Symbol<unsafe extern "C" fn(*mut c_int, c_int) -> c_int> =
                lib.get(b"cuDeviceGet\0").ok()?;
            let name: libloading::Symbol<unsafe extern "C" fn(*mut c_char, c_int, c_int) -> c_int> =
                lib.get(b"cuDeviceGetName\0").ok()?;
            let mut v: c_int = 0;
            if version(&mut v) != 0 {
                return None;
            }
            let mut device = String::new();
            let mut dev: c_int = 0;
            if init(0) == 0 && get(&mut dev, 0) == 0 {
                let mut buf = [0 as c_char; 256];
                if name(buf.as_mut_ptr(), buf.len() as c_int, dev) == 0 {
                    device = std::ffi::CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned();
                }
            }
            std::mem::forget(lib);
            Some(Driver { cuda: v, device })
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn keep_patterns() {
        assert!(wanted("libcudnn.so.9", &["libcudnn.so.9*"]));
        assert!(wanted("libcudnn_ops.so.9.29.0", &["libcudnn_*.so.9*"]));
        assert!(!wanted("libcudnn_ops_static.a", &["libcudnn_*.so.9*"]));
        assert!(wanted("cublas64_12.dll", &["cublas64_12.dll"]));
        assert!(!wanted("cublas64_12.lib", &["cublas64_12.dll"]));
        assert!(wanted("libcudart.so.12", &["libcudart.so.12*"]));
        assert!(!wanted("libcudart_static.a", &["libcudart.so.12*"]));
    }

    #[test]
    fn pinned_archives_are_complete() {
        for a in archives() {
            assert_eq!(a.sha256.len(), 64, "{}", a.name);
            assert!(
                a.url.starts_with("https://developer.download.nvidia.com/"),
                "{}",
                a.name
            );
        }
    }

    #[test]
    fn versions_shown_as_major_only() {
        assert_eq!(major_only("cuDNN 9.29"), "cuDNN 9");
        assert_eq!(major_only("CUDA runtime 12.9"), "CUDA runtime 12");
        assert_eq!(major_only("ONNX Runtime"), "ONNX Runtime");
    }

    #[test]
    fn search_patterns_expand_to_existing_folders_newest_first() {
        let t = tempfile::tempdir().unwrap();
        for d in ["cuda-12.4/lib64", "cuda-12.8/lib64", "cuda-11.8/lib64", "other"] {
            std::fs::create_dir_all(t.path().join(d)).unwrap();
        }
        let pat = format!("{}/cuda-12*/lib64", t.path().display());
        let got = expand(&pat);
        assert_eq!(
            got,
            vec![t.path().join("cuda-12.8/lib64"), t.path().join("cuda-12.4/lib64")]
        );
        assert!(expand(&format!("{}/nope*/lib", t.path().display())).is_empty());
    }

    #[test]
    fn a_part_found_elsewhere_counts_only_while_it_is_there() {
        let t = tempfile::tempdir().unwrap();
        let pack = t.path().join("pack");
        let sys = t.path().join("sys");
        std::fs::create_dir_all(installed_dir(&pack)).unwrap();
        std::fs::create_dir_all(&sys).unwrap();
        let all = archives();
        if all.is_empty() {
            return;
        }
        // every part but cuRAND "found" in sys, cuRAND in the pack's own folder
        let mut system = serde_json::Map::new();
        for a in &all {
            let own = a.name.starts_with("cuRAND");
            for f in a.files {
                std::fs::write(if own { installed_dir(&pack).join(f) } else { sys.join(f) }, b"x").unwrap();
            }
            if !own {
                system.insert(a.name.into(), serde_json::Value::String(sys.to_string_lossy().into()));
            }
        }
        std::fs::write(
            installed_dir(&pack).join("pack.json"),
            serde_json::json!({"system": system}).to_string(),
        )
        .unwrap();
        assert!(is_installed(&pack));
        assert_eq!(system_parts(&pack).len(), all.len() - 1);
        // the other program removed its copy: the pack is no longer complete
        std::fs::remove_file(sys.join(all[0].files[0])).unwrap();
        assert!(!is_installed(&pack));
    }

    #[test]
    fn nothing_installed_in_an_empty_dir() {
        let d = std::env::temp_dir().join(format!("nattraek-pack-test-{}", std::process::id()));
        assert!(!status(&d, true).installed);
        assert!(!preload(&d).unwrap_or(true));
    }
}
