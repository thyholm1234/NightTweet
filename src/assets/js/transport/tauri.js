// The only module that touches window.__TAURI__ (desktop app, Tauri 2). In an ordinary browser none of this exists:
// isNative() is false and the web app uses WebGPU / WebGL / WebAssembly. Commands: docs/api.md.

export const kind = "desktop";
const T = () => window.__TAURI__;
export const isNative = () => typeof window !== "undefined" && !!(T() && T().core);
const call = (cmd, args) => T().core.invoke(cmd, args);

/** {available, provider, providers[], device, cores, physical_cores, version, runtime, message}; null in a browser. */
export const engineStatus = () => (isNative() ? call("engine_status") : Promise.resolve(null));
export const modelsList = () => call("models_list");
export const modelLabels = (id) => call("model_labels", { id });
/** The request source for `src`: only files that came through Rust have one (else the browser path is used). */
/** The engine reads a file opened through the Rust dialog (or dropped / given on the command line) itself. */
export async function sourceFor(src) {
  const id = src.nativeId || (src.file && src.file.nativeId);
  return id ? { kind: "file", id } : null;
}
export const settingsGet = () => call("settings_get");
export const settingsSet = (settings) => call("settings_set", { settings });

/** Opens the file dialog in Rust. kind: "files" | "folder". → [{id, name, size, modified_ms}] */
export const filesPick = (kind = "files") => call("files_pick", { kind });
export const filesForget = (id) => call("files_forget", { id });
/** Compressed files are decoded in Rust for the display: audio_info {sample_rate, duration}, audio_read → f32 bytes
 * (used by NativeSource in audio.js). */
/** Files from the command line of the first start (given once). */
export const filesStartup = () => call("files_startup");
/** Files dropped on the window or given on the command line (registered in Rust). Returns an unlisten function. */
export async function onFiles(cb) {
  return T().event.listen("files-dropped", (e) => cb(e.payload));
}

/**
 * Starts an analysis of a registered file; `onEvent` gets every JobEvent ({type: "started" | "progress" | "detections"
 * | "warning" | "finished" | "failed", …}). Resolves with the job id, rejects with {code, message}.
 */
export async function analyseStart(request, onEvent) {
  const ch = new (T().core.Channel)();
  ch.onmessage = onEvent;
  return call("analyse_start", { request, onEvent: ch });
}
export const analyseCancel = (jobId) => call("analyse_cancel", { jobId });
export const analyseResult = (jobId) => call("analyse_result", { jobId });
/** → {dim, rows, data: Float32Array} */
export async function analyseEmbeddings(jobId) {
  const res = await call("analyse_embeddings", { jobId });
  const ab = res instanceof ArrayBuffer ? res : new Uint8Array(res).buffer;
  const dv = new DataView(ab);
  return { dim: dv.getUint32(0, true), rows: dv.getUint32(4, true), data: new Float32Array(ab.slice(8)) };
}
/** Times the engine on synthetic audio; `onRow` gets each result row as it comes. */
export async function benchmark(onRow, model, seconds) {
  const ch = new (T().core.Channel)();
  ch.onmessage = onRow;
  return call("engine_benchmark", { model: model || null, seconds: seconds || null, onRow: ch });
}

/** Models that can be fetched into the engine (BirdNET+ V3.0, Perch v2, BirdNET+ Geomodel V4.1). */
export const modelDownloads = () => call("model_downloads");
/** Fetches model `id` (with its companions); `onProgress` gets {phase, file, done, total}. → modelDownloads() */
export async function modelInstall(id, onProgress) {
  const ch = new (T().core.Channel)();
  ch.onmessage = onProgress;
  return call("model_install", { id, onProgress: ch });
}
export const modelInstallCancel = () => call("model_install_cancel");
/** The model download running in the engine, also one started on another page: {running, progress: {id, phase, file, done, total}|null}. */
export const modelInstallProgress = () => call("model_install_progress");
export const modelRemove = (id) => call("model_remove", { id });
/** Geomodel scores in that model's label order (week -1 = whole year). */
export const geoScores = (model, lat, lon, week) => call("geo_scores", { model: model || null, lat, lon, week });

/** Opens an external link in the system browser (https only). */
export const openUrl = (url) => T().opener.openUrl(url);

/**
 * A file in Rust, readable like a browser File (name, size, slice().arrayBuffer(), arrayBuffer()) through the
 * nattraek-file:// protocol with Range requests, so gigabyte recordings are never loaded whole.
 */
export class RemoteFile {
  constructor(info) {
    this.id = info.id; this.name = info.name; this.size = info.size; this.lastModified = info.modified_ms; this.type = "";
    this.nativeId = info.id;
    const u = T().core.convertFileSrc(info.id, "nattraek-file");
    this.url = u;
  }
  slice(a = 0, b = this.size) {
    const url = this.url;
    return { arrayBuffer: async () => {
      if (b <= a) return new ArrayBuffer(0);
      const r = await fetch(url, { headers: { Range: `bytes=${a}-${b - 1}` } });
      if (!r.ok) throw new Error("Filen kunne ikke læses (" + r.status + ")");
      return r.arrayBuffer();
    } };
  }
  arrayBuffer() { return this.slice(0, this.size).arrayBuffer(); }
}

/** NVIDIA GPU pack: {supported, driver, driver_cuda, driver_ok, device, installed, loaded, version, download_bytes, disk_bytes, message} */
export const gpuPackStatus = () => call("gpu_pack_status");
/** Downloads and installs it; `onProgress` gets {phase, archive, index, count, done, total}. Resolves with the new status. */
/** Installs what is missing of the GPU pack; CUDA/cuDNN already on the computer are used from there unless `own`. */
export async function gpuPackInstall(onProgress, own = false) {
  const ch = new (T().core.Channel)();
  ch.onmessage = onProgress;
  return call("gpu_pack_install", { own, onProgress: ch });
}
export const gpuPackCancel = () => call("gpu_pack_cancel");
/** The install running in the engine, also one started on another page: {running, progress|null}. */
export const gpuPackProgress = () => call("gpu_pack_progress");
export const gpuPackRemove = () => call("gpu_pack_remove");

/** "Share on the network": {running, port, urls[], token|null (once), qr_svg|null, user_count}. */
export const shareStart = (port) => call("server_start", { port: port || null });
export const shareStop = () => call("server_stop");
export const shareStatus = () => call("server_status");
export const shareResetToken = () => call("server_reset_token");

/** In-app updates (release builds only): {available, current, version|null, notes|null}. */
export const updateCheck = () => call("update_check");
export const updateInstall = () => call("update_install");
