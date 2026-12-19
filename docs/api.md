# API contract

One contract, two transports: Tauri commands with a `Channel` in the desktop app (`src/assets/js/transport/tauri.js`)
and HTTP + WebSocket in the server (phase 3). Both call `nattraek_core::Engine`; the types are the serde structs in
`crates/core/src/types.rs`.

Errors have the form `{ "code", "message" }`. Codes: `engine_unavailable`, `model_missing`, `unsupported_format`,
`cancelled`, `forbidden`, `too_large`, `not_found`, `internal`. `message` is Danish and ready to show.

| Operation | Tauri command | HTTP (phase 3) | Reply |
| --- | --- | --- | --- |
| Engine status | `engine_status` | `GET /api/engine` | `EngineStatus` |
| Models | `models_list` | `GET /api/models` | `ModelInfo[]` |
| Pick files | `files_pick(kind)` | – | `FileInfo[]` (ids only) |
| Start analysis | `analyse_start(request, on_event)` | `POST /api/jobs` | job id |
| Progress and detections | `on_event` channel | `GET /api/jobs/{id}/events` (WebSocket) | `JobEvent` stream |
| Cancel | `analyse_cancel(job_id)` | `DELETE /api/jobs/{id}` | bool / 204 |
| Result | `analyse_result(job_id)` | `GET /api/jobs/{id}` | `JobResult` |
| Embeddings | `analyse_embeddings(job_id)` | `GET /api/jobs/{id}/embeddings` | bytes: u32 dim, u32 rows, f32 data |
| Benchmark | `engine_benchmark(model, seconds, on_row)` | `POST /api/engine/benchmark` | `BenchRow[]` |
| Settings | `settings_get` / `settings_set` | `GET/PUT /api/settings` (admin) | `Settings` |
| Downloadable models | `model_downloads` / `model_install(id, on_progress)` / `model_install_cancel` / `model_remove(id)` | `GET /api/models/downloads` (with the running `job`), `POST` / `DELETE /api/models/downloads/{id}` (admin; DELETE cancels a running download, else removes) | `DownloadStatus[]`; progress `DownloadProgress` |
| Geomodel scores | `geo_scores(model, lat, lon, week)` | `GET /api/geo?lat=&lon=&week=&model=` | `f32[]` in the geomodel's label order |
| NVIDIA GPU pack | `gpu_pack_status` / `gpu_pack_install(on_progress)` / `gpu_pack_cancel` / `gpu_pack_remove` | – (`nattraek gpu-pack`) | `GpuPackStatus`; progress `GpuPackProgress` |
| Files from the command line | `files_startup` (once, when the page is ready) | – | `FileInfo[]` |
| Compressed audio for the display | `audio_info(id)` / `audio_read(id, t0, t1)` | – (the page decodes uploads itself) | `{sample_rate, duration}` / bytes: mono f32 |
| Synced data (projects, entries, recordings, classifiers) | – (the desktop app keeps data locally) | `GET /api/data?since=` / `POST /api/data` | `{seq, more, docs}` / `{seq}`; doc `{kind, id, body, updated}`, body null = deleted (ADR-019) |

`JobEvent` is tagged with `type`: `started`, `progress` (≤ 10 per second), `detections` (chunks of ≤ 200 ms),
`warning`, `finished`, `failed`. A job ends with exactly one `finished` or `failed`.

`AnalyseRequest.source` is `{kind: "file", id}` in the desktop app (an id from the file registry), and `{kind: "path"}`
or `{kind: "upload"}` on the server. The desktop app refuses everything but `file`.

Windows: length from the manifest, step = length − overlap (at least 0.5 s), the last window zero-padded.
`from`/`to` limit the span in seconds. Confidence is a probability (the models' own sigmoid is kept).
