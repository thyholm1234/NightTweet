//! The models of the shipped manifest (BirdNET V2.4 and its geomodel, FrogNET, Chirpity Nocmig, Nighthawk) are not in
//! the installers (ADR-025): only `manifest.json` is. They are fetched on first use from the project's models release
//! `models-<first 12 hex digits of the manifest's SHA-256>` (the release CI and `tools/fetch_models.py` use), checked
//! against the SHA-256 in the manifest, and kept in the app's download folder next to the other downloads.

use crate::downloads::{DownloadProgress, DownloadStatus};
use crate::error::{Error, Result};
use crate::manifest::{sha256_file, Manifest, ModelEntry, OutputKind, Precision};
use std::path::Path;
use tokio_util::sync::CancellationToken;

/// GitHub repository that holds the models release (`NATTRAEK_MODELS_REPO` at build time overrides it).
pub const REPO: &str = match option_env!("NATTRAEK_MODELS_REPO") {
    Some(r) => r,
    None => "thyholm1234/NightTweet",
};

struct Info {
    family: &'static str,
    family_name: &'static str,
    version: &'static str,
    description: &'static str,
    /// Fetched together with this model.
    companions: &'static [&'static str],
    companion_of: Option<&'static str>,
}

fn info(id: &str) -> Option<Info> {
    let i = |family, family_name, version, description, companions, companion_of| Info {
        family,
        family_name,
        version,
        description,
        companions,
        companion_of,
    };
    Some(match id {
        "birdnet-v2.4" => i(
            "birdnet",
            "BirdNET",
            "2.4",
            "BirdNET GLOBAL 6K V2.4 – 6.522 arter, 3 s lyd ved 48 kHz.",
            &["birdnet-geo-v2.4"][..],
            None,
        ),
        "birdnet-geo-v2.4" => i(
            "birdnet-geo",
            "BirdNET geomodel",
            "2.4",
            "Forventede arter for sted og uge (bruges af geofilteret). Hentes automatisk sammen med BirdNET.",
            &[][..],
            Some("birdnet-v2.4"),
        ),
        "frognet-v1.0.2" => i(
            "frognet",
            "FrogNET",
            "1.0.2",
            "BirdNET V2.4 udvidet med 24 europæiske padder (frøer og tudser) og ekstra klasser for fugle, der lyder som frøer – 6.548 klasser, 3 s lyd ved 48 kHz.",
            &["birdnet-geo-v2.4"][..],
            None,
        ),
        "chirpity-nocmig-2024-12" => i(
            "chirpity-nocmig",
            "Chirpity Nocmig",
            "2024-12",
            "Chirpitys egen model til natlige trækkald – 431 klasser, 3 s lyd ved 24 kHz. Nyeste version.",
            &[][..],
            None,
        ),
        "chirpity-nocmig-2023-05" => i(
            "chirpity-nocmig",
            "Chirpity Nocmig",
            "2023-05",
            "Ældre version med 408 klasser (inkl. støjklasser som vind og bølger).",
            &[][..],
            None,
        ),
        "nighthawk-v0.3.1" => i(
            "nighthawk",
            "Nighthawk",
            "0.3.1",
            "Natlige trækkald fra Nord- og Sydamerika – 130 arter, 1 s lyd ved 22 kHz. Kalibrerede sandsynligheder, som i Nighthawk selv.",
            &[][..],
            None,
        ),
        _ => return None,
    })
}

/// Is `id` one of the shipped manifest's models (fetched from the models release)?
pub fn is_release_model(id: &str) -> bool {
    info(id).is_some()
}

/// The models release that matches this manifest.
pub fn tag(manifest: &Manifest) -> Result<String> {
    let h = sha256_file(&manifest.dir.join("manifest.json"))?;
    Ok(format!("models-{}", &h[..12]))
}

fn present_in(dir: &Path, e: &ModelEntry) -> bool {
    e.file(&Precision::Fp32).is_some_and(|f| dir.join(&f.file).exists()) && dir.join(&e.labels).exists()
}

/// Shipped next to the manifest (development, or an old installer) or downloaded.
pub fn is_installed(manifest: &Manifest, dl: &Path, e: &ModelEntry) -> bool {
    present_in(&manifest.dir, e) || present_in(dl, e)
}

fn fp32_bytes(e: &ModelEntry) -> u64 {
    e.file(&Precision::Fp32).map(|f| f.bytes).unwrap_or(0)
}

/// The release models of `manifest` and whether they are installed (download folder `dl`).
pub fn status(manifest: &Manifest, dl: &Path) -> Vec<DownloadStatus> {
    let entry = |id: &str| manifest.models.iter().find(|m| m.id == id);
    manifest
        .models
        .iter()
        .filter_map(|e| info(&e.id).map(|i| (e, i)))
        .map(|(e, i)| {
            let installed = is_installed(manifest, dl, e);
            let mut need = if installed { 0 } else { fp32_bytes(e) };
            for c in i.companions.iter().filter_map(|c| entry(c)) {
                if !is_installed(manifest, dl, c) {
                    need += fp32_bytes(c);
                }
            }
            let model = e.file(&Precision::Fp32);
            DownloadStatus {
                id: e.id.clone(),
                name: e.name.clone(),
                family: i.family.into(),
                family_name: i.family_name.into(),
                version: i.version.into(),
                description: i.description.into(),
                kind: e.kind.clone(),
                companion_of: i.companion_of.map(Into::into),
                licence: e.licence.clone(),
                source: e.source.clone(),
                classes: e.classes,
                sample_rate: e.sample_rate,
                window_samples: e.window_samples,
                download_bytes: need,
                installed,
                input: e.inputs.first().cloned().unwrap_or_default(),
                outputs: e.outputs.clone(),
                output: match e.output {
                    OutputKind::Softmax => "softmax",
                    OutputKind::Logits => "logits",
                    OutputKind::Probabilities => "probabilities",
                }
                .into(),
                embeddings: e.embeddings,
                year_by_weeks: e.year_by_weeks,
                model_bytes: model.map(|f| f.bytes).unwrap_or(0),
                model_sha256: model.map(|f| f.sha256.clone()).unwrap_or_default(),
            }
        })
        .collect()
}

fn err(e: impl std::fmt::Display) -> Error {
    Error::ModelDownload(e.to_string())
}

/// Fetches `id` and the models that come with it (FP32 file and labels) into `dl`. Partial downloads resume.
pub fn install(
    manifest: &Manifest,
    dl: &Path,
    id: &str,
    token: &CancellationToken,
    progress: &dyn Fn(DownloadProgress),
) -> Result<()> {
    let i = info(id).ok_or_else(|| Error::ModelMissing(id.to_string()))?;
    std::fs::create_dir_all(dl).map_err(err)?;
    let tag = tag(manifest)?;
    let mut files: Vec<(String, String, u64)> = Vec::new();
    for x in std::iter::once(id).chain(i.companions.iter().copied()) {
        let e = manifest.get(x)?;
        if is_installed(manifest, dl, e) {
            continue;
        }
        let f = e
            .file(&Precision::Fp32)
            .ok_or_else(|| Error::ModelMissing(format!("{x} (FP32)")))?;
        files.push((f.file.clone(), f.sha256.clone(), f.bytes));
        let lsha = e
            .labels_sha256
            .clone()
            .ok_or_else(|| err(format!("{x}: manifestet har ingen kontrolsum for artslisten")))?;
        files.push((e.labels.clone(), lsha, 0));
    }
    let total: u64 = files.iter().map(|f| f.2).sum();
    let mut before = 0u64;
    for (file, sha, size) in &files {
        let url = format!("https://github.com/{REPO}/releases/download/{tag}/{file}");
        let fetch = crate::gpu_pack::Fetch {
            name: file,
            url: &url,
            sha256: sha,
            size: *size,
        };
        crate::gpu_pack::download_file(&fetch, &dl.join(file), token, &|done, _| {
            progress(DownloadProgress {
                phase: "download".into(),
                file: file.clone(),
                done: before + if *size > 0 { done.min(*size) } else { 0 },
                total,
            })
        })
        .map_err(|e| match e {
            Error::GpuPack(m) => Error::ModelDownload(m),
            e => e,
        })?;
        before += size;
    }
    progress(DownloadProgress {
        phase: "done".into(),
        file: String::new(),
        done: total,
        total,
    });
    Ok(())
}

/// Deletes the downloaded files of `id`; a companion stays while another installed model needs it.
pub fn remove(manifest: &Manifest, dl: &Path, id: &str) -> Result<()> {
    let i = info(id).ok_or_else(|| Error::ModelMissing(id.to_string()))?;
    let drop_files = |x: &str| {
        if let Ok(e) = manifest.get(x) {
            for f in e.files.iter().map(|f| &f.file).chain(std::iter::once(&e.labels)) {
                let _ = std::fs::remove_file(dl.join(f));
            }
        }
    };
    drop_files(id);
    for c in i.companions {
        let needed = manifest
            .models
            .iter()
            .any(|m| m.id != id && info(&m.id).is_some_and(|o| o.companions.contains(c)) && present_in(dl, m));
        if !needed {
            drop_files(c);
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn every_shipped_model_is_a_release_model() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../models");
        let m = Manifest::load(&dir).expect("models/manifest.json");
        for e in &m.models {
            assert!(info(&e.id).is_some(), "{} has no catalogue entry", e.id);
            assert!(e.labels_sha256.is_some(), "{} has no labels_sha256", e.id);
            assert!(e.file(&Precision::Fp32).is_some(), "{} has no FP32 file", e.id);
        }
        assert!(tag(&m).unwrap().starts_with("models-"));
        // the geomodel comes along with BirdNET and FrogNET
        let st = status(&m, Path::new("/nonexistent"));
        assert_eq!(
            st.iter()
                .find(|s| s.id == "birdnet-geo-v2.4")
                .unwrap()
                .companion_of
                .as_deref(),
            Some("birdnet-v2.4")
        );
    }
}
