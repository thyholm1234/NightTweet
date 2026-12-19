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
        },
        Archive {
            name: "cuBLAS 12.9",
            url: format!("{BASE_CUDA}libcublas/linux-x86_64/libcublas-linux-x86_64-12.9.1.4-archive.tar.xz"),
            sha256: "546addc4a9d82b8f23aa9ba9274b6bc0429a63008a31c759884ac24880796057",
            size: 934_000_000,
            keep: &["libcublas.so.12*", "libcublasLt.so.12*"],
        },
        Archive {
            name: "cuRAND 10.3",
            url: format!("{BASE_CUDA}libcurand/linux-x86_64/libcurand-linux-x86_64-10.3.10.19-archive.tar.xz"),
            sha256: "48281b4caadb1cf790d44ac76b23c77d06f474c0b1799814f314aafec9258ad6",
            size: 90_000_000,
            keep: &["libcurand.so.10*"],
        },
        Archive {
            name: "cuDNN 9.29",
            url: format!("{BASE_CUDNN}cudnn/linux-x86_64/cudnn-linux-x86_64-9.29.0.40_cuda12-archive.tar.xz"),
            sha256: "d941ed10c4e61ad05e6d13d6047bb5bba5d2be0d2385acc38bf238ae870f3226",
            size: 1_013_000_000,
            keep: &["libcudnn.so.9*", "libcudnn_*.so.9*"],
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
        },
        Archive {
            name: "cuBLAS 12.9",
            url: format!("{BASE_CUDA}libcublas/windows-x86_64/libcublas-windows-x86_64-12.9.1.4-archive.zip"),
            sha256: "d534d98b0b453a98914dbf3adf47d7e84b55037abf02f87466439e1dcef581ed",
            size: 550_000_000,
            keep: &["cublas64_12.dll", "cublasLt64_12.dll"],
        },
        Archive {
            name: "cuRAND 10.3",
            url: format!("{BASE_CUDA}libcurand/windows-x86_64/libcurand-windows-x86_64-10.3.10.19-archive.zip"),
            sha256: "d0411f0b8c07e90d0fb6e01bfa7a54c9cb80f2ddf67e4ded2d96a50e19aadad6",
            size: 68_000_000,
            keep: &["curand64_10.dll"],
        },
        Archive {
            name: "cuDNN 9.29",
            url: format!("{BASE_CUDNN}cudnn/windows-x86_64/cudnn-windows-x86_64-9.29.0.40_cuda12-archive.zip"),
            sha256: "f7329baaed1fcbd950ac3375574c0ce6c540d71abe7895073920a0517b6c7e2d",
            size: 1_888_000_000,
            keep: &["cudnn64_9.dll", "cudnn_*64_9.dll"],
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
    installed_dir(pack_dir).join("pack.json").exists()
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
    let mut s = GpuPackStatus {
        supported: cuda_build && !archives.is_empty(),
        version: PACK_VERSION.to_string(),
        download_bytes: archives.iter().map(|a| a.size).sum(),
        installed: is_installed(pack_dir),
        loaded: LOADED.load(Ordering::Relaxed),
        ..Default::default()
    };
    if s.installed {
        s.disk_bytes = dir_size(&installed_dir(pack_dir));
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
        ort::util::preload_dylib(dir.join(name)).map_err(|e| Error::RuntimeUnavailable {
            reason: format!("GPU-pakken: {name} kunne ikke indlæses: {e}"),
        })?;
    }
    for name in OPTIONAL {
        if dir.join(name).exists() {
            if let Err(e) = ort::util::preload_dylib(dir.join(name)) {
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
pub fn install(pack_dir: &Path, token: &CancellationToken, progress: &dyn Fn(GpuPackProgress)) -> Result<()> {
    let archives = archives();
    if archives.is_empty() {
        return Err(Error::GpuPack("findes ikke til denne platform".into()));
    }
    let downloads = pack_dir.join("downloads");
    let staging = pack_dir.join(format!("{PACK_VERSION}.tmp"));
    std::fs::create_dir_all(&downloads).map_err(io)?;
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging).map_err(io)?;
    let count = archives.len();
    for (index, a) in archives.iter().enumerate() {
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
        if !staging.join(name).exists() {
            return Err(Error::GpuPack(format!("{name} mangler i NVIDIA's arkiv")));
        }
    }
    let meta = serde_json::json!({
        "version": PACK_VERSION,
        "archives": archives.iter().map(|a| serde_json::json!({"url": a.url, "sha256": a.sha256})).collect::<Vec<_>>(),
        "licence": "NVIDIA CUDA Toolkit EULA and NVIDIA cuDNN Software License Agreement",
    });
    std::fs::write(staging.join("pack.json"), meta.to_string()).map_err(io)?;
    let dest = installed_dir(pack_dir);
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&staging, &dest).map_err(io)?;
    let _ = std::fs::remove_dir_all(&downloads);
    // older pack versions
    if let Ok(rd) = std::fs::read_dir(pack_dir) {
        for e in rd.flatten() {
            if e.file_name() != PACK_VERSION && e.path().is_dir() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
    progress(GpuPackProgress {
        phase: "done".into(),
        archive: String::new(),
        index: count,
        count,
        done: 1,
        total: 1,
    });
    Ok(())
}

/// Streams `a` to `file` (resuming a `.part`), hashing as it goes; fails on a size or digest mismatch.
pub(crate) fn download(a: &Archive, file: &Path, token: &CancellationToken, progress: &dyn Fn(u64, u64)) -> Result<()> {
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
    let mut req = agent.get(&a.url);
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
    fn nothing_installed_in_an_empty_dir() {
        let d = std::env::temp_dir().join(format!("nattraek-pack-test-{}", std::process::id()));
        assert!(!status(&d, true).installed);
        assert!(!preload(&d).unwrap_or(true));
    }
}
