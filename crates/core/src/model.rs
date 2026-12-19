//! One ONNX model session.

use crate::error::{Error, Result};
use crate::manifest::{Manifest, ModelEntry, Precision};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::TensorRef;

/// Result of one batch: `n × classes` scores and, for BirdNET, `n × dim` embeddings.
#[derive(Clone, Debug, Default)]
pub struct BatchOutput {
    pub n: usize,
    pub classes: usize,
    pub scores: Vec<f32>,
    pub dim: usize,
    pub embeddings: Vec<f32>,
}

/// How a session is set up.
#[derive(Clone)]
pub struct SessionOptions {
    pub precision: Precision,
    pub intra_threads: usize,
    pub execution_providers: Vec<ort::ep::ExecutionProviderDispatch>,
}

impl Default for SessionOptions {
    fn default() -> Self {
        SessionOptions {
            precision: Precision::Fp32,
            intra_threads: 0,
            execution_providers: Vec::new(),
        }
    }
}

pub struct Model {
    pub entry: ModelEntry,
    session: Session,
    want_embeddings: bool,
    /// The manifest's outputs, when the model has more outputs than those (only these are computed and copied).
    select: Option<Vec<String>>,
}

impl Model {
    /// Opens a model from the manifest (checksum verified). [`crate::runtime::init`] must have succeeded.
    pub fn open(manifest: &Manifest, id: &str, opts: &SessionOptions) -> Result<Model> {
        let entry = manifest.get(id)?.clone();
        let file = entry
            .file(&opts.precision)
            .or_else(|| entry.file(&Precision::Fp32))
            .or_else(|| entry.files.first())
            .ok_or_else(|| Error::ModelMissing(id.to_string()))?;
        let path = manifest.verified_path(&entry, file)?;
        let env = crate::runtime::environment()?;
        let mut b = Session::builder(env)?
            .with_optimization_level(GraphOptimizationLevel::Level3)
            .map_err(|e| Error::Inference(e.to_string()))?;
        if opts.intra_threads > 0 {
            b = b
                .with_intra_threads(opts.intra_threads)
                .map_err(|e| Error::Inference(e.to_string()))?;
        }
        if !opts.execution_providers.is_empty() {
            b = b
                .with_execution_providers(&opts.execution_providers)
                .map_err(|e| Error::Inference(e.to_string()))?;
        }
        let session = b.commit_from_file(&path)?;
        let select = (session.outputs().len() > entry.outputs.len()).then(|| entry.outputs.clone());
        Ok(Model {
            entry,
            session,
            want_embeddings: false,
            select,
        })
    }

    /// Also return embeddings (only models that have them).
    pub fn with_embeddings(mut self, on: bool) -> Self {
        self.want_embeddings = on && self.entry.embeddings.is_some();
        self
    }

    /// Runs `n` windows of `window_samples` each (`input.len() == n * window_samples`).
    pub fn run(&mut self, input: &[f32], n: usize) -> Result<BatchOutput> {
        let w = if self.entry.kind == "geo" {
            3
        } else {
            self.entry.window_samples
        };
        if input.len() != n * w {
            return Err(Error::Inference(format!(
                "forkert inputlængde {} for {n} vinduer",
                input.len()
            )));
        }
        let x = TensorRef::from_array_view(([n, w], input))?;
        let in_name = self.entry.inputs.first().cloned().unwrap_or_else(|| "audio".into());
        let mut sel = ort::session::OutputSelector::default();
        if let Some(wanted) = &self.select {
            sel = ort::session::OutputSelector::no_default();
            for name in wanted.iter().take(if self.want_embeddings { 2 } else { 1 }) {
                sel = sel.with(name.as_str());
            }
        }
        let opts = ort::session::RunOptions::new()?.with_outputs(sel);
        let outputs = self
            .session
            .run_with_options(ort::inputs![in_name.as_str() => x], &opts)?;
        let (shape, scores) = outputs[self.entry.outputs[0].as_str()].try_extract_tensor::<f32>()?;
        let classes = shape.get(1).copied().unwrap_or(0) as usize;
        let mut out = BatchOutput {
            n,
            classes,
            scores: scores.to_vec(),
            ..Default::default()
        };
        if self.want_embeddings {
            if let Some(name) = self.entry.outputs.get(1) {
                let (shape, e) = outputs[name.as_str()].try_extract_tensor::<f32>()?;
                out.dim = shape.get(1).copied().unwrap_or(0) as usize;
                out.embeddings = e.to_vec();
            }
        }
        Ok(out)
    }
}
