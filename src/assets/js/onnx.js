// ONNX models in the browser with onnxruntime-web (ADR-024): BirdNET+ V3.0, Perch v2 and the BirdNET+ Geomodel V4.1.
// The files come from the Nattræk server (it fetched them from the publishers), are checked against their SHA-256,
// kept in Cache Storage and run on the graphics card (WebGPU) or, without it, on the processor (WebAssembly).

const CACHE = "nattraek-onnx-v1";
const ORT_DIR = "/assets/vendor/ort/";
let ortPromise = null;

/** onnxruntime-web, loaded on first use (about 30 MB of WebAssembly). */
export function loadOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      const ort = await import(ORT_DIR + "ort.webgpu.min.mjs");
      ort.env.wasm.wasmPaths = ORT_DIR;
      // threads need cross-origin isolation (the server sends COOP/COEP); leave one core for the page
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1)) : 1;
      return ort;
    })();
    ortPromise.catch(() => { ortPromise = null; });
  }
  return ortPromise;
}

const fmtMB = (b) => `${(b / 2 ** 20).toFixed(0)} MB`;
async function sha256Hex(buf) {
  const h = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** The cache key of a model file: its content hash, so a new file never meets an old entry. */
const keyFor = (onnx) => `/onnx-cache/${onnx.sha256}`;

/** Is the model file already in this browser? */
export async function hasFile(onnx) {
  if (!self.caches) return false;
  try { return !!(await (await caches.open(CACHE)).match(keyFor(onnx))); } catch { return false; }
}

/**
 * Fetches the model file from `onnx.url` (same server, so the person's session is sent) with progress, checks size
 * and SHA-256 and stores it. A file already in the cache is not fetched again.
 */
export async function fetchFile(onnx, name, onStatus = () => {}) {
  if (await hasFile(onnx)) return;
  if (!self.caches) throw new Error("Browseren har ikke Cache Storage (privat vindue?), så modellen kan ikke gemmes");
  const r = await fetch(onnx.url, { credentials: "same-origin" });
  if (!r.ok) throw new Error(r.status === 404 ? `${name} findes ikke på serveren` : `Kunne ikke hente ${name} (${r.status})`);
  const total = onnx.bytes || +r.headers.get("content-length") || 0;
  const buf = new Uint8Array(total || 0);
  let got = 0, parts = null;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total && got + value.length <= total) buf.set(value, got); else (parts ||= []).push(value);
    got += value.length;
    onStatus(`Henter ${name} … ${total ? Math.round((got / total) * 100) : "?"} % (${fmtMB(got)}${total ? " af " + fmtMB(total) : ""})`);
  }
  if (total && got !== total) throw new Error(`${name}: filen er ${got} bytes, ventede ${total}`);
  onStatus(`Kontrollerer ${name} …`);
  // hash before the Blob copy, so a 400 MB model is held at most twice
  const hex = parts ? null : await sha256Hex(buf);
  const data = parts ? new Blob([buf.subarray(0, Math.min(got, total)), ...parts]) : new Blob([buf]);
  if (parts) { const h2 = await sha256Hex(await data.arrayBuffer()); if (onnx.sha256 && h2 !== onnx.sha256) throw new Error(`${name}: kontrolsummen passer ikke – filen er ikke gemt`); }
  if (hex && onnx.sha256 && hex !== onnx.sha256) throw new Error(`${name}: kontrolsummen passer ikke – filen er ikke gemt`);
  const cache = await caches.open(CACHE);
  await cache.put(keyFor(onnx), new Response(data, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(data.size) } }));
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* best effort */ }
}

/** Removes the model file from this browser. */
export async function removeFile(onnx) {
  if (!self.caches) return;
  try { await (await caches.open(CACHE)).delete(keyFor(onnx)); } catch { /* ignore */ }
  for (const [k, s] of sessions) if (k.startsWith(onnx.sha256)) { sessions.delete(k); (await s).session.release().catch(() => {}); }
}

// one open session at a time per model and way of running: they are large (350–415 MB)
const sessions = new Map();
async function openSession(onnx, prefer) {
  const ort = await loadOrt();
  const eps = prefer === "wasm" || !navigator.gpu ? ["wasm"] : ["webgpu", "wasm"];
  const key = `${onnx.sha256}|${eps[0]}`;
  if (!sessions.has(key)) {
    for (const [k, s] of sessions) { sessions.delete(k); s.then((x) => x.session.release()).catch(() => {}); }
    const p = (async () => {
      const res = await (await caches.open(CACHE)).match(keyFor(onnx));
      if (!res) throw new Error("Modelfilen er ikke i browseren – hent den igen under Modeller");
      const bytes = new Uint8Array(await res.arrayBuffer());
      for (const ep of eps) {
        try {
          const session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
          return { session, ep };
        } catch (err) { if (ep === eps[eps.length - 1]) throw err; }
      }
      throw new Error("ONNX Runtime kunne ikke starte");
    })();
    sessions.set(key, p);
    p.catch(() => sessions.delete(key));
  }
  return sessions.get(key);
}

/** Closes every open session (after a graphics-card error the WebGPU session cannot be used again). */
export async function resetSessions() {
  const all = [...sessions.values()]; sessions.clear();
  for (const s of all) { try { await (await s).session.release(); } catch { /* already broken */ } }
}

/** Softmax per row, in place (Perch: one distribution over all classes per window). */
function softmaxRows(d, classes) {
  for (let o = 0; o < d.length; o += classes) {
    let m = -Infinity; for (let c = 0; c < classes; c++) if (d[o + c] > m) m = d[o + c];
    let z = 0; for (let c = 0; c < classes; c++) { const e = Math.exp(d[o + c] - m); d[o + c] = e; z += e; }
    for (let c = 0; c < classes; c++) d[o + c] /= z;
  }
}

/**
 * A runner like models.js' openRunner(): run(batch, n, N) → {data, classes, emb, dim}. begin() starts the work and
 * end() waits for it, so the next batch is prepared while this one runs.
 */
export async function openOnnxRunner(onnx, prefer) {
  const ort = await loadOrt();
  const { session, ep } = await openSession(onnx, prefer);
  const fetches = [onnx.scores, ...(onnx.emb ? [onnx.emb] : [])];
  const run = async (batch, n, N) => {
    const cols = N, x = new ort.Tensor("float32", batch.subarray(0, n * cols), [n, cols]);
    const out = await session.run({ [onnx.input]: x }, fetches);
    const y = out[onnx.scores], classes = y.dims[y.dims.length - 1];
    const data = new Float32Array(y.data);
    if (onnx.softmax) softmaxRows(data, classes);
    const e = onnx.emb ? out[onnx.emb] : null;
    const res = { data, classes, emb: e ? new Float32Array(e.data) : null, dim: e ? e.dims[e.dims.length - 1] : 0 };
    for (const t of Object.values(out)) { try { t.dispose(); } catch { /* CPU tensors */ } }
    return res;
  };
  return {
    backend: `onnx-${ep}`,
    inputShape: [null, null],
    run,
    async begin(batch, n, N) { return { p: run(batch, n, N) }; },
    async end(h) { return h.p; },
    async warm(B, N) { await run(new Float32Array(B * N), B, N); },
    dispose() { /* the session stays open for the next analysis */ },
  };
}
