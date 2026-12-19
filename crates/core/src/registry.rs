//! `ModelRegistry`: the manifest, labels, and at most one scheduler per (model, provider choice), opened lazily.

use crate::error::{Error, Result};
use crate::manifest::{Manifest, ModelEntry, Precision};
use crate::model::{Model, SessionOptions};
use crate::providers::{self, Shape, CPU};
use crate::scheduler::BatchScheduler;
use crate::types::{ProviderMode, Settings};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Models whose FP16 file gives wrong results with real FP16 arithmetic on CUDA, so they always run FP32 on a GPU.
/// Golden test with `--features cuda` and NATTRAEK_GOLDEN_PRECISION=fp16 on a GTX 1650: Chirpity top-1 28/64 (the
/// best class falls outside the reference's top 10); the same files pass on the CPU, which computes in FP32.
const FP16_WRONG_ON_GPU: &[&str] = &["chirpity-"];

/// Whether model `id` runs its FP16 file on a GPU with these settings.
pub fn gpu_fp16(id: &str, settings: &Settings) -> bool {
    settings.fp16_on_gpu && !FP16_WRONG_ON_GPU.iter().any(|p| id.starts_with(p))
}

#[derive(Clone, Debug, PartialEq)]
pub struct Label {
    pub sci: String,
    pub common: String,
    /// Sound type when the label file says it ("…|amphibian"): amphibian, insect, mammal or other. None = bird or
    /// decided from the names, as before.
    pub kind: Option<String>,
}

impl Label {
    /// "Turdus iliacus_Redwing" → sci + common; anything else is both. A trailing "|kind" gives the sound type.
    pub fn parse(raw: &str) -> Label {
        let raw = raw.trim();
        let (raw, kind) = match raw.rsplit_once('|') {
            Some((r, k)) if !k.is_empty() && k.chars().all(|c| c.is_ascii_lowercase()) => {
                (r.trim(), Some(k.to_string()))
            }
            _ => (raw, None),
        };
        match raw.split_once('_') {
            Some((s, c)) => Label {
                sci: s.trim().to_string(),
                common: c.trim().to_string(),
                kind,
            },
            None => Label {
                sci: raw.to_string(),
                common: raw.to_string(),
                kind,
            },
        }
    }

    /// Back to the label-file format.
    pub fn line(&self) -> String {
        let base = if self.sci == self.common {
            self.sci.clone()
        } else {
            format!("{}_{}", self.sci, self.common)
        };
        match &self.kind {
            Some(k) => format!("{base}|{k}"),
            None => base,
        }
    }
}

/// A scheduler plus what happened while choosing its provider (shown to the user as a warning).
#[derive(Clone)]
pub struct Opened {
    pub scheduler: Arc<BatchScheduler>,
    pub warning: Option<String>,
}

pub struct ModelRegistry {
    pub manifest: Manifest,
    cache_dir: Option<PathBuf>,
    pools: Mutex<HashMap<(String, bool), Opened>>,
    labels: Mutex<HashMap<String, Arc<Vec<Label>>>>,
    /// Providers whose library could not be loaded (e.g. TensorRT without libnvinfer): skipped until the GPU
    /// libraries change, so they are tried and logged once, not for every session.
    missing: Mutex<HashMap<&'static str, String>>,
}

impl ModelRegistry {
    pub fn new(manifest: Manifest, cache_dir: Option<PathBuf>) -> ModelRegistry {
        ModelRegistry {
            manifest,
            cache_dir,
            pools: Mutex::new(HashMap::new()),
            labels: Mutex::new(HashMap::new()),
            missing: Mutex::new(HashMap::new()),
        }
    }

    pub fn entry(&self, id: &str) -> Result<&ModelEntry> {
        self.manifest.get(id)
    }

    pub fn labels(&self, id: &str) -> Result<Arc<Vec<Label>>> {
        let mut map = self.labels.lock().map_err(|_| poisoned())?;
        if let Some(l) = map.get(id) {
            return Ok(Arc::clone(l));
        }
        let entry = self.manifest.get(id)?;
        let l: Arc<Vec<Label>> = Arc::new(self.manifest.labels(entry)?.iter().map(|s| Label::parse(s)).collect());
        map.insert(id.to_string(), Arc::clone(&l));
        Ok(l)
    }

    /// Drops every open session (after a settings change).
    pub fn reset(&self) {
        if let Ok(mut p) = self.pools.lock() {
            p.clear();
        }
    }

    /// Like `reset`, and providers whose library was missing are tried again (new GPU libraries were loaded).
    pub fn reset_providers(&self) {
        if let Ok(mut m) = self.missing.lock() {
            m.clear();
        }
        self.reset();
    }

    /// The scheduler for `id`: on the best GPU provider unless `cpu_only` or the settings say CPU.
    pub fn open(&self, id: &str, settings: &Settings, cpu_only: bool) -> Result<Opened> {
        let cpu_only = cpu_only || settings.provider == ProviderMode::Cpu;
        let key = (id.to_string(), cpu_only);
        if let Some(o) = self.pools.lock().map_err(|_| poisoned())?.get(&key) {
            return Ok(o.clone());
        }
        let opened = self.open_new(id, settings, cpu_only)?;
        self.pools.lock().map_err(|_| poisoned())?.insert(key, opened.clone());
        Ok(opened)
    }

    fn open_new(&self, id: &str, settings: &Settings, cpu_only: bool) -> Result<Opened> {
        let entry = self.manifest.get(id)?;
        let geo = entry.kind == "geo";
        let mut failures: Vec<String> = Vec::new();
        if !cpu_only && !geo {
            // FP16 only when its file is there: the installers fetch the FP32 files (ADR-025)
            let fp16 = gpu_fp16(id, settings)
                && entry
                    .file(&Precision::Fp16)
                    .is_some_and(|f| self.manifest.verified_path(entry, f).is_ok());
            let precision = if fp16 { Precision::Fp16 } else { Precision::Fp32 };
            let batch = settings.gpu_batch.clamp(1, 512);
            let input = entry.inputs.first().map(String::as_str).unwrap_or("audio");
            let shape = Shape {
                input,
                window: entry.window_samples,
                batch,
            };
            for c in providers::for_mode(settings.provider) {
                if let Some(e) = self.missing.lock().map_err(|_| poisoned())?.get(c.name) {
                    if !e.contains("not enabled in this build") {
                        failures.push(format!("{}: {e}", providers::describe(c.name)));
                    }
                    continue;
                }
                let opts = SessionOptions {
                    precision: precision.clone(),
                    intra_threads: 0,
                    execution_providers: vec![(c.build)(self.cache_dir.as_deref(), &shape)],
                };
                match Model::open(&self.manifest, id, &opts) {
                    Ok(m) => {
                        tracing::info!("{id}: using {}", c.name);
                        let pad = c.name == "TensorrtExecutionProvider";
                        let s = BatchScheduler::start(vec![m.with_embeddings(true)], c.name.to_string(), batch, pad)?;
                        return Ok(Opened {
                            scheduler: Arc::new(s),
                            warning: None,
                        });
                    }
                    Err(e) => {
                        // the CPU build of ONNX Runtime in the installer has no GPU providers at all (ADR-025): that is
                        // the normal case without the GPU pack, not something to warn about on every analysis
                        if e.to_string().contains("not enabled in this build") {
                            tracing::info!("{id}: {} not in this ONNX Runtime", c.name);
                            self.missing
                                .lock()
                                .map_err(|_| poisoned())?
                                .insert(c.name, e.to_string());
                            continue;
                        }
                        tracing::warn!("{id}: {} unavailable: {e}", c.name);
                        if e.to_string().contains("Failed to load library") {
                            self.missing
                                .lock()
                                .map_err(|_| poisoned())?
                                .insert(c.name, e.to_string());
                        }
                        failures.push(format!("{}: {e}", providers::describe(c.name)));
                    }
                }
            }
            if settings.provider == ProviderMode::Gpu {
                return Err(Error::Inference(format!(
                    "ingen GPU kunne bruges ({})",
                    if failures.is_empty() {
                        "denne udgave har ingen GPU-understøttelse".to_string()
                    } else {
                        failures.join("; ")
                    }
                )));
            }
        }
        let cores = providers::physical_cores();
        let (sessions, threads) = if geo {
            (1, 1)
        } else {
            // threads share the logical cores. 0 = automatic: one session per three physical cores, which measured
            // fastest (12 cores/24 threads: 1 session 480×, 4 sessions 690×, 8 700×, 24 480×; docs/decisions.md)
            let logical = num_cpus::get().max(cores);
            let k = match settings.cpu_sessions {
                0 => (cores / 3).max(1),
                k => k.clamp(1, logical),
            };
            (k, (logical / k).max(1))
        };
        let mut models = Vec::with_capacity(sessions);
        for _ in 0..sessions {
            let opts = SessionOptions {
                precision: Precision::Fp32,
                intra_threads: threads,
                execution_providers: Vec::new(),
            };
            models.push(Model::open(&self.manifest, id, &opts)?.with_embeddings(true));
        }
        let batch = if geo { 1 } else { settings.cpu_batch.clamp(1, 512) };
        let s = BatchScheduler::start(models, CPU.to_string(), batch, false)?;
        let warning = (!failures.is_empty()).then(|| {
            format!(
                "Ingen GPU kunne bruges, så analysen kører på CPU ({})",
                failures.join("; ")
            )
        });
        Ok(Opened {
            scheduler: Arc::new(s),
            warning,
        })
    }
}

fn poisoned() -> Error {
    Error::Inference("intern lås fejlede".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(
            Label::parse("Turdus iliacus_Redwing"),
            Label {
                sci: "Turdus iliacus".into(),
                common: "Redwing".into(),
                kind: None,
            }
        );
        assert_eq!(Label::parse("Noise").sci, "Noise");
        let frog = Label::parse("Rana arvalis_Moor Frog|amphibian");
        assert_eq!(
            (frog.common.as_str(), frog.kind.as_deref()),
            ("Moor Frog", Some("amphibian"))
        );
        assert_eq!(frog.line(), "Rana arvalis_Moor Frog|amphibian");
    }
}
