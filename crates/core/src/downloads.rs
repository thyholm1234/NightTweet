//! Models that are too large to ship with the program and are fetched on request: BirdNET+ V3.0, Perch v2 and the
//! BirdNET+ Geomodel V4.1. Every file is pinned by size and SHA-256 (computed from the published files; Zenodo
//! itself lists MD5 only) and lands in the app's data folder, next to a converted label file in the engine's
//! "Scientific name_Common name" format.

use crate::error::{Error, Result};
use crate::manifest::{ModelEntry, ModelFile, OutputKind, Precision};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

/// One published file.
pub struct Asset {
    /// Local file name in the download folder.
    pub file: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

/// How the published label file becomes one "Sci_Common" line per output.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LabelsFrom {
    /// BirdNET+ V3.0 CSV: ix, birdnet_id, scientific_name, common_name, taxon_group, …
    BirdnetCsv,
    /// Geomodel: birdnet_id \t scientific_name \t common_name
    GeoTsv,
    /// One scientific name per line after a header line (Perch); common names from the BirdNET+ V3.0 list.
    SciLines,
}

pub struct Downloadable {
    pub id: &'static str,
    pub name: &'static str,
    pub family: &'static str,
    pub family_name: &'static str,
    pub version: &'static str,
    pub description: &'static str,
    pub kind: &'static str,
    pub sample_rate: u32,
    pub window_samples: usize,
    pub classes: usize,
    pub output: OutputKind,
    pub input: &'static str,
    pub outputs: &'static [&'static str],
    pub embeddings: Option<usize>,
    pub companion_of: Option<&'static str>,
    pub year_by_weeks: bool,
    pub licence: &'static str,
    pub source: &'static str,
    pub model: Asset,
    pub labels: Asset,
    pub labels_from: LabelsFrom,
}

/// The BirdNET+ V3.0 label list: labels of V3.0, and common names for Perch.
const V3_LABELS: Asset = Asset {
    file: "birdnet-v3.0.labels.csv",
    url: "https://zenodo.org/records/24362980/files/BirdNET+_V3.0_Global_12K_Labels.csv?download=1",
    sha256: "88d976477fac81127ac8ac4c215c37749d0a6537944112ea606d321317cb7640",
    size: 8_007_144,
};

pub fn catalogue() -> Vec<Downloadable> {
    vec![
        Downloadable {
            id: "birdnet-v3.0",
            name: "BirdNET+ V3.0",
            family: "birdnet",
            family_name: "BirdNET",
            version: "3.0.1",
            description: "BirdNET+ V3.0 – 11.725 klasser (11.709 dyrearter, også frøer, insekter og pattedyr), 3 s lyd ved 32 kHz.",
            kind: "classifier",
            sample_rate: 32_000,
            window_samples: 96_000,
            classes: 11_725,
            output: OutputKind::Probabilities,
            input: "input",
            outputs: &["predictions", "embeddings"],
            embeddings: Some(1280),
            companion_of: None,
            year_by_weeks: false,
            licence: "Apache License 2.0 (BirdNET Acceptable Use Policy)",
            source: "BirdNET+ V3.0 model files 3.0.1 (Lasseck, Eibl, Klinck & Kahl 2026, doi:10.5281/zenodo.24362980)",
            model: Asset {
                file: "birdnet-v3.0.fp32.onnx",
                url: "https://zenodo.org/records/24362980/files/BirdNET+_V3.0_Global_12K_FP32.onnx?download=1",
                sha256: "1486452fd754cbddca267f1ef6f15bd244178f117fd1461a4fbc0b14a8dca223",
                size: 345_363_389,
            },
            labels: V3_LABELS,
            labels_from: LabelsFrom::BirdnetCsv,
        },
        Downloadable {
            id: "birdnet-geo-v4.1",
            name: "BirdNET+ Geomodel V4.1",
            family: "birdnet-geo",
            family_name: "BirdNET geomodel",
            version: "4.1",
            description: "Forventede arter for sted og uge, 17.612 arter i hele verden. Hentes med BirdNET+ V3.0 og kan også filtrere de andre modeller.",
            kind: "geo",
            sample_rate: 0,
            window_samples: 0,
            classes: 17_612,
            output: OutputKind::Probabilities,
            input: "input",
            outputs: &["probabilities"],
            embeddings: None,
            companion_of: Some("birdnet-v3.0"),
            year_by_weeks: true,
            licence: "Apache License 2.0 (BirdNET Acceptable Use Policy)",
            source: "BirdNET+ Geomodel V4.1, Global 17K (birdnet-team/geomodel)",
            model: Asset {
                file: "birdnet-geo-v4.1.fp32.onnx",
                url: "https://github.com/birdnet-team/geomodel/releases/download/v4.1/BirdNET+_Geomodel_V4.1_Global_17K_FP32.onnx",
                sha256: "c63684ee3cdfeba94abf2ac1fd6af1eddcae393f3268e224846dc844540e438f",
                size: 37_515_540,
            },
            labels: Asset {
                file: "birdnet-geo-v4.1.labels.tsv",
                url: "https://github.com/birdnet-team/geomodel/releases/download/v4.1/BirdNET+_Geomodel_V4.1_Global_17K_Labels.txt",
                sha256: "d29ac5169565bc26c89ec406bc969937622f0e41500ef9a40b959a1ec5e83615",
                size: 851_671,
            },
            labels_from: LabelsFrom::GeoTsv,
        },
        Downloadable {
            id: "perch-v2",
            name: "Perch v2",
            family: "perch",
            family_name: "Perch",
            version: "2",
            description: "Googles Perch v2 – 14.795 klasser (fugle, frøer, insekter, pattedyr og lyde), 5 s lyd ved 32 kHz.",
            kind: "classifier",
            sample_rate: 32_000,
            window_samples: 160_000,
            classes: 14_795,
            output: OutputKind::Softmax,
            input: "inputs",
            outputs: &["label", "embedding"],
            embeddings: Some(1536),
            companion_of: None,
            year_by_weeks: false,
            licence: "Apache License 2.0",
            source: "Perch v2 (Google Research, bird-vocalization-classifier); ONNX-udgave af Justin Chu (justinchuby/Perch-onnx), labels fra tphakala/Perch-v2",
            model: Asset {
                file: "perch-v2.fp32.onnx",
                url: "https://huggingface.co/justinchuby/Perch-onnx/resolve/da88bf8c37c0b3068fc706fe509f633b9fbd28c1/perch_v2_no_dft.onnx",
                sha256: "4dcf71c18a147198545944bb5149697e89e3ad2e16637fa8f0edf6d13035a017",
                size: 413_350_933,
            },
            labels: Asset {
                file: "perch-v2.labels.src.txt",
                url: "https://huggingface.co/tphakala/Perch-v2/resolve/d1eca4ca7e1fd0f65f50eba85fd58ce91b75219c/labels.txt",
                sha256: "e4d5c0397d8fb08bf90c6b13a34810af53504faad927e472fcc567793c9de057",
                size: 312_716,
            },
            labels_from: LabelsFrom::SciLines,
        },
    ]
}

/// Models that come along: the geomodel with BirdNET+ V3.0.
fn companions(id: &str) -> Vec<Downloadable> {
    catalogue().into_iter().filter(|d| d.companion_of == Some(id)).collect()
}

/// Version of the converted label files; older ones are converted again from the downloaded lists at start-up.
const LABELS_VERSION: &str = "labels-v2";

fn labels_file(id: &str) -> String {
    format!("{id}.labels.txt")
}

fn installed_mark(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.installed"))
}

/// The model file and the converted label file of an installed download (for the browser, ADR-024).
pub fn installed_paths(dir: &Path, id: &str) -> Option<(PathBuf, PathBuf)> {
    let d = catalogue().into_iter().find(|d| d.id == id)?;
    is_installed(dir, &d).then(|| (dir.join(d.model.file), dir.join(labels_file(d.id))))
}

pub fn is_installed(dir: &Path, d: &Downloadable) -> bool {
    installed_mark(dir, d.id).exists() && dir.join(d.model.file).exists() && dir.join(labels_file(d.id)).exists()
}

impl Downloadable {
    /// The manifest entry of the installed model (files in `dir`).
    pub fn entry(&self, dir: &Path) -> ModelEntry {
        ModelEntry {
            id: self.id.into(),
            name: self.name.into(),
            kind: self.kind.into(),
            sample_rate: self.sample_rate,
            window_samples: self.window_samples,
            classes: self.classes,
            labels: labels_file(self.id),
            labels_sha256: None,
            output: self.output.clone(),
            inputs: vec![self.input.into()],
            outputs: self.outputs.iter().map(|s| s.to_string()).collect(),
            files: vec![ModelFile {
                precision: Precision::Fp32,
                file: self.model.file.into(),
                sha256: self.model.sha256.into(),
                bytes: self.model.size,
            }],
            licence: self.licence.into(),
            source: self.source.into(),
            embeddings: self.embeddings,
            companion_of: self.companion_of.map(Into::into),
            ep: (self.kind == "geo").then(|| "cpu".into()),
            year_by_weeks: self.year_by_weeks,
            dir: Some(dir.to_path_buf()),
        }
    }
}

/// Entries of every installed download (label files from an older version are converted again first).
pub fn installed_entries(dir: &Path) -> Vec<ModelEntry> {
    catalogue()
        .into_iter()
        .filter(|d| is_installed(dir, d))
        .inspect(|d| {
            let mark = std::fs::read_to_string(installed_mark(dir, d.id)).unwrap_or_default();
            if mark.trim() != LABELS_VERSION {
                if let Err(e) = write_labels(dir, d) {
                    tracing::warn!("{}: labels not converted again: {e}", d.id);
                }
            }
        })
        .map(|d| d.entry(dir))
        .collect()
}

/// Converts the downloaded label list of `d` and marks it installed.
fn write_labels(dir: &Path, d: &Downloadable) -> Result<()> {
    let lines = convert_labels(dir, d)?;
    if lines.len() != d.classes {
        return Err(err(format!(
            "{}: {} labels, modellen har {} klasser",
            d.name,
            lines.len(),
            d.classes
        )));
    }
    let tmp = dir.join(format!("{}.tmp", labels_file(d.id)));
    let mut f = std::fs::File::create(&tmp).map_err(err)?;
    f.write_all((lines.join("\n") + "\n").as_bytes()).map_err(err)?;
    drop(f);
    std::fs::rename(&tmp, dir.join(labels_file(d.id))).map_err(err)?;
    std::fs::write(installed_mark(dir, d.id), LABELS_VERSION).map_err(err)?;
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
pub struct DownloadStatus {
    pub id: String,
    pub name: String,
    pub family: String,
    pub family_name: String,
    pub version: String,
    pub description: String,
    pub kind: String,
    pub companion_of: Option<String>,
    pub licence: String,
    pub source: String,
    pub classes: usize,
    pub sample_rate: u32,
    pub window_samples: usize,
    /// Bytes still to fetch for this model and the ones that come with it (0 when installed).
    pub download_bytes: u64,
    pub installed: bool,
    /// What a browser needs to run the ONNX file itself (ADR-024): input and output names, how to read the scores.
    pub input: String,
    pub outputs: Vec<String>,
    /// "probabilities" or "softmax" (Perch: one distribution per window).
    pub output: String,
    pub embeddings: Option<usize>,
    /// Geomodel: week −1 means the maximum over weeks 1–48.
    pub year_by_weeks: bool,
    /// Size and SHA-256 of the model file.
    pub model_bytes: u64,
    pub model_sha256: String,
}

pub fn status(dir: &Path) -> Vec<DownloadStatus> {
    catalogue()
        .into_iter()
        .map(|d| {
            let installed = is_installed(dir, &d);
            let mut need = 0;
            let mut seen = Vec::new();
            for x in std::iter::once(&d).chain(companions(d.id).iter()) {
                if is_installed(dir, x) {
                    continue;
                }
                for a in [&x.model, &x.labels] {
                    if !seen.contains(&a.file) && !dir.join(a.file).exists() {
                        need += a.size;
                        seen.push(a.file);
                    }
                }
            }
            DownloadStatus {
                id: d.id.into(),
                name: d.name.into(),
                family: d.family.into(),
                family_name: d.family_name.into(),
                version: d.version.into(),
                description: d.description.into(),
                kind: d.kind.into(),
                companion_of: d.companion_of.map(Into::into),
                licence: d.licence.into(),
                source: d.source.into(),
                classes: d.classes,
                sample_rate: d.sample_rate,
                window_samples: d.window_samples,
                download_bytes: need,
                installed,
                input: d.input.into(),
                outputs: d.outputs.iter().map(|s| s.to_string()).collect(),
                output: match d.output {
                    OutputKind::Softmax => "softmax",
                    OutputKind::Logits => "logits",
                    OutputKind::Probabilities => "probabilities",
                }
                .into(),
                embeddings: d.embeddings,
                year_by_weeks: d.year_by_weeks,
                model_bytes: d.model.size,
                model_sha256: d.model.sha256.into(),
            }
        })
        .collect()
}

#[derive(Clone, Debug, Serialize)]
pub struct DownloadProgress {
    /// "download" | "labels" | "done"
    pub phase: String,
    pub file: String,
    pub done: u64,
    pub total: u64,
}

fn err(e: impl std::fmt::Display) -> Error {
    Error::ModelDownload(e.to_string())
}

/// Fetches model `id` (and its companions) into `dir`. Interrupted downloads resume.
pub fn install(dir: &Path, id: &str, token: &CancellationToken, progress: &dyn Fn(DownloadProgress)) -> Result<()> {
    let all = catalogue();
    let main = all
        .iter()
        .find(|d| d.id == id)
        .ok_or_else(|| Error::ModelMissing(id.to_string()))?;
    std::fs::create_dir_all(dir).map_err(err)?;
    let mut todo: Vec<&Downloadable> = vec![main];
    todo.extend(all.iter().filter(|d| d.companion_of == Some(id)));
    // every file once, the largest first so the bar mostly shows real progress
    let mut assets: Vec<&Asset> = Vec::new();
    for d in todo.iter().filter(|d| !is_installed(dir, d)) {
        for a in [&d.model, &d.labels] {
            if !assets.iter().any(|x| x.file == a.file) {
                assets.push(a);
            }
        }
        if d.labels_from == LabelsFrom::SciLines && !assets.iter().any(|x| x.file == V3_LABELS.file) {
            assets.push(&V3_LABELS);
        }
    }
    let total: u64 = assets.iter().map(|a| a.size).sum();
    let mut before = 0u64;
    for a in &assets {
        let file = dir.join(a.file);
        let archive = crate::gpu_pack::Archive {
            name: a.file,
            url: a.url.to_string(),
            sha256: a.sha256,
            size: a.size,
            keep: &[],
            files: &[],
        };
        crate::gpu_pack::download(&archive, &file, token, &|done, _| {
            progress(DownloadProgress {
                phase: "download".into(),
                file: a.file.into(),
                done: before + done,
                total,
            })
        })
        .map_err(|e| match e {
            Error::GpuPack(m) => Error::ModelDownload(m),
            e => e,
        })?;
        before += a.size;
    }
    for d in todo.iter().filter(|d| !is_installed(dir, d)) {
        progress(DownloadProgress {
            phase: "labels".into(),
            file: labels_file(d.id),
            done: total,
            total,
        });
        write_labels(dir, d)?;
    }
    progress(DownloadProgress {
        phase: "done".into(),
        file: String::new(),
        done: total,
        total,
    });
    Ok(())
}

/// Deletes model `id` and its companions (the shared BirdNET+ V3.0 list stays while Perch needs it).
pub fn remove(dir: &Path, id: &str) -> Result<()> {
    let all = catalogue();
    for d in all.iter().filter(|d| d.id == id || d.companion_of == Some(id)) {
        let _ = std::fs::remove_file(installed_mark(dir, d.id));
        for f in [d.model.file.to_string(), labels_file(d.id)] {
            let _ = std::fs::remove_file(dir.join(f));
        }
        let shared_needed = all
            .iter()
            .any(|o| o.id != d.id && o.companion_of != Some(id) && is_installed(dir, o) && uses_v3_list(o));
        if !(d.labels.file == V3_LABELS.file && shared_needed) {
            let _ = std::fs::remove_file(dir.join(d.labels.file));
        }
    }
    let v3_needed = all.iter().any(|o| is_installed(dir, o) && uses_v3_list(o));
    if !v3_needed {
        let _ = std::fs::remove_file(dir.join(V3_LABELS.file));
    }
    Ok(())
}

fn uses_v3_list(d: &Downloadable) -> bool {
    d.labels.file == V3_LABELS.file || d.labels_from == LabelsFrom::SciLines
}

fn read(dir: &Path, a: &Asset) -> Result<String> {
    std::fs::read_to_string(dir.join(a.file)).map_err(err)
}

/// Fields of one CSV line (RFC 4180 quoting).
fn csv_fields(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    out.push(cur);
    out
}

/// "Sci_Common" for animals; a single name for sounds that are not animals, which the program treats as non-bird.
/// Animals that are not birds get "|kind" (amphibian, insect, mammal, other) so the sound-type filter knows them.
fn label_line(sci: &str, common: &str, kind: Option<&str>) -> String {
    let sci = sci.trim().replace('_', " ");
    let common = common.trim().replace('_', " ");
    let base = if common.is_empty() || common == sci {
        sci
    } else {
        format!("{sci}_{common}")
    };
    match kind {
        Some(k) => format!("{base}|{k}"),
        None => base,
    }
}

/// BirdNET+ taxon group → the program's sound type (None = bird; sounds that are not animals are found by name).
fn kind_of(group: &str) -> Option<&'static str> {
    match group {
        "Aves" => None,
        "Amphibia" => Some("amphibian"),
        "Insecta" | "Arachnida" => Some("insect"),
        "Mammalia" => Some("mammal"),
        _ => Some("other"),
    }
}

fn is_sound(group: &str) -> bool {
    matches!(group, "Anthropogenic" | "Geophony" | "Music")
}

/// The V3.0 list as (scientific name, common name, taxon group), in output order.
fn v3_rows(text: &str) -> Result<Vec<(String, String, String)>> {
    let mut lines = text.lines();
    let head = csv_fields(lines.next().unwrap_or_default());
    let col = |n: &str| {
        head.iter()
            .position(|h| h == n)
            .ok_or_else(|| err(format!("kolonnen {n} mangler")))
    };
    let (sci, common, group) = (col("scientific_name")?, col("common_name")?, col("taxon_group")?);
    Ok(lines
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let f = csv_fields(l);
            let get = |i: usize| f.get(i).cloned().unwrap_or_default();
            (get(sci), get(common), get(group))
        })
        .collect())
}

fn convert_labels(dir: &Path, d: &Downloadable) -> Result<Vec<String>> {
    match d.labels_from {
        LabelsFrom::BirdnetCsv => Ok(v3_rows(&read(dir, &d.labels)?)?
            .into_iter()
            .map(|(sci, common, group)| {
                if is_sound(&group) {
                    label_line(&common, &common, None)
                } else {
                    label_line(&sci, &common, kind_of(&group))
                }
            })
            .collect()),
        LabelsFrom::GeoTsv => Ok(read(dir, &d.labels)?
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| {
                let f: Vec<&str> = l.split('\t').collect();
                label_line(f.get(1).copied().unwrap_or(""), f.get(2).copied().unwrap_or(""), None)
            })
            .collect()),
        LabelsFrom::SciLines => {
            let rows = v3_rows(&read(dir, &V3_LABELS)?)?;
            let names: HashMap<String, (String, String)> = rows
                .iter()
                .filter(|(_, _, g)| !is_sound(g))
                .map(|(s, c, g)| (s.to_lowercase(), (c.clone(), g.clone())))
                .collect();
            // the commonest group of each genus, for species the V3.0 list does not have
            let mut by_genus: HashMap<String, HashMap<String, usize>> = HashMap::new();
            for (s, _, g) in rows.iter().filter(|(_, _, g)| !is_sound(g)) {
                let genus = s.split(' ').next().unwrap_or("").to_lowercase();
                *by_genus.entry(genus).or_default().entry(g.clone()).or_default() += 1;
            }
            let genus_group = |sci: &str| {
                by_genus
                    .get(&sci.split(' ').next().unwrap_or("").to_lowercase())
                    .and_then(|m| {
                        m.iter()
                            .max_by_key(|(g, n)| (**n, g.as_str() == "Aves"))
                            .map(|(g, _)| g.clone())
                    })
            };
            let text = read(dir, &d.labels)?;
            let mut lines = text.lines();
            lines.next(); // header ("inat2024_fsd50k")
            Ok(lines
                .filter(|l| !l.trim().is_empty())
                .map(|l| {
                    let sci = l.trim();
                    let binomial = sci.contains(' ') && sci.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                    match names.get(&sci.to_lowercase()) {
                        Some((c, g)) => label_line(sci, c, kind_of(g)),
                        // AudioSet sound classes ("Acoustic_guitar"): one name, found as non-bird by the program
                        None if !binomial => label_line(sci, sci, None),
                        // a species the V3.0 list lacks: the genus decides, else it is not counted as a bird
                        None => {
                            let kind = genus_group(sci).map_or(Some("other"), |g| kind_of(&g));
                            label_line(sci, "", kind)
                        }
                    }
                })
                .collect())
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn csv_quotes() {
        assert_eq!(
            csv_fields(r#"1,"a, b","c ""d""",e"#),
            vec!["1", "a, b", r#"c "d""#, "e"]
        );
    }

    #[test]
    fn labels() {
        assert_eq!(label_line("Turdus iliacus", "Redwing", None), "Turdus iliacus_Redwing");
        assert_eq!(
            label_line("Acoustic_guitar", "Acoustic_guitar", None),
            "Acoustic guitar"
        );
        assert_eq!(label_line("Music", "", None), "Music");
        assert_eq!(
            label_line("Rana arvalis", "Moor Frog", Some("amphibian")),
            "Rana arvalis_Moor Frog|amphibian"
        );
    }

    #[test]
    fn catalogue_is_complete() {
        for d in catalogue() {
            for a in [&d.model, &d.labels] {
                assert_eq!(a.sha256.len(), 64, "{}", a.file);
                assert!(a.url.starts_with("https://") && a.size > 0, "{}", a.file);
            }
            assert!(d.entry(Path::new("x")).dir.is_some());
        }
        let ids: Vec<_> = catalogue().iter().map(|d| d.id).collect();
        assert!(ids.contains(&"birdnet-v3.0") && ids.contains(&"perch-v2") && ids.contains(&"birdnet-geo-v4.1"));
    }

    #[test]
    fn nothing_installed_in_an_empty_dir() {
        let dir = std::env::temp_dir().join("nattraek-downloads-empty");
        assert!(installed_entries(&dir).is_empty());
        let s = status(&dir);
        let v3 = s.iter().find(|x| x.id == "birdnet-v3.0").unwrap();
        // the model, its labels and the geomodel's two files
        assert_eq!(v3.download_bytes, 345_363_389 + 8_007_144 + 37_515_540 + 851_671);
    }
}
