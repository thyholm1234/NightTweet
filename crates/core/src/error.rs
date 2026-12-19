//! Typed errors. Each has a stable code for the API, a Danish message for the user and a technical detail for logs.

use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("ONNX Runtime kunne ikke indlæses: {reason}")]
    RuntimeUnavailable { reason: String },

    #[error("ONNX Runtime har den forkerte version (fandt 1.{found}, kræver 1.{wanted})")]
    RuntimeVersion { found: u32, wanted: u32 },

    #[error("Modellen «{0}» findes ikke")]
    ModelMissing(String),

    #[error("Modelfilen {file} er ændret eller beskadiget (forkert kontrolsum)")]
    ModelChecksum { file: PathBuf },

    #[error("Lydformatet understøttes ikke: {0}")]
    UnsupportedFormat(String),

    #[error("Filen kunne ikke læses: {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("Manifestet kunne ikke læses: {0}")]
    Manifest(String),

    #[error("Analysen blev annulleret")]
    Cancelled,

    #[error("Fejl i modelmotoren: {0}")]
    Inference(String),

    #[error("GPU-pakken: {0}")]
    GpuPack(String),

    #[error("Hentning af model: {0}")]
    ModelDownload(String),
}

impl Error {
    /// Stable machine-readable code (docs/api.md).
    pub fn code(&self) -> &'static str {
        match self {
            Error::RuntimeUnavailable { .. } | Error::RuntimeVersion { .. } => "engine_unavailable",
            Error::ModelMissing(_) | Error::ModelChecksum { .. } => "model_missing",
            Error::UnsupportedFormat(_) => "unsupported_format",
            Error::Cancelled => "cancelled",
            Error::GpuPack(_) => "gpu_pack",
            Error::ModelDownload(_) => "model_download",
            Error::Io { .. } | Error::Manifest(_) | Error::Inference(_) => "internal",
        }
    }

    pub(crate) fn io(path: impl Into<PathBuf>) -> impl FnOnce(std::io::Error) -> Error {
        let path = path.into();
        move |source| Error::Io { path, source }
    }
}

impl From<ort::Error> for Error {
    fn from(e: ort::Error) -> Self {
        Error::Inference(e.to_string())
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
