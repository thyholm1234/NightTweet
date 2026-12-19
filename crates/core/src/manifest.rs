//! `models/manifest.json`, written by `tools/convert/build_models.py`.

use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Precision {
    Fp32,
    Fp16,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OutputKind {
    /// Independent scores: a sigmoid per class.
    Logits,
    Probabilities,
    /// One distribution over all classes (Perch).
    Softmax,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelFile {
    pub precision: Precision,
    pub file: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    /// "classifier" or "geo"
    pub kind: String,
    pub sample_rate: u32,
    pub window_samples: usize,
    pub classes: usize,
    pub labels: String,
    /// SHA-256 of the label file (checked when it is downloaded).
    #[serde(default)]
    pub labels_sha256: Option<String>,
    pub output: OutputKind,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub files: Vec<ModelFile>,
    pub licence: String,
    pub source: String,
    #[serde(default)]
    pub embeddings: Option<usize>,
    #[serde(default)]
    pub companion_of: Option<String>,
    /// Forced execution provider ("cpu" for the geomodel).
    #[serde(default)]
    pub ep: Option<String>,
    /// Geomodel whose week input has no "whole year" value: the year is the maximum over weeks 1–48.
    #[serde(default)]
    pub year_by_weeks: bool,
    /// Folder of the files when it is not the manifest's (a downloaded model). Not serialised.
    #[serde(skip)]
    pub dir: Option<PathBuf>,
}

impl ModelEntry {
    pub fn file(&self, precision: &Precision) -> Option<&ModelFile> {
        self.files.iter().find(|f| &f.precision == precision)
    }
    pub fn window_seconds(&self) -> f64 {
        if self.sample_rate == 0 {
            0.0
        } else {
            self.window_samples as f64 / self.sample_rate as f64
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Manifest {
    pub version: u32,
    pub models: Vec<ModelEntry>,
    /// Folder the manifest was read from (not serialised).
    #[serde(skip)]
    pub dir: PathBuf,
}

impl Manifest {
    pub fn load(dir: &Path) -> Result<Manifest> {
        let path = dir.join("manifest.json");
        let text = std::fs::read_to_string(&path).map_err(Error::io(&path))?;
        let mut m: Manifest = serde_json::from_str(&text).map_err(|e| Error::Manifest(e.to_string()))?;
        m.dir = dir.to_path_buf();
        Ok(m)
    }

    pub fn get(&self, id: &str) -> Result<&ModelEntry> {
        self.models
            .iter()
            .find(|m| m.id == id)
            .ok_or_else(|| Error::ModelMissing(id.to_string()))
    }

    /// Are the FP32 file and the labels of `entry` there (shipped, or downloaded into its folder)?
    pub fn is_present(&self, entry: &ModelEntry) -> bool {
        let d = self.dir_of(entry);
        entry.file(&Precision::Fp32).is_some_and(|f| d.join(&f.file).exists()) && d.join(&entry.labels).exists()
    }

    fn dir_of<'a>(&'a self, entry: &'a ModelEntry) -> &'a Path {
        entry.dir.as_deref().unwrap_or(&self.dir)
    }

    /// Path of a model file after checking its SHA-256 against the manifest. A file that passed once is not hashed
    /// again while its size and modification time stay the same (a model of 400 MB is opened once per session).
    pub fn verified_path(&self, entry: &ModelEntry, file: &ModelFile) -> Result<PathBuf> {
        let path = self.dir_of(entry).join(&file.file);
        let meta = std::fs::metadata(&path).map_err(|_| Error::ModelMissing(file.file.clone()))?;
        let stamp = (path.clone(), meta.len(), meta.modified().ok(), file.sha256.clone());
        static PASSED: std::sync::Mutex<Vec<Stamp>> = std::sync::Mutex::new(Vec::new());
        if PASSED.lock().is_ok_and(|v| v.contains(&stamp)) {
            return Ok(path);
        }
        if sha256_file(&path)? != file.sha256 {
            return Err(Error::ModelChecksum { file: path });
        }
        if let Ok(mut v) = PASSED.lock() {
            v.push(stamp);
        }
        Ok(path)
    }

    /// Labels of a model, one per class.
    pub fn labels(&self, entry: &ModelEntry) -> Result<Vec<String>> {
        let path = self.dir_of(entry).join(&entry.labels);
        let text = std::fs::read_to_string(&path).map_err(Error::io(&path))?;
        Ok(text.lines().map(str::to_string).collect())
    }
}

type Stamp = (PathBuf, u64, Option<std::time::SystemTime>, String);

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut f = std::fs::File::open(path).map_err(Error::io(path))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(Error::io(path))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}
