# Third-party notices

Nattræk / NightTweet, Copyright (C) 2026 Christian Vemmelund Helligsø.

Nattræk / NightTweet's own source code is licensed under the GNU Affero General Public License v3.0 or later (see `LICENSE`). This file lists everything else in the
repository and in its builds (web build `dist/`, Docker image, desktop installers, the `models-*` GitHub releases):
where it comes from, its licence, and what was changed.

## What this means in practice

* **The builds are for non-commercial use only.** The web build and the Docker image contain, and the desktop app
  fetches, BirdNET V2.4, Chirpity Nocmig and FrogNET (CC BY-NC-SA 4.0) and Nighthawk (CC BY-NC 4.0). The AGPL licence of the
  code does not lift those terms; the models are separate works distributed alongside the program. Anyone who wants to use Nattræk commercially must leave those models out or get
  permission from their authors.
* **Converted models stay under their original licence.** The ONNX files in the `models-*` releases are adaptations of
  the models below. They are shared under the same licence (ShareAlike), with credit and with the changes listed here.
* **No third-party source code is copied into Nattræk's own code.** Where Nattræk has to reproduce a model's input
  (a spectrogram), it does so with its own implementation of what the model requires. See "Independent
  implementations" at the end.

Licence texts: [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode),
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/legalcode),
[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0), [MIT](https://opensource.org/license/mit),
[AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html).

## Models shipped with the app

The web build and the Docker image contain the TF.js files below. The desktop installers contain none of them: the
desktop app fetches the ONNX files from the project's models release on first use (ADR-025).

| Model | In the repository / builds | Source | Licence | Changes made by Nattræk |
| --- | --- | --- | --- | --- |
| **BirdNET GLOBAL 6K V2.4** | `src/assets/models/birdnet-v2.4` (TF.js); `birdnet-v2.4.fp32/fp16.onnx` | K. Lisa Yang Center for Conservation Bioacoustics, Cornell Lab of Ornithology, and Chemnitz University of Technology. TF.js export as distributed in [Chirpity-Electron](https://github.com/Mattk70/Chirpity-Electron) | CC BY-NC-SA 4.0 | TF.js files unchanged. ONNX: converted; the model's `MelSpecLayerSimple` rebuilt as ONNX operations; FP16 copy with the audio front end kept in FP32 |
| **BirdNET V2.4 geomodel** (MData) | `src/assets/models/birdnet-geo-v2.4` (TFLite); `birdnet-geo-v2.4.fp32.onnx` | Cornell Lab of Ornithology / TU Chemnitz, via [sammlapp/BirdNET_v2.4](https://huggingface.co/sammlapp/BirdNET_v2.4) | CC BY-NC-SA 4.0 | TFLite unchanged. ONNX: converted |
| **Chirpity Nocmig** 2023-05 and 2024-12 | `src/assets/models/nocmig-*` (TF.js); `chirpity-nocmig-*.fp32/fp16.onnx` | Matt Kirkland, [Chirpity-Electron](https://github.com/Mattk70/Chirpity-Electron), [chirpity.net](https://chirpity.net) | CC BY-NC-SA 4.0 | TF.js files unchanged. ONNX: graph rebuilt in TensorFlow (half-precision casts and TF.js-only fused ops expanded), converted, and the model's spectrogram input merged in front (ADR-006) |
| **FrogNET** 1.0.2 | `src/assets/models/frognet-v1.0.2` (TF.js, with its `LICENSE.txt`); `frognet-v1.0.2.fp32/fp16.onnx` | Chirpity (chirpity.net), built on BirdNET V2.4 | CC BY-NC-SA 4.0 | TF.js files unchanged. ONNX: converted like BirdNET; labels marked `|amphibian`, trailing `-` removed (ADR-018) |
| **Nighthawk** 0.3.1 | `src/assets/models/nighthawk-v0.3.1` (TF.js graph-model); `nighthawk-v0.3.1.fp32.onnx` | Van Doren, Farnsworth, Stone, Osterhaus, Drucker & Van Horn, [bmvandoren/Nighthawk](https://github.com/bmvandoren/Nighthawk) | CC BY-NC 4.0 | Spectrogram front end rebuilt batched (same mel matrix, DFT as a convolution, resize as a matrix); Nighthawk's own default probability calibration folded into the output; exported to ONNX and TF.js (ADR-018) |

## Models downloaded on request (not in the builds)

The desktop app and the server fetch these from their publishers when the user asks. Each file is checked against a
fixed SHA-256 (`crates/core/src/downloads.rs`). A browser signed in to a Nattræk server can then fetch the same,
unchanged files from that server (checked against the same SHA-256) and run them itself (ADR-024).

| Model | Source | Licence |
| --- | --- | --- |
| **BirdNET+ V3.0** | Lasseck, Eibl, Klinck & Kahl (2026), Zenodo, doi:10.5281/zenodo.24362980 | Apache 2.0, with BirdNET's Acceptable Use Policy |
| **BirdNET+ Geomodel V4.1** | Kahl, Mauermann, Lasseck, Wood & Klinck, [birdnet-team/geomodel](https://github.com/birdnet-team/geomodel) | Model files Apache 2.0 (code MIT); Acceptable Use Policy as guidance |
| **Perch v2** | Google Research (bird-vocalization-classifier). ONNX by Justin Chu, [justinchuby/Perch-onnx](https://huggingface.co/justinchuby/Perch-onnx); labels from [tphakala/Perch-v2](https://huggingface.co/tphakala/Perch-v2) | Apache 2.0 |
| **NVIDIA CUDA 12 and cuDNN 9** (GPU pack) | developer.download.nvidia.com | NVIDIA's licence terms, which the user accepts when downloading (ADR-016) |

## Data

| Data | Where | Source | Licence |
| --- | --- | --- | --- |
| Danish species names | `tools/labels/BirdNET_GLOBAL_6K_V2.4_Labels_da.txt`, generated `src/assets/js/species-da.js` | BirdNET-Analyzer v2.4.0 label files | CC BY-NC-SA 4.0 (same as the BirdNET model) |
| Test clips and the README screenshot recording | `tests/golden/clips` | Recordists on [xeno-canto](https://xeno-canto.org); per-file credit in `tests/golden/SOURCES.md` | CC0, CC BY-NC-SA 4.0 (as listed per file) |
| Nighthawk species list, eBird taxonomy, calibrations | used by `tools/convert` | [bmvandoren/Nighthawk](https://github.com/bmvandoren/Nighthawk) | CC BY-NC 4.0 |
| Pipit call criteria and range tables (Piberguide) | `src/assets/data/piber-guide.json`, used by `src/assets/js/piber-guide.js` | Henrik Böhmer (2024), [Bestemmelse af bjergpiber på stemmen – hvad skal der til?](https://beta.netfugl.dk/artikler/3076/bestemmelse-af-bjergpiber-paa-stemmen-hvad-skal-der-til), Netfugl.dk; Ralph Martin (2013), [Identification of Olive-backed and Tree Pipit by call](https://avesrares.wordpress.com/2013/09/27/identification-of-olive-backed-and-tree-pipit-by-call/). Structure from two worksheets ("Værktøj til Piberbestemmelse") made by a Nattræk user | Facts (formulas and measured ranges) cited with attribution; the criteria are paraphrased in Danish, no text from the articles is copied. Each criterion links to its source |
| ISO 226 (80 phon) and ITU-R 468 weighting curves, and the A–E limits for weighted SNR | `src/assets/js/wsnr.js` | Ulf Elman, [Weighted SNR as a quantitative guide tool in rating perceived recording sound quality A-E](https://xeno-canto.org/article/275), xeno-canto, and the filter files published with it | Facts (standard curves and limits) cited with attribution |

## Software

| Software | Where | Licence |
| --- | --- | --- |
| TensorFlow.js, its WebGPU and WebAssembly backends, TFLite web API | `src/assets/vendor` | Apache 2.0 |
| onnxruntime-web 1.31.1 (BirdNET+ V3.0, Perch v2 and Geomodel V4.1 in the browser) | `src/assets/vendor/ort`, fetched by `tools/fetch_ort_web.py` (SHA-512 checked) | MIT (Microsoft) |
| ONNX Runtime | desktop installers (`ort/`), fetched by `tools/fetch_ort.py` | MIT |
| Tauri and the Rust crates in `Cargo.lock` | desktop app, server | MIT, Apache 2.0, BSD, ISC, Zlib, MPL 2.0 and similar; `cargo deny check licenses` enforces the list in `deny.toml` |

## Independent implementations

Some models need their input prepared exactly as during training. Nattræk reproduces that input from the
specification the model imposes (frame length, step, window, scaling), with its own code:

* `src/assets/js/birdnet-layer.js`: BirdNET's `MelSpecLayerSimple`. Its name, configuration and `magnitude_scaling`
  weight are stored in BirdNET's model file; the STFT is done as a convolution restricted to the bins the mel
  filterbank uses.
* `src/assets/js/chirpity-spec.js` and `chirpity_frontend()` in `tools/convert/build_models.py`: the spectrogram image
  the Chirpity models take, done as a convolution (browser) and as ONNX operations (engine).
* `src/assets/js/webgpu-fft.js`: an optional GPU FFT, written from the textbook Stockham autosort algorithm.
  An earlier version of this file (commits 3b4d521 of 2026-12-16 to 810821c) followed the structure of
  Chirpity-Electron's WebGPU FFT kernels, which credit georg95's
  [tfjs-fast-fft](https://github.com/georg95/tfjs-fast-fft). That version was removed on 2026-12-19 and replaced by
  the current one, which uses a different algorithm and shares no code with either.
* `src/assets/js/wsnr.js`: weighted SNR in dB(ISO/ITU), the method of Ulf Elman's article and of his Audacity plug-in
  wSNR (GPL 2.0 or later). No code from the plug-in is copied, but the lengths of the measuring windows and
  the tests for dense soundscapes, silent pauses and clipping follow it. The weighting is done with FIR filters made
  from the published curves, where the plug-in approximates them with IIR filters.

Ideas and features that are common in nocturnal-migration software, and that Chirpity also has (spectrogram review,
per-hour totals for Trektellen, export to Raven, Audacity and eBird, a location and week filter), are implemented
independently in Nattræk.
