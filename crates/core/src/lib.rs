//! Nattræk native engine: ONNX Runtime models, the audio pipeline and analysis jobs.
//!
//! Used by the Tauri app (IPC) and the server (HTTP/WebSocket); it depends on neither.

#![deny(clippy::unwrap_used, clippy::expect_used)]

pub mod audio;
pub mod downloads;
pub mod engine;
pub mod error;
pub mod gpu_pack;
pub mod manifest;
pub mod model;
pub mod providers;
pub mod registry;
pub mod release_models;
pub mod runtime;
pub mod scheduler;
pub mod types;

pub use engine::{Engine, EngineConfig, Sink};
pub use error::{Error, Result};
pub use tokio_util::sync::CancellationToken;
pub use types::*;
