pub mod analyse;
pub mod audio;
pub mod downloads;
pub mod engine;
pub mod files;
pub mod gpu_pack;
pub mod selftest;
pub mod server;
pub mod settings;
pub mod update;

use nattraek_core::Error;
use serde::Serialize;

/// Error shape for the web view: `{code, message}` with stable codes (docs/api.md).
#[derive(Debug, Serialize)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}

impl From<Error> for ApiError {
    fn from(e: Error) -> Self {
        ApiError {
            code: e.code().to_string(),
            message: e.to_string(),
        }
    }
}

impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        ApiError {
            code: code.into(),
            message: message.into(),
        }
    }
}

pub type ApiResult<T> = Result<T, ApiError>;
