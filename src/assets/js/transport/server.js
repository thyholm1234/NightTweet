// Transport for the web server (`nattraek serve`): the same operations as transport/tauri.js over HTTP + WebSocket.
// Session cookie (HttpOnly) + CSRF header; the file is uploaded first and then analysed on the server's engine.

export const kind = "server";
let csrf = "";
let me = null;
export const user = () => me;

async function api(method, path, body, opts = {}) {
  const headers = { Accept: "application/json" };
  if (method !== "GET") headers["X-Nattraek-CSRF"] = csrf;
  if (body !== undefined && !(body instanceof Blob)) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { method, headers, credentials: "same-origin", body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body) });
  if (r.status === 204) return null;
  if (opts.raw && r.ok) return r;
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const e = new Error((j && j.message) || `Serverfejl ${r.status}`);
    e.code = (j && j.code) || "internal"; e.status = r.status;
    throw e;
  }
  return j;
}

/** {authenticated, user} when the page is served by a Nattræk server; null for static hosting. */
export async function probe() {
  try {
    const r = await fetch("/api/session", { credentials: "same-origin", headers: { Accept: "application/json" } });
    const j = await r.json().catch(() => null);
    if (!j || j.server !== true) return null;
    if (r.ok) { csrf = j.csrf; me = j.user; }
    return { authenticated: r.ok, user: r.ok ? j.user : null, engine: r.ok ? j.engine !== false : null };
  } catch { return null; }
}
export async function login(token) {
  const j = await api("POST", "/api/login", { token });
  csrf = j.csrf; me = j.user;
  return j.user;
}
export async function logout() { await api("POST", "/api/logout"); csrf = ""; me = null; }

export const engineStatus = () => api("GET", "/api/engine");
export const modelsList = () => api("GET", "/api/models");
export async function modelLabels(id) {
  const r = await api("GET", `/api/models/${encodeURIComponent(id)}/labels`, undefined, { raw: true });
  return (await r.text()).split("\n");
}
export const settingsGet = () => api("GET", "/api/settings");
export const settingsSet = (settings) => api("PUT", "/api/settings", settings);
export const usersList = () => api("GET", "/api/users");
export const usersAdd = (name, admin) => api("POST", "/api/users", { name, admin: !!admin });
/** The person's synced data (projects, entries, recordings, classifiers): changes after `since` → {seq, more, docs}. */
export const dataPull = (since) => api("GET", "/api/data?since=" + encodeURIComponent(since || 0));
/** Stores [{kind, id, body|null, updated}] → {seq}. `keepalive` lets it finish while the page closes. */
export async function dataPush(docs, keepalive = false) {
  if (!keepalive) return api("POST", "/api/data", { docs });
  await fetch("/api/data", { method: "POST", keepalive: true, credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-Nattraek-CSRF": csrf }, body: JSON.stringify({ docs }) });
  return null;
}
export const filesList = (dir) => api("GET", "/api/files" + (dir ? "?dir=" + encodeURIComponent(dir) : ""));

/** Uploads a File/Blob (streamed, with progress) → {id, name, size}. */
export function upload(file, name, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/api/uploads?name=" + encodeURIComponent(name || file.name || "optagelse"));
    x.setRequestHeader("X-Nattraek-CSRF", csrf);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let j = null; try { j = JSON.parse(x.responseText); } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) resolve(j);
      else { const e = new Error((j && j.message) || `Overførslen fejlede (${x.status})`); e.code = j && j.code; reject(e); }
    };
    x.onerror = () => reject(new Error("Overførslen til serveren fejlede"));
    x.send(file);
  });
}

/** The request source for `src`: its file is uploaded once (progress via onStatus) and the upload id is remembered. */
export async function sourceFor(src, onStatus = () => {}) {
  if (src.uploadId) return { kind: "upload", id: src.uploadId };
  const f = src.file;
  if (!f || typeof f.size !== "number" || typeof f.slice !== "function" || f.nativeId) return null;
  onStatus(`Sender ${f.name} til serveren …`);
  const up = await upload(f, f.name, (p) => onStatus(`Sender ${f.name} til serveren … ${Math.round(p * 100)} %`));
  src.uploadId = up.id;
  return { kind: "upload", id: up.id };
}

/** Starts a job and follows its events over a WebSocket; resolves with the job id. */
export async function analyseStart(request, onEvent) {
  const { job_id: id } = await api("POST", "/api/jobs", request);
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/jobs/${id}/events`);
  let ended = false;
  ws.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch { return; }
    if (ev.type === "finished" || ev.type === "failed") ended = true;
    onEvent(ev);
  };
  ws.onclose = () => { if (!ended) onEvent({ type: "failed", code: "internal", message: "Forbindelsen til serveren blev afbrudt", detail: "" }); };
  return id;
}
export const analyseCancel = (jobId) => api("DELETE", `/api/jobs/${jobId}`);
export const analyseResult = (jobId) => api("GET", `/api/jobs/${jobId}`);
export async function analyseEmbeddings(jobId) {
  const r = await api("GET", `/api/jobs/${jobId}/embeddings`, undefined, { raw: true });
  const ab = await r.arrayBuffer(), dv = new DataView(ab);
  return { dim: dv.getUint32(0, true), rows: dv.getUint32(4, true), data: new Float32Array(ab.slice(8)) };
}
/** Audio excerpt (WAV) and spectrogram (PNG) of a job's file, as URLs the page can use directly. */
export const audioUrl = (jobId, from, to) => `/api/jobs/${jobId}/audio?from=${from}&to=${to}`;
export const spectrogramUrl = (jobId, from, to, cols = 800, rows = 256) => `/api/jobs/${jobId}/spectrogram?from=${from}&to=${to}&cols=${cols}&rows=${rows}`;
export async function benchmark(onRow, model, seconds) {
  const q = new URLSearchParams(); if (model) q.set("model", model); if (seconds) q.set("seconds", seconds);
  const rows = await api("POST", "/api/engine/benchmark?" + q);
  rows.forEach(onRow);
  return rows;
}
/** Models that can be fetched into the server's engine. */
export const modelDownloads = async () => (await api("GET", "/api/models/downloads")).models;
/** Starts the download on the server (admin) and follows it until it is done. → modelDownloads() */
export async function modelInstall(id, onProgress = () => {}) {
  await api("POST", `/api/models/downloads/${encodeURIComponent(id)}`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    const r = await api("GET", "/api/models/downloads");
    const j = r.job;
    if (j && j.id === id && j.progress) onProgress(j.progress);
    if (!j || j.id !== id || !j.running) {
      if (j && j.error) { const e = new Error(j.error); e.code = /annull/i.test(j.error) ? "cancelled" : "model_download"; throw e; }
      return r.models;
    }
  }
}
/** The download running on the server, also one started on another page: {running, progress: {id, phase, file, done, total}|null}. */
export async function modelInstallProgress() {
  const j = (await api("GET", "/api/models/downloads")).job;
  return { running: !!(j && j.running), progress: j ? { ...(j.progress || {}), id: j.id } : null, error: j && j.error };
}
export async function modelInstallCancel() {
  const r = await api("GET", "/api/models/downloads");
  if (r.job && r.job.running) await api("DELETE", `/api/models/downloads/${encodeURIComponent(r.job.id)}`);
}
export async function modelRemove(id) { await api("DELETE", `/api/models/downloads/${encodeURIComponent(id)}`); return modelDownloads(); }
export const geoScores = (model, lat, lon, week) => api("GET", `/api/geo?lat=${lat}&lon=${lon}&week=${week}${model ? "&model=" + encodeURIComponent(model) : ""}`);
export const openUrl = (url) => window.open(url, "_blank", "noopener");
/** A downloaded model's file and label list on this server, for the browser (ADR-024). */
export const downloadFileUrl = (id) => `/api/models/downloads/${encodeURIComponent(id)}/file`;
export async function downloadLabels(id) {
  const r = await api("GET", `/api/models/downloads/${encodeURIComponent(id)}/labels`, undefined, { raw: true });
  return (await r.text()).split("\n").filter((l) => l.trim());
}
