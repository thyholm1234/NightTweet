//! Finding and loading the ONNX Runtime library (`ort` with `load-dynamic`).
//!
//! Search order: `NATTRAEK_ORT_DYLIB`, the given resource folders, next to the running binary, the system library
//! path. A missing or wrong library is not fatal: the caller reports `available: false` and the web app uses the
//! browser path.

use crate::error::{Error, Result};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// ONNX Runtime minor version the pinned `ort` crate was built for.
pub const ORT_MINOR: u32 = ort::MINOR_VERSION;

#[cfg(target_os = "windows")]
const LIB_NAMES: &[&str] = &["onnxruntime.dll"];
#[cfg(target_os = "macos")]
const LIB_NAMES: &[&str] = &["libonnxruntime.dylib"];
#[cfg(all(unix, not(target_os = "macos")))]
const LIB_NAMES: &[&str] = &["libonnxruntime.so.1", "libonnxruntime.so"];

/// The loaded runtime: which file and which version.
#[derive(Clone, Debug, serde::Serialize)]
pub struct RuntimeInfo {
    pub path: PathBuf,
    pub version: String,
}

struct Loaded {
    info: RuntimeInfo,
    env: ort::environment::Environment,
}

static RUNTIME: OnceLock<Result<Loaded, String>> = OnceLock::new();

/// File of the ONNX Runtime library this process loaded, if any.
pub fn loaded_path() -> Option<PathBuf> {
    RUNTIME.get().and_then(|r| r.as_ref().ok()).map(|l| l.info.path.clone())
}

/// The process-wide ONNX Runtime environment, once [`init`] has succeeded.
pub fn environment() -> Result<&'static ort::environment::Environment> {
    match RUNTIME.get() {
        Some(Ok(l)) => Ok(&l.env),
        Some(Err(reason)) => Err(Error::RuntimeUnavailable { reason: reason.clone() }),
        None => Err(Error::RuntimeUnavailable {
            reason: "ONNX Runtime er ikke startet".into(),
        }),
    }
}

/// Candidate library files, in search order.
pub fn candidates(resource_dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(p) = std::env::var_os("NATTRAEK_ORT_DYLIB") {
        out.push(PathBuf::from(p));
    }
    let mut dirs: Vec<PathBuf> = resource_dirs.to_vec();
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf))
    {
        dirs.push(dir.join("lib"));
        dirs.push(dir);
    }
    for d in dirs {
        for n in LIB_NAMES {
            out.push(d.join(n));
        }
    }
    // bare names: the system loader searches its standard paths
    out.extend(LIB_NAMES.iter().map(PathBuf::from));
    out
}

/// Loads ONNX Runtime once for the process. Later calls return the first outcome.
pub fn init(resource_dirs: &[PathBuf]) -> Result<RuntimeInfo> {
    match RUNTIME.get_or_init(|| load(resource_dirs).map_err(|e| e.to_string())) {
        Ok(l) => Ok(l.info.clone()),
        Err(reason) => Err(Error::RuntimeUnavailable { reason: reason.clone() }),
    }
}

fn load(resource_dirs: &[PathBuf]) -> Result<Loaded> {
    let mut last = String::from("ingen ONNX Runtime-fil fundet");
    for path in candidates(resource_dirs) {
        let explicit = path.components().count() > 1;
        if explicit && !path.exists() {
            continue;
        }
        match ort::util::probe(&path) {
            Some(minor) if minor < ORT_MINOR => {
                last = Error::RuntimeVersion {
                    found: minor,
                    wanted: ORT_MINOR,
                }
                .to_string();
                continue;
            }
            Some(minor) => {
                let env = ort::init_from(&path)
                    .map_err(|e| Error::RuntimeUnavailable { reason: e.to_string() })?
                    .with_name("nattraek")
                    .with_telemetry(false)
                    .build()?;
                tracing::info!(path = %path.display(), "ONNX Runtime 1.{minor} loaded");
                return Ok(Loaded {
                    info: RuntimeInfo {
                        path,
                        version: format!("1.{minor}"),
                    },
                    env,
                });
            }
            None => {
                if explicit {
                    last = format!("{} kunne ikke indlæses", path.display());
                }
            }
        }
    }
    Err(Error::RuntimeUnavailable { reason: last })
}
