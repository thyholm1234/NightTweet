// Bird-call models: store them in the browser (IndexedDB), run them on the graphics card with
// TensorFlow.js (WebGPU → WebGL → CPU) or, for .tflite files, with the TFLite WebAssembly runtime.
// Knows two families out of the box – BirdNET (3 s at 48 kHz, plus its location/week geo model)
// and Perch (5 s at 32 kHz) – and accepts any other raw-audio classifier as "own model".
import { loadEngine } from "./engine.js";
import { store } from "./common.js";
import { parseLabel } from "./species.js";
import { registerMelSpecLayer } from "./birdnet-layer.js";
import { chirpityKernels, chirpitySpec } from "./chirpity-spec.js";
import { engine, detect, transport } from "./transport/index.js";
/** Firefox (also in a worker): TF.js' WebGPU backend is not used there unless the person picks it (see loadTf). */
const FIREFOX = typeof navigator !== "undefined" && /\bFirefox\//.test(navigator.userAgent || "");
import { openOnnxRunner, fetchFile as fetchOnnxFile, removeFile as removeOnnxFile, resetSessions as resetOnnx } from "./onnx.js";

const DB_NAME = "nattraek", DB_VER = 1, STORE = "models";
const ACTIVE_KEY = "nattraek.activeModel";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "name" }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const s = t.objectStore(STORE);
    const r = fn(s);
    t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
  });
}
export const listModels = () => tx("readonly", (s) => s.getAll()).then((x) => (x || []).sort((a, b) => a.created - b.created));
export const getModel = (name) => tx("readonly", (s) => s.get(name));
export const putModel = (rec) => tx("readwrite", (s) => s.put(rec));
export const deleteModel = (name) => {
  for (const [k, m] of modelCache) if (k.startsWith(name + "|")) { try { m.dispose(); } catch { /* ignore */ } modelCache.delete(k); }
  return tx("readwrite", (s) => s.delete(name));
};
export const activeModel = { get: () => store.get(ACTIVE_KEY, null), set: (n) => store.set(ACTIVE_KEY, n) };

// ---------------------------------------------------------------- model families
export const PROFILES = {
  birdnet: {
    id: "birdnet", name: "BirdNET", sampleRate: 48000, secs: 3, threshold: 0.5,
    facts: ["3 s lyd ved 48 kHz", "ca. 6.500 arter verden over", "artsnavne på dansk", "geomodel: forventede arter for sted og uge"],
    files: "TFLite-filen (…_Model_FP32.tflite eller FP16), gerne geomodellen (…_MData_Model….tflite) og labels-filen – fx den danske …_Labels_da.txt. Du kan bare vælge hele mappen.",
    source: "BirdNET-Analyzer fra K. Lisa Yang Center for Conservation Bioacoustics (Cornell Lab of Ornithology) og TU Chemnitz.",
    licence: "CC BY-NC-SA 4.0 – må bruges ikke-kommercielt.",
  },
  perch: {
    id: "perch", name: "Perch", sampleRate: 32000, secs: 5, threshold: 0.5,
    facts: ["5 s lyd ved 32 kHz", "op til ca. 15.000 klasser (fugle, frøer, insekter …)", "stærk på svage og fjerne kald", "videnskabelige navne – vises på dansk for kendte trækfugle"],
    files: "En TensorFlow.js-udgave (model.json + *.bin) eller .tflite af Perch, plus klasselisten (labels.csv). Google udgiver Perch på Kaggle som SavedModel; den kan omsættes med tensorflowjs_converter.",
    source: "Perch fra Google Research (bioakustik).",
    licence: "Apache 2.0.",
  },
  chirpity: {
    id: "chirpity", name: "Chirpity Nocmig", sampleRate: 24000, secs: 3, threshold: 0.5,
    facts: ["3 s lyd ved 24 kHz (spektrogram-model)", "trænet på natlige trækkald i Europa", "ca. 430 klasser inkl. støj (vind, regn, bølger)", "flere versioner at vælge imellem"],
    files: "Chirpitys modelmappe: model.json + *.bin og en labels.txt med én klasse pr. linje (Art_Navn).",
    source: "Chirpity (Mattk70/Chirpity-Electron) – Nocmig-model.",
    licence: "CC BY-NC-SA 4.0 – må bruges ikke-kommercielt.",
  },
  custom: {
    id: "custom", name: "Egen model", sampleRate: 48000, secs: 3, threshold: 0.5,
    facts: ["TensorFlow.js eller TFLite", "input: rå lyd, én række lydprøver", "output: én score pr. klasse"],
    files: "model.json + vægtfiler (*.bin) eller en .tflite-fil, og labels.txt med én art pr. linje.",
    source: "", licence: "",
  },
};

// default thresholds of the bundled models that are not a family of their own above
const THRESHOLDS = { nighthawk: 0.8 };   // Nighthawk's own default for its calibrated probabilities

export function guessProfile(chunkSamples, labels = []) {
  if (chunkSamples === 144000) return "birdnet";
  if (chunkSamples === 22050) return "nighthawk";
  if (chunkSamples === 160000) return "perch";
  if (chunkSamples === 72000) return "chirpity";
  const us = labels.filter((l) => l.includes("_")).length;
  if (labels.length > 3000 && us > labels.length * 0.8) return "birdnet";
  return "custom";
}
function rateFor(profile, chunk) {
  if (profile === "birdnet") return 48000;
  if (profile === "perch") return 32000;
  if (profile === "chirpity") return 24000;
  if (profile === "nighthawk") return 22050;
  for (const sr of [48000, 32000, 44100, 22050, 24000, 16000]) if (chunk % sr === 0) return sr;
  return 48000;
}

// ---------------------------------------------------------------- runtimes
let tfPromise = null;
const IN_WORKER = typeof document === "undefined";
function addScript(src) {
  // inside a worker there is no <script>: the UMD files are loaded as modules, which hang tf on the global object
  if (IN_WORKER) return import(/* @vite-ignore */ src);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src; s.async = true;
    s.onload = resolve; s.onerror = () => reject(new Error("Kunne ikke hente " + src));
    document.head.appendChild(s);
  });
}
/** Load TensorFlow.js (served by this site) and pick the fastest backend. */
export function loadTf(prefer) {
  if (tfPromise) return tfPromise;
  tfPromise = (async () => {
    // TF.js assigns `regeneratorRuntime = …` in strict code and, when that global does not exist yet, falls back to
    // Function("r", "regeneratorRuntime = r"): eval, which the desktop app's CSP (no 'unsafe-eval') refuses, so TF.js
    // stopped half-way. With the global already there the plain assignment works.
    if (!("regeneratorRuntime" in self)) self.regeneratorRuntime = undefined;
    await addScript("/assets/vendor/tf.min.js");
    const tf = IN_WORKER ? self.tf : window.tf;
    // onload fires even when the script threw while running (e.g. a frozen Object.prototype): say so plainly
    if (!tf || typeof tf.setBackend !== "function") throw new Error("TensorFlow.js kunne ikke starte i denne browser");
    // Graphics card first: WebGL until "Optimér til denne computer" (or the user under "Avanceret") picks WebGPU, which
    // is loaded whenever the browser has it. The processor (WebAssembly, then plain JS) is only the fallback.
    const allowGpu = !IN_WORKER && typeof navigator !== "undefined" && !!navigator.gpu;
    if (allowGpu) { try { await addScript("/assets/vendor/tf-backend-webgpu.min.js"); } catch { /* WebGL still works */ } }
    // WebAssembly (SIMD) on the processor: one thread per instance – parallel work is done by several workers instead
    let wasmOk = false;
    try {
      await addScript("/assets/vendor/tf-backend-wasm.min.js");
      // threads need cross-origin isolation (COOP/COEP, set by the server and the desktop app); the worker pool in
      // the browser uses one thread per worker instead
      const threads = !IN_WORKER && !!self.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined";
      tf.env().set("WASM_HAS_MULTITHREAD_SUPPORT", threads);
      if (threads) tf.wasm.setThreadsCount(Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1)));
      tf.wasm.setWasmPaths("/assets/vendor/wasm/");
      wasmOk = true;
    } catch { /* optional */ }
    const perf = store.get("nattraek.perf", null) || {};
    prefer = prefer || self.__tfBackend || perf.backend;   // chosen by "Optimér" on the System page
    // Firefox: TF.js on WebGPU lost the graphics card ("Mapping WebGPU buffer failed: Context lost") where Chrome
    // worked, so there WebGPU is only used when the person picked it under "Avanceret"
    if (prefer === "webgpu" && FIREFOX && !perf.manual && !self.__tfBackend) prefer = "webgl";
    // the worker pool and the native engine are ways of running, not tf backends: the main thread uses WebGL
    if (prefer === "pool" || prefer === "native" || /^onnx-/.test(prefer || "") || (prefer === "webgpu" && !allowGpu)) prefer = "webgl";
    const bad = new Set(store.get("nattraek.badbackends", []));
    const order = [...(prefer ? [prefer] : []), "webgl", ...(allowGpu && !FIREFOX ? ["webgpu"] : []), "wasm", "cpu"]
      .filter((b) => b !== "wasm" || wasmOk).filter((b, i, a) => a.indexOf(b) === i && (!bad.has(b) || b === "cpu"));
    // getBackend() throws while the preferred backend has not started, so success is tracked here instead
    let started = false;
    for (const b of order) {
      // the very first WebGPU request right after start-up can come back empty although the card is fine: try again
      for (let attempt = 0; attempt < (b === "webgpu" ? 3 : 1) && !started; attempt++) {
        try { if (tf.findBackendFactory(b) && (await tf.setBackend(b))) { await tf.ready(); started = true; break; } } catch { /* retry / next */ }
        if (b === "webgpu") await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
      if (started) break;
    }
    if (!started) { await tf.setBackend("cpu"); await tf.ready(); }
    try { tf.enableProdMode(); } catch { /* ignore */ }   // skips debug checks
    // (Firefox used to batch 200 WebGPU submits into one for speed; those long submits are the likeliest reason it lost
    // the graphics card, so TF.js' default is used everywhere now)
    return { tf, backend: tf.getBackend() };
  })();
  tfPromise.catch(() => (tfPromise = null));   // a failed start may be retried
  return tfPromise;
}

let tflitePromise = null;
/** Load the TFLite WebAssembly runtime (served by this site) – used for BirdNET's own .tflite files. */
export function loadTflite() {
  if (tflitePromise) return tflitePromise;
  tflitePromise = (async () => {
    const { tf } = await loadTf();
    await addScript("/assets/vendor/tflite/tf-tflite.min.js");
    const tflite = window.tflite;
    if (!tflite) throw new Error("TFLite-motoren kunne ikke starte");
    tflite.setWasmPath("/assets/vendor/tflite/");
    return { tf, tflite };
  })();
  tflitePromise.catch(() => (tflitePromise = null));
  return tflitePromise;
}

export async function loadTfModel(rec) {
  const { tf } = await loadTf();
  registerMelSpecLayer(tf);   // BirdNET's TF.js export needs its custom spectrogram layer
  const jsonFile = new File([rec.json], "model.json", { type: "application/json" });
  const bins = rec.bins.map((b) => new File([b.blob], b.name));
  const handler = tf.io.browserFiles([jsonFile, ...bins]);
  if (rec.format !== "layers-model") return tf.loadGraphModel(handler);
  const m = await tf.loadLayersModel(handler);
  // GPU FFT for BirdNET's spectrogram layers (only kept when it matches the convolution result)
  const fft = [];
  for (const l of m.layers) if (l.verifyFft) fft.push(await l.verifyFft());
  m.__fft = fft.some(Boolean);
  return m;
}

const modelCache = new Map();   // keep a loaded TF.js model for the next analysis (reloading it takes seconds)

/** Pick the class-score output of a model with several outputs (Perch returns embeddings too). */
/** With topK > 0 only the best scores are picked on the graphics card, so a few numbers per window are read back instead of every class. */
function gpuTop(tf, y, emb, topK) {
  const classes = y.shape[y.shape.length - 1];
  if (topK > 0 && topK < classes) {
    try {
      const { values, indices } = tf.topk(y, topK, true);
      y.dispose();
      return { top: { values, indices, k: topK }, classes, emb };
    } catch { /* a backend without TopK: read everything instead */ }
  }
  return { y, classes, emb };
}
function endResult() {
  return async (h) => {
    let out;
    if (h.top) {
      const [val, idx] = await Promise.all([h.top.values.data(), h.top.indices.data()]);
      h.top.values.dispose(); h.top.indices.dispose();
      out = { top: { val, idx, k: h.top.k }, classes: h.classes };
    } else { out = { data: await h.y.data(), classes: h.classes }; h.y.dispose(); }
    out.emb = null; out.dim = 0;
    if (h.emb) { out.emb = await h.emb.data(); out.dim = h.emb.shape[h.emb.shape.length - 1]; h.emb.dispose(); }
    return out;
  };
}
/**
 * Run a batch of silence once so every shader of this batch size is compiled (and the compile has finished)
 * before real audio goes in. The first run of a new shape can otherwise return wrong numbers on some WebGPU drivers.
 */
/**
 * Windows with different content, in every slot of a batch, must score like the same windows in a small batch.
 * (A few graphics drivers/shaders give wrong numbers once the batch is big; identical windows would not show it.)
 */
async function batchIsSane(runner, B, N) {
  if (B <= 4) return true;
  const mk = (k) => { const w = new Float32Array(N); for (let i = 0; i < N; i++) w[i] = Math.sin(i * 0.05 * (k + 1)) * 0.3 + Math.sin(i * 0.0031 * (k + 1) + 1) * 0.2 + (((i * 7919 * (k + 1)) % 1000) / 1000 - 0.5) * 0.1; return w; };
  const wins = [0, 1, 2, 3].map(mk);
  const small = new Float32Array(4 * N); wins.forEach((w, k) => small.set(w, k * N));
  const ref = await runner.run(small, 4, N);
  const x = new Float32Array(B * N); for (let w = 0; w < B; w++) x.set(wins[w % 4], w * N);
  const { data, classes } = await runner.run(x, B, N);
  if (!data || !ref.data) return true;
  // all zeros / constant output is "equal" to itself but is not a result
  let hi = 0, lo = Infinity;
  for (let c = 0; c < classes; c++) { const v = ref.data[c]; if (v > hi) hi = v; if (v < lo) lo = v; }
  if (!(hi - lo > 1e-4)) return false;
  // The test windows give small scores (often all below 0.05), so an absolute tolerance let near-zero garbage through
  // (BirdNET on WebGPU at 32+ windows, GTX 1650). The tolerance is relative to the scores' own range, every class is
  // compared, and the best class of each window must be the same.
  const tol = Math.max(1e-5, 0.02 * (hi - lo));
  for (const w of [0, 1, 2, 3, B >> 1, B - 1]) {
    const r0 = ((w % 4) * classes), r1 = w * classes;
    let d = 0, bestA = 0, bestB = 0;
    for (let c = 0; c < classes; c++) {
      const a = ref.data[r0 + c], b = data[r1 + c];
      if (!(Math.abs(a - b) <= tol)) return false;   // also catches NaN
      if (a > ref.data[r0 + bestA]) bestA = c;
      if (b > data[r1 + bestB]) bestB = c;
      d = Math.max(d, Math.abs(a - b));
    }
    if (bestA !== bestB && d > tol / 2) return false;
  }
  return true;
}
async function warmUp(tf, runner, B, N) {
  const h = await runner.begin(new Float32Array(B * N), B, N);
  try { const be = tf.backend(); if (be && be.checkCompileCompletionAsync) await be.checkCompileCompletionAsync(); } catch { /* ignore */ }
  await runner.end(h);   // result thrown away
}
function pickOutput(tf, y, nLabels) {
  if (y instanceof tf.Tensor) return y;
  const list = Array.isArray(y) ? y : y && typeof y === "object" ? Object.values(y) : [];
  if (!list.length) throw new Error("Modellen gav intet svar");
  const last = (t) => t.shape[t.shape.length - 1];
  const best = (nLabels && list.find((t) => last(t) === nLabels)) || list.reduce((a, b) => (last(b) > last(a) ? b : a));
  for (const t of list) if (t !== best) t.dispose();
  return best;
}
/** Collapse [n, frames, classes] to [n, classes] (max over frames). */
function to2d(tf, y) {
  if (y.shape.length <= 2) return y;
  const r = tf.max(y.reshape([y.shape[0], -1, y.shape[y.shape.length - 1]]), 1);
  y.dispose();
  return r;
}

/**
 * Open a model for running. `run(batch, n, N)` takes n windows of N samples (one Float32Array)
 * and returns { data: Float32Array(n × classes), classes }.
 */
export async function openRunner(rec) {
  // BirdNET+ V3.0, Perch v2, Geomodel V4.1 from the server: onnxruntime-web (ADR-024)
  if (rec.format === "onnx") return openOnnxRunner(rec.onnx, (store.get("nattraek.perf", null) || {}).onnxEp);
  const nLabels = (rec.labels || []).length;
  if (rec.format === "tflite") {
    const { tf, tflite } = await loadTflite();
    const opts = self.crossOriginIsolated ? { numThreads: Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1)) } : {};
    const m = await tflite.loadTFLiteModel(await rec.tflite.arrayBuffer(), opts);
    const inShape = (m.inputs && m.inputs[0] && m.inputs[0].shape) || [1, 0];
    return {
      backend: "tflite-wasm" + (opts.numThreads ? ` ×${opts.numThreads}` : ""),
      inputShape: inShape.map((x) => (x == null || x < 0 ? null : x)),
      async run(batch, n, N) {
        let classes = 0, out = null;
        for (let i = 0; i < n; i++) {
          const shape = inShape.length === 2 ? [1, N] : [1, N, 1].slice(0, inShape.length);
          const x = tf.tensor(batch.subarray(i * N, (i + 1) * N), shape, "float32");
          let y = to2d(tf, pickOutput(tf, m.predict(x), nLabels));
          const d = y.dataSync();
          classes = y.shape[y.shape.length - 1];
          if (!out) out = new Float32Array(n * classes);
          out.set(d.subarray(0, classes), i * classes);
          x.dispose(); y.dispose();
        }
        return { data: out || new Float32Array(0), classes };
      },
      begin(batch, n, N) { return this.run(batch, n, N); },
      async end(h) { return h; },
      dispose() { try { m.modelRunner && m.modelRunner.cleanUp && m.modelRunner.cleanUp(); } catch { /* ignore */ } },
    };
  }
  const { tf } = await loadTf();
  const ckey = `${rec.name}|${rec.created}|${tf.getBackend()}`;
  let model = rec.__model || modelCache.get(ckey);
  if (!model) {
    model = await loadTfModel(rec);
    modelCache.set(ckey, model);
    while (modelCache.size > 4) { const k = modelCache.keys().next().value; try { modelCache.get(k).dispose(); } catch { /* ignore */ } modelCache.delete(k); }
  }
  const inp = (model.inputs && model.inputs[0] && model.inputs[0].shape) || [];
  if (rec.preproc === "chirpity-spec" || (inp.length === 4 && inp[1] >= 64 && inp[2] >= 64)) {
    const H = inp[1], W = inp[2], kern = chirpityKernels(tf, 512);
    const warm = tf.tidy(() => model.predict(tf.zeros([1, H, W, 1])));   // compile shaders once, up front
    await warm.data(); warm.dispose();
    return {
      backend: tf.getBackend(), inputShape: inp.map((x) => (x == null || x < 0 ? null : x)),
      // begin() only queues the work on the graphics card; end() waits for and reads the result
      async begin(batch, n, N, topK = 0) {
        const y0 = tf.tidy(() => {
          const x = tf.tensor2d(batch.subarray(0, n * N), [n, N]);
          return pickOutput(tf, model.predict(chirpitySpec(tf, x, kern, H, W)), nLabels);
        });
        return gpuTop(tf, to2d(tf, y0), null, topK);
      },
      end: endResult(),
      async run(batch, n, N) { return this.end(await this.begin(batch, n, N)); },
      async warm(B, N) { await warmUp(tf, this, B, N); },
      dispose() { /* kept for reuse */ },
    };
  }
  return {
    backend: tf.getBackend(),
    inputShape: inp.map((x) => (x == null || x < 0 ? null : x)),
    // BirdNET: one pass gives both the class scores and the 1024-number "fingerprint" before the classifier layer
    embeds: !!(model.getLayer && (() => { try { return model.getLayer("GLOBAL_AVG_POOL"); } catch { return null; } })()),
    async begin(batch, n, N, topK = 0) {
      const x = inp.length === 3 ? tf.tensor3d(batch.subarray(0, n * N), [n, N, 1]) : tf.tensor2d(batch.subarray(0, n * N), [n, N]);
      let y, emb = null;
      if (this.embeds) {
        if (!model.__emb) model.__emb = tf.model({ inputs: model.inputs, outputs: [model.getLayer("GLOBAL_AVG_POOL").output, model.outputs[0]] });
        [emb, y] = model.__emb.predict(x);
      } else {
        try { y = model.predict(x); } catch { y = await model.executeAsync(x); }
      }
      y = to2d(tf, pickOutput(tf, y, nLabels));
      x.dispose();
      return gpuTop(tf, y, emb, topK);
    },
    end: endResult(),
    async run(batch, n, N) { return this.end(await this.begin(batch, n, N)); },
    async warm(B, N) { await warmUp(tf, this, B, N); },
    dispose() { /* the model stays loaded for the next analysis */ },
  };
}

export function labelName(l) { return parseLabel(l).display; }

// ---------------------------------------------------------------- import
function pickLabelFile(files) {
  const txt = files.filter((f) => /\.(txt|csv)$/i.test(f.name) && !/licen[cs]e|readme|requirements/i.test(f.name));
  const lang = (navigator.language || "da").slice(0, 2).toLowerCase();
  return txt.find((f) => /_da\.txt$/i.test(f.name)) ||
    (lang !== "da" && txt.find((f) => new RegExp(`_${lang}\\.txt$`, "i").test(f.name))) ||
    txt.find((f) => /^(labels?|classes|class_list)\.(txt|csv)$/i.test(f.name)) ||
    txt.find((f) => /labels?\.(txt|csv)$/i.test(f.name)) ||
    txt.find((f) => /label|class/i.test(f.name)) || txt[0] || null;
}
async function readLabels(f) {
  const lines = (await f.text()).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length && /^(label|labels|class|classes|name|names|species|scientific|ebird|code|inat|primary|index)\b/i.test(lines[0]) && !lines[0].includes("_")) lines.shift();
  // "0,Turdus iliacus" → drop a leading index column
  return lines.map((l) => l.replace(/^\d+\s*[,;\t]\s*/, ""));
}
async function uniqueName(name, taken) {
  const existing = new Set([...(await listModels()).map((m) => m.name), ...taken]);
  let n = name, k = 2;
  while (existing.has(n)) n = `${name} (${k++})`;
  return n;
}

/** Look inside a model: classifier or geo model, window length, family, sample rate. */
async function inspect(rec, profile, onStatus) {
  onStatus(`Tester ${rec.name} …`);
  const runner = await openRunner(rec);
  try {
    const shp = runner.inputShape;
    rec.inputShape = shp;
    rec.backend = runner.backend;
    if (shp.length === 4 && shp[1] >= 64 && shp[2] >= 64) { rec.preproc = "chirpity-spec"; rec.specH = shp[1]; rec.specW = shp[2]; }
    const N = rec.preproc ? 72000 : shp.length === 3 && shp[2] === 1 ? shp[1] : shp[shp.length - 1];
    if (shp.length === 2 && shp[1] === 3) {
      rec.kind = "geo"; rec.profile = "birdnet"; rec.supported = true; rec.geoThreshold = 0.03;
    } else if (N && N >= 8000) {
      rec.kind = "classifier";
      rec.chunkSamples = N;
      rec.profile = profile && profile !== "auto" ? profile : guessProfile(N, rec.labels);
      if (rec.preproc) rec.profile = "chirpity";
      rec.sampleRate = rateFor(rec.profile, N);
      rec.supported = true;
      // run once on silence to learn the number of classes
      const { classes } = await runner.run(new Float32Array(N), 1, N);
      rec.classes = classes;
      if (rec.labels.length && rec.labels.length !== classes) rec.labelWarning = `labels-filen har ${rec.labels.length} linjer, modellen ${classes} klasser`;
    } else {
      rec.kind = "classifier"; rec.supported = false; rec.profile = profile || "custom";
    }
  } finally { runner.dispose(); }
  rec.threshold = PROFILES[rec.profile] ? PROFILES[rec.profile].threshold : THRESHOLDS[rec.profile] || 0.5;
}

/**
 * Import models from the files the person picked or dropped (a whole folder is fine):
 * .tflite files and/or a TensorFlow.js model (model.json + *.bin), plus a labels file.
 * `profile` = "birdnet" | "perch" | "custom" | "auto". Returns the stored records.
 */
export async function importModelFiles(fileList, onStatus = () => {}, { profile = "auto", name = "", meta = null } = {}) {
  const files = Array.from(fileList);
  const lf = pickLabelFile(files);
  const labels = lf ? await readLabels(lf) : [];
  const folder = (files.find((f) => f.webkitRelativePath) || { webkitRelativePath: "" }).webkitRelativePath.split("/")[0];
  const recs = [];
  const taken = [];

  for (const f of files.filter((x) => /\.tflite$/i.test(x.name))) {
    onStatus(`Læser ${f.name} (${(f.size / 2 ** 20).toFixed(0)} MB) …`);
    const rec = { name: await uniqueName(name || f.name.replace(/\.tflite$/i, ""), taken), created: Date.now(), format: "tflite", tflite: new Blob([await f.arrayBuffer()]), labels, size: f.size };
    taken.push(rec.name);
    await inspect(rec, profile, onStatus);
    recs.push(rec);
  }

  const jsons = [];
  for (const f of files.filter((x) => /\.json$/i.test(x.name))) {
    try { const j = JSON.parse(await f.text()); if (j.weightsManifest || j.modelTopology) jsons.push([f, j]); } catch { /* not a model */ }
  }
  for (const [jf, json] of jsons) {
    const need = (json.weightsManifest || []).flatMap((g) => g.paths).map((p) => p.split("/").pop());
    const bins = [], missing = [];
    for (const n of need) { const f = files.find((x) => x.name === n); if (f) bins.push({ name: n, blob: new Blob([await f.arrayBuffer()]) }); else missing.push(n); }
    if (missing.length) throw new Error(`Mangler ${missing.length} vægtfil(er): ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? " …" : ""}`);
    const dir = (jf.webkitRelativePath || "").split("/").slice(-2, -1)[0];
    const rec = {
      name: await uniqueName(name || dir || folder || jf.name.replace(/\.json$/i, ""), taken), created: Date.now(),
      json: JSON.stringify(json), bins, labels,
      format: json.format === "layers-model" || (json.modelTopology && json.modelTopology.class_name) ? "layers-model" : "graph-model",
      size: bins.reduce((a, b) => a + b.blob.size, 0),
    };
    taken.push(rec.name);
    await inspect(rec, profile, onStatus);
    recs.push(rec);
  }
  if (!recs.length) throw new Error("Fandt ingen model. Vælg en .tflite-fil, eller model.json sammen med vægtfilerne (*.bin) – eller hele modellens mappe.");

  // a geo model shares the class list with its BirdNET classifier
  for (const r of recs.filter((x) => x.kind === "geo" && !x.labels.length)) {
    const c = recs.find((x) => x.kind === "classifier" && x.labels.length) || (await listModels()).find((x) => x.kind !== "geo" && x.profile === "birdnet" && x.labels.length);
    if (c) r.labels = c.labels;
  }
  for (const r of recs) await putModel(meta ? Object.assign(r, meta) : r);
  const firstClassifier = recs.find((r) => r.kind !== "geo" && r.supported);
  if (firstClassifier && (!activeModel.get() || profile !== "auto")) activeModel.set(firstClassifier.name);
  return recs;
}

// ---------------------------------------------------------------- models served by this site
// The server lists its models in /assets/models/index.json (written by build.py from every folder with a
// model.meta.json). The app fetches a model itself when it is needed and keeps it in the browser (IndexedDB),
// so nobody has to build or import anything. A higher "version" in the catalogue offers an update.
let catalogue = null;
export async function loadCatalogue(force) {
  if (catalogue && !force) return catalogue;
  try {
    const r = await fetch("/assets/models/index.json", { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status);
    catalogue = (await r.json()).models || [];
  } catch { catalogue = []; }
  return catalogue;
}
export const fmtMB = (b) => `${(b / 2 ** 20).toFixed(1)} MB`;

const sameModel = (m, c) => m.catalogId === c.id || m.name === c.name;

async function fetchAndImport(b, total, base, onStatus, activate) {
  let got = base.got;
  const files = [];
  for (const f of b.files) {
    const r = await fetch(b.dir + f.name);
    if (!r.ok) throw new Error(`Kunne ikke hente ${f.name} (${r.status})`);
    const parts = [];
    const reader = r.body && r.body.getReader ? r.body.getReader() : null;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value); got += value.length;
        onStatus(`Henter ${b.name} … ${Math.round((got / total) * 100)} % (${fmtMB(got)} af ${fmtMB(total)})`);
      }
    } else { parts.push(new Uint8Array(await r.arrayBuffer())); got += f.size; onStatus(`Henter ${b.name} … ${Math.round((got / total) * 100)} %`); }
    files.push(new File(parts, f.name));
  }
  base.got = got;
  onStatus(`Gør ${b.name} klar …`);
  const old = (await listModels()).find((m) => sameModel(m, b));
  if (old) await deleteModel(old.name);
  const recs = await importModelFiles(files, onStatus, { profile: b.profile, name: b.name, meta: { catalogId: b.id, version: b.version, family: b.family } });
  if (activate && recs[0].kind !== "geo") activeModel.set(recs[0].name);
  return recs[0];
}

/** The models fetched together with `b`: those that name it as companionOf, and those it lists in `companions`
 * (FrogNET uses BirdNET V2.4's geomodel). */
const companionsOf = (cat, b) => cat.filter((c) => c.companionOf === b.id || (b.companions || []).includes(c.id));

/** Download a catalogue model (and the geo model etc. that belongs to it) with progress, import it and make it the active model. */
export async function installFromServer(id, onStatus = () => {}) {
  const cat = await loadCatalogue();
  const b = cat.find((x) => x.id === id);
  if (!b) throw new Error("Modellen findes ikke på serveren");
  const parts = [b, ...companionsOf(cat, b)];
  const total = parts.reduce((a, c) => a + (c.bytes || 1), 0);
  const base = { got: 0 };
  const rec = await fetchAndImport(b, total, base, onStatus, true);
  for (const c of parts.slice(1)) await fetchAndImport(c, total, base, onStatus, false);
  return rec;
}

/** Catalogue grouped in families (several versions each); companions (geo models) belong to their main model. */
export async function catalogueStatus() {
  const [web, mine, eng, srv] = await Promise.all([loadCatalogue().catch(() => []), listModels().catch(() => []), engineDownloads(), serverOnnxDownloads()]);
  // a server without an engine (Docker) hands out the files and the browser runs them; else the engine has them
  const cat = [...web, ...(srv.length ? srv : eng)];
  const stat = (c) => {
    const m = mine.find((x) => sameModel(x, c));
    if (c.browser) return { ...c, installed: !!m && m.format === "onnx", update: false, rec: m };
    // an engine model is ready when its files are there; the record in the browser is made on "Brug"
    if (c.native) return { ...c, installed: c.engineInstalled, update: false, rec: m };
    return { ...c, installed: !!m, update: !!m && !!m.version && m.version !== c.version, rec: m };
  };
  const families = new Map();
  for (const c of cat.filter((x) => !x.companionOf)) {
    const fam = c.family || c.id;
    if (!families.has(fam)) families.set(fam, { family: fam, name: c.familyName || c.name, versions: [] });
    const comps = companionsOf(cat, c).map(stat);
    families.get(fam).versions.push({ ...stat(c), companions: comps });
  }
  for (const f of families.values()) f.versions.sort((a, b) => String(b.version).localeCompare(String(a.version), "da", { numeric: true }));
  return [...families.values()];
}

/** Make sure some classifier exists: use the active one, or fetch the server's default model. */
export async function ensureModel(onStatus = () => {}) {
  const name = activeModel.get();
  const have = name ? await getModel(name).catch(() => null) : null;
  if (have) return have;
  const mine = (await listModels()).find((m) => m.kind === "classifier" && m.supported);
  if (mine) { activeModel.set(mine.name); return mine; }
  if (engine()) {
    const v = await engineModelRecord().catch(() => null);   // desktop app / server: the engine has it
    if (v) return v;
    // the desktop installers carry no models (ADR-025): the engine fetches BirdNET V2.4 the first time
    const list = engine().modelDownloads ? await engine().modelDownloads().catch(() => []) : [];
    const d = list.find((x) => x.id === "birdnet-v2.4");
    if (d && !d.installed) {
      onStatus("Henter BirdNET V2.4 første gang …");
      return installNative("birdnet-v2.4", (t) => onStatus(`BirdNET V2.4 første gang: ${t}`));
    }
  }
  const cat = await loadCatalogue();
  const main = cat.filter((c) => !c.companionOf), def = main.find((c) => c.default) || main[0];
  return def ? installFromServer(def.id, onStatus) : null;
}

/** Quick test: run the model on a little silence and time it. */
export async function testModel(rec) {
  const runner = await openRunner(rec);
  try {
    if (rec.kind === "geo") {
      const t0 = performance.now();
      const { classes } = await runner.run(new Float32Array([55.7, 12.6, 40]), 1, 3);
      return { backend: runner.backend, ms: performance.now() - t0, classes, secs: 0 };
    }
    const N = rec.chunkSamples, n = 2;
    const t0 = performance.now();
    const { classes } = await runner.run(new Float32Array(n * N), n, N);
    return { backend: runner.backend, ms: performance.now() - t0, classes, secs: (n * N) / rec.sampleRate };
  } finally { runner.dispose(); }
}

// ---------------------------------------------------------------- geo model (BirdNET)
/** BirdNET's week number: 4 "weeks" per month, 1–48. */
export function birdnetWeek(date) { return date.getMonth() * 4 + Math.min(4, Math.max(1, Math.ceil(date.getDate() / 7.75))); }

const geoCache = new Map();
/** Probability that each class occurs at lat/lon in the given week (-1 = whole year). */
export async function geoScores(geoRec, lat, lon, week) {
  const key = `${geoRec.name}|${lat.toFixed(2)}|${lon.toFixed(2)}|${week}`;
  if (geoCache.has(key)) return geoCache.get(key);
  if (geoRec.format === "native" || (geoRec.format === "onnx" && (await engineHas(geoRec.nativeId)))) {
    // a geomodel run by the engine (BirdNET+ Geomodel V4.1 in the desktop app or on a server with an engine)
    const out = Float32Array.from(await engine().geoScores(geoRec.nativeId, lat, lon, week));
    geoCache.set(key, out);
    return out;
  }
  const runner = await openRunner(geoRec);
  try {
    // Geomodel V4.1 has no "whole year" input: the maximum over weeks 1–48, as in the engine
    const weeks = geoRec.yearByWeeks && week < 1 ? Array.from({ length: 48 }, (_, i) => i + 1) : [week];
    const input = new Float32Array(weeks.length * 3);
    weeks.forEach((w, i) => input.set([lat, lon, w], i * 3));
    const { data, classes } = await runner.run(input, weeks.length, 3);
    const out = Float32Array.from(data.subarray(0, classes));
    for (let i = 1; i < weeks.length; i++) for (let c = 0; c < classes; c++) out[c] = Math.max(out[c], data[i * classes + c]);
    geoCache.set(key, out);
    return out;
  } finally { runner.dispose(); }
}

// ---------------------------------------------------------------- analysis
/** What this browser/computer can do – shown on the System page and used to pick candidate paths. */
export async function detectCaps() {
  const c = { cores: navigator.hardwareConcurrency || 1, memory: navigator.deviceMemory || 0, workers: typeof Worker !== "undefined", threads: !!self.crossOriginIsolated, simd: true, webgpu: false, webgl2: false, webgl1: false, gpuName: "" };
  try { c.simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch { c.simd = false; }
  try { if (navigator.gpu) { const a = await navigator.gpu.requestAdapter(); c.webgpu = !!a; if (a) { const i = a.info || (a.requestAdapterInfo && await a.requestAdapterInfo()) || {}; c.gpuName = [i.vendor, i.architecture].filter(Boolean).join(" "); } } } catch { /* none */ }
  try { const cv = document.createElement("canvas"); c.webgl2 = !!cv.getContext("webgl2"); if (!c.webgl2) c.webgl1 = !!(cv.getContext("webgl") || cv.getContext("experimental-webgl")); else c.webgl1 = true; } catch { /* none */ }
  return c;
}

/**
 * Which backend to start on: WebGPU when the browser really gives access to a graphics card, else WebGL, else CPU
 * (that is the order loadTf() tries). Swapping backends inside a running page can leave the graphics driver in a
 * bad state, so no benchmark is run during an analysis; "Optimér til denne computer" on the System page measures
 * everything and then reloads the page.
 */
export async function autoPath() { return store.get("nattraek.perf", null); }

/** An analysis failed on the current backend: mark it bad and move to the next one (the other graphics path, then the processor). */
export async function fallbackBackend() {
  const { tf } = await loadTf();
  const cur = tf.getBackend();
  if (cur === "cpu") return null;
  const bad = new Set(store.get("nattraek.badbackends", [])); bad.add(cur); store.set("nattraek.badbackends", [...bad]);
  store.set("nattraek.perf", null);
  for (const [k, m] of modelCache) { try { m.dispose(); } catch { /* ignore */ } modelCache.delete(k); }
  for (const b of cur === "webgpu" ? ["webgl", "wasm", "cpu"] : cur === "webgl" ? ["webgpu", "wasm", "cpu"] : cur === "wasm" ? ["cpu"] : ["cpu"]) {
    if (bad.has(b) && b !== "cpu") continue;
    try { if (tf.findBackendFactory(b) && (await tf.setBackend(b))) { await tf.ready(); return b; } } catch { /* next */ }
  }
  return null;
}

/** Measure one backend in the current page: windows per second for a few batch sizes (wrong numbers are rejected). */
export async function benchBackend(rec, b, quick, onStatus = () => {}) {
  const { tf } = await loadTf(b);
  const N = rec.chunkSamples, sec = N / (rec.sampleRate || 48000);
  const row = { backend: b, rows: [], best: null };
  if (tf.getBackend() !== b) { row.error = "backenden kunne ikke startes"; return row; }
  const tStart = performance.now();
  let runner = null;
  try {
    onStatus(`${b}: indlæser modellen …`);
    runner = await openRunner(rec);
    for (const B of b === "cpu" || b === "wasm" ? [1, 2] : quick ? [8, 32] : [8, 16, 32, 64]) {
      if (row.rows.length && performance.now() - tStart > 90000) break;   // slow machine: stop growing the batch
      const x = new Float32Array(B * N);
      for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * 0.05) * 0.3 + (Math.random() - 0.5) * 0.2;
      onStatus(`${b}: ${B} ad gangen …`);
      if (runner.warm) await runner.warm(B, N); else await runner.run(x, B, N);   // shader compile / warm-up
      if (!(await batchIsSane(runner, B, N))) { row.error = `forkerte tal ved ${B} ad gangen – springes over`; break; }
      const t0 = performance.now(), reps = b === "cpu" || b === "wasm" || quick ? (b === "cpu" ? 1 : 2) : 3;
      for (let r = 0; r < reps; r++) await runner.run(x, B, N);
      const rate = (B * reps) / ((performance.now() - t0) / 1000);
      row.rows.push({ B, winPerSec: rate, x: rate * sec });
    }
  } catch (err) { row.error = err.message; }
  finally { try { runner && runner.dispose(); } catch { /* ignore */ } }
  if (row.rows.length) row.best = row.rows.reduce((a, c) => (c.winPerSec > a.winPerSec ? c : a));
  return row;
}
/**
 * Free the graphics memory this page holds (models, tensors, the backend and its WebGL context) right away instead of
 * when the page is collected. The benchmark frames call it before they report: with 4 GB cards shared with the desktop
 * the next frame's WebGPU device otherwise failed with VK_ERROR_OUT_OF_DEVICE_MEMORY.
 */
export async function releaseGpu() {
  if (!tfPromise) return;
  try {
    const { tf } = await tfPromise;
    for (const [k, m] of modelCache) { try { m.dispose(); } catch { /* ignore */ } modelCache.delete(k); }
    const be = tf.getBackend();
    let gl = null;
    try { if (be === "webgl") gl = tf.backend().gpgpu && tf.backend().gpgpu.gl; } catch { /* ignore */ }
    tf.disposeVariables();
    try { tf.removeBackend(be); } catch { /* ignore */ }
    try { if (gl) { const ext = gl.getExtension("WEBGL_lose_context"); if (ext) ext.loseContext(); } } catch { /* ignore */ }
  } catch { /* nothing loaded */ }
  tfPromise = null;
}

function benchIsolated(b, rec, quick, onStatus) {
  return new Promise((resolve, reject) => {
    const f = document.createElement("iframe");
    f.hidden = true; f.setAttribute("aria-hidden", "true"); f.title = "måling";
    f.src = `/assets/bench.html?b=${b}&model=${encodeURIComponent(rec.name)}${quick ? "&quick=1" : ""}`;
    const done = (fn, v) => { window.removeEventListener("message", on); clearTimeout(timer); f.remove(); fn(v); };
    const on = (e) => {
      if (e.source !== f.contentWindow || !e.data || e.data.nattraekBench !== b) return;
      if (e.data.status) onStatus(e.data.status); else if (e.data.row) done(resolve, e.data.row); else done(reject, new Error(e.data.error || "måling fejlede"));
    };
    const timer = setTimeout(() => done(reject, new Error("tog for lang tid")), 240000);
    window.addEventListener("message", on);
    document.body.appendChild(f);
  });
}
/**
 * Try every graphics/CPU backend this browser has with a few batch sizes, keep the fastest combination
 * (used from then on) and return the measurements. Takes seconds to a minute.
 */
export async function benchmarkBackends(rec, onStatus = () => {}) {
  const sec = rec.chunkSamples / (rec.sampleRate || 48000);
  const desktop = !!engine() && !!nativeIdFor(rec) && (rec.format !== "onnx" || (await engineHas(rec.nativeId)));
  const results = [];   // one row per way of running: { backend, setting, x, error, detail }
  const row = (backend, setting, x, extra = {}) => results.push({ backend, setting, x: x ? Math.round(x) : null, ...extra });
  // desktop app: the native engine (ONNX Runtime; GPU if the machine has one) measures itself
  if (desktop) {
    try {
      const st = await engine().engineStatus();
      if (!st || !st.available) throw new Error(st ? st.message : "ikke i skrivebordsprogrammet");
      onStatus(`Native motor (${st.device}): måler …`);
      const rows = await engine().benchmark((r) => onStatus(`Native motor: ${r.provider.replace("ExecutionProvider", "")} ${r.precision}, batch ${r.batch}, ${r.sessions} sessioner: ${Math.round(r.x_realtime)}×`), nativeIdFor(rec), 300);
      if (!rows.length) throw new Error("ingen måling lykkedes");
      const top = rows.reduce((a, c) => (c.x_realtime > a.x_realtime ? c : a));
      const label = (r) => `${r.provider.replace("ExecutionProvider", "")} ${r.precision}, batch ${r.batch}${r.sessions > 1 ? `, ${r.sessions} sessioner` : ""}`;
      // the engine itself must use the fastest row: CPU with its batch and sessions, or the GPU with its batch.
      // Without this "automatic" kept using the GPU, also where the CPU measured faster.
      try {
        const cur = await engine().settingsGet();
        const next = top.provider === "CPUExecutionProvider"
          ? { ...cur, provider: "cpu", cpu_batch: top.batch, cpu_sessions: top.sessions }
          : { ...cur, provider: "auto", gpu_batch: top.batch };
        await engine().settingsSet(next);
      } catch (err) { onStatus("Kunne ikke gemme motorens indstilling: " + (err.message || err)); }
      row("native", label(top), top.x_realtime, { cpu: top.provider === "CPUExecutionProvider", detail: rows.map((r) => `${label(r)}: ${Math.round(r.x_realtime)}×`).join(" · ") });
    } catch (err) { row("native", "", 0, { error: err.message || String(err) }); }
  }
  // graphics card through WebGL – measured in a page of its own so no earlier backend disturbs it
  // a model that only exists in the engine (BirdNET+ V3.0, Perch v2) has no browser path to measure
  const browserOk = rec.format !== "native";
  let gl = { rows: [], best: null };
  if (browserOk && rec.format === "onnx") {
    // a downloaded ONNX model: onnxruntime-web on the graphics card (WebGPU) and on the processor (WebAssembly)
    for (const ep of [...(navigator.gpu ? ["webgpu"] : []), "wasm"]) {
      try { const b = await benchOnnx(rec, ep, onStatus); row("onnx-" + ep, `${b.B} ad gangen`, b.x, { batch: b.B, detail: b.rows.map((x) => `${x.B}: ${Math.round(x.x)}×`).join(" · ") }); if (!gl.best || b.x > gl.best.x) gl = { best: b }; }
      catch (err) { row("onnx-" + ep, "", 0, { error: err.message || String(err) }); }
    }
  } else if (browserOk) {
  if (navigator.gpu && FIREFOX) row("webgpu", "", 0, { error: "springes over i Firefox, hvor grafikkortet mistede forbindelsen (Context lost). WebGL bruges i stedet; WebGPU kan stadig vælges under Avanceret" });
  for (const b of ["webgl", ...(navigator.gpu && !FIREFOX ? ["webgpu"] : [])]) {
    let g;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { g = await benchIsolated(b, rec, false, onStatus); } catch (err) { g = { rows: [], best: null, error: err.message }; }
      if (g.best || !/kunne ikke startes/.test(g.error || "")) break;
      onStatus(`${b}: venter på, at grafikkortet frigiver hukommelse …`);   // the previous frame's memory is freed late
      await new Promise((r) => setTimeout(r, 3000));
    }
    row(b, g.best ? `${g.best.B} ad gangen` : "", g.best && g.best.x, { batch: g.best && g.best.B, error: g.error, detail: g.rows.map((r) => `${r.B}: ${Math.round(r.x)}×`).join(" · ") });
    if (g.best && (!gl.best || g.best.x > gl.best.x)) gl = g;
  }
  // the processor through several WebAssembly workers: in a plain browser when WebGL is missing, and in the desktop
  // app always, because sound that cannot go to the engine (the demo night, files joined end to end) takes a
  // browser path, and there the CPU may beat WebGL
  }
  if (browserOk && (desktop || !gl.best) && typeof Worker !== "undefined" && rec.format !== "tflite" && rec.format !== "onnx" && rec.kind !== "geo") {
    try {
      const tried = [];
      for (const w of [...new Set([Math.max(2, Math.floor(defaultWorkers() / 2)), defaultWorkers()])]) {
        onStatus(`CPU-tråde i browseren: prøver ${w} …`);
        tried.push(await benchmarkPool(rec, onStatus, w));
      }
      const top = tried.reduce((a, c) => (c.x > a.x ? c : a));
      row("pool", `${top.workers} tråde`, top.x, { workers: top.workers, detail: tried.map((t) => `${t.workers} tråde: ${Math.round(t.x)}×`).join(" · ") });
    } catch (err) { row("pool", "", 0, { error: err.message }); }
    finally { stopPool(); }
  }
  const win = results.filter((r) => r.x).sort((a, b) => b.x - a.x)[0] || null;
  // the fastest way inside the page, for sound the engine cannot read
  const browserWin = results.filter((r) => r.x && r.backend !== "native").sort((a, b) => b.x - a.x)[0] || null;
  if (win) {
    const onnxWin = results.filter((r) => r.x && /^onnx-/.test(r.backend)).sort((a, b) => b.x - a.x)[0];
    store.set("nattraek.perf", { backend: win.backend, workers: win.workers ?? (browserWin && browserWin.workers), batch: win.batch, model: rec.name, x: win.x, at: Date.now(),
      browser: browserWin ? browserWin.backend : null, onnxEp: onnxWin ? onnxWin.backend.slice(5) : undefined });
    for (const r of results) if ((r.backend === "webgl" || r.backend === "webgpu" || /^onnx-/.test(r.backend)) && r.batch) store.set(`nattraek.batch.${rec.name}|${r.backend}`, r.batch);
  }
  const out = { results, winner: win, model: rec.name, at: Date.now(), desktop };
  store.set("nattraek.perf.results", out);   // stays on the System page until the next measurement
  return out;
}
/** Measures a downloaded ONNX model with onnxruntime-web on one execution provider (wrong numbers are rejected). */
async function benchOnnx(rec, ep, onStatus = () => {}) {
  const N = rec.chunkSamples, sec = N / (rec.sampleRate || 32000), rows = [];
  const label = ep === "wasm" ? "processor" : "WebGPU";
  onStatus(`ONNX Runtime (${label}): indlæser ${rec.name} …`);
  await resetOnnx();   // a fresh session: an earlier graphics-card error leaves the old one unusable
  let runner = await openOnnxRunner(rec.onnx, ep), why = "";
  for (const B of ep === "wasm" ? [2, 4] : [2, 4, 8, 16]) {
    const x = new Float32Array(B * N);
    for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * 0.05) * 0.3 + (Math.random() - 0.5) * 0.2;
    onStatus(`ONNX Runtime (${label}): ${B} ad gangen …`);
    try {
      await runner.warm(B, N);
      if (!(await batchIsSane(runner, B, N))) { why = `forkerte tal ved ${B} ad gangen`; break; }
      const t0 = performance.now();
      for (let k = 0; k < 2; k++) await runner.run(x, B, N);
      rows.push({ B, x: ((B * 2) / ((performance.now() - t0) / 1000)) * sec });
    } catch (err) {
      // a big model can run out of graphics memory at a large batch: keep what worked, with a fresh session
      why = `${B} ad gangen fejlede (${String(err.message || err).split(".")[0].slice(0, 80)})`;
      await resetOnnx();
      break;
    }
  }
  if (!rows.length) throw new Error(why || "ingen størrelse virkede");
  const best = rows.reduce((a, c) => (c.x > a.x ? c : a));
  return { B: best.B, x: best.x, rows };
}
/**
 * Does the GPU FFT make a difference on this computer? Times BirdNET's two spectrogram layers alone and the whole
 * model, once with the convolution and once with the FFT, on the same noise input.
 */
export async function benchmarkFft(rec, B = 16, onStatus = () => {}) {
  const { tf } = await loadTf();
  if (!["webgpu", "webgl"].includes(tf.getBackend())) throw new Error("FFT-testen kræver WebGPU eller WebGL (nu: " + tf.getBackend() + ")");
  const model = await (async () => { const r = await openRunner(rec); r.dispose(); return modelCache.get(`${rec.name}|${rec.created}|${tf.getBackend()}`); })();
  const mel = model && model.layers ? model.layers.filter((l) => l.verifyFft) : [];
  if (!mel.length) throw new Error("Modellen har ikke BirdNETs spektrogram-lag");
  const fftWas = mel.map((l) => l.useFft);
  // the FFT is opt-in, so normally it was never checked: check it now (against the convolution) without switching it on
  for (const l of mel) {
    if (l.fftOk !== undefined) continue;
    onStatus("Kontrollerer GPU-FFT mod foldningen …");
    l.forceVerify = true;
    try { await l.verifyFft(); } finally { l.forceVerify = false; }
  }
  mel.forEach((l, i) => (l.useFft = fftWas[i]));
  const canFft = mel.map((l) => !!l.fftOk);
  if (!canFft.every(Boolean)) throw new Error(mel.some((l) => l.fftOk === undefined)
    ? `GPU-FFT findes ikke på ${tf.getBackend()}-vejen i denne browser`
    : "GPU-FFT gav andre tal end foldningen her, så den bruges ikke");
  const N = rec.chunkSamples;
  const x = tf.tensor2d(Float32Array.from({ length: B * N }, (_, i) => Math.sin(i * 0.05) * 0.3 + (Math.random() - 0.5) * 0.2), [B, N]);
  const time = async (fn, reps = 3) => {
    const sync = async () => { const y = fn(); await (Array.isArray(y) ? y[0] : y).data(); tf.dispose(y); };
    await sync();                                             // warm-up / shader compile
    const t0 = performance.now();
    for (let r = 0; r < reps; r++) await sync();
    return (performance.now() - t0) / reps / B;               // ms per 3 s window
  };
  const out = {};
  try {
    for (const useFft of [false, true]) {
      const key = useFft ? "fft" : "conv";
      mel.forEach((l, i) => (l.useFft = useFft && canFft[i]));
      onStatus(`Måler spektrogram (${key}) …`);
      const spec = await time(() => mel.map((l) => l.call([x])));
      onStatus(`Måler hele modellen (${key}) …`);
      const full = await time(() => model.predict(x));
      out[key] = { spec, full };
    }
  } finally { mel.forEach((l, i) => (l.useFft = fftWas[i])); x.dispose(); }
  out.B = B; out.backend = tf.getBackend(); out.chosen = fftWas.every(Boolean) ? "FFT" : "foldning";
  out.share = out.conv.spec / out.conv.full;
  out.specSpeedup = out.conv.spec / out.fft.spec;
  out.fullSpeedup = out.conv.full / out.fft.full;
  return out;
}
export function resetPerf() {
  const keys = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith("nattraek.batch.") || k === "nattraek.perf") keys.push(k); }
  keys.forEach((k) => localStorage.removeItem(k));
}

/** Analyse with the fastest known path; if the graphics backend breaks, fall back to the next one and go on. */
export async function analyse(src, rec, opts = {}) {
  const status = opts.onStatus || (() => {});
  if (rec.format !== "tflite" && rec.format !== "native" && rec.format !== "onnx") await autoPath(rec, status);
  const perf = store.get("nattraek.perf", null);
  // "Avanceret" on the System page: a batch size the user chose applies to every model (still checked on the card)
  if (perf && perf.manual && perf.batch && !opts.batch) opts = { ...opts, batch: perf.batch };
  // desktop app / server: the engine analyses the file when it can get at it (a path registered in Rust, or an upload)
  let viaBrowser = perf && perf.backend;
  // a browser ONNX model goes to the engine only when the engine has it too
  const engineCan = nativeIdFor(rec) && (rec.format !== "onnx" || (await engineHas(rec.nativeId)));
  if (engineCan && !(perf && perf.backend !== "native")) {
    try {
      // files opened one after another: the engine analyses each file and the times are moved into place
      if (src.kind === "concat" && src.parts.every((p) => p.src.nativeId || p.src.file)) {
        const r = await analyseEngineParts(src, rec, opts);
        if (r) return r;
      }
      const source = await engine().sourceFor(src, status);
      if (source) return await analyseEngine(src, rec, { ...opts, source });
      if (rec.format === "native") throw new Error(src.kind === "demo" ? "Demo-natten er lavet i siden og findes ikke som fil, så motoren kan ikke analysere den. Åbn en lydfil." : "Denne optagelse kan ikke sendes til motoren. Åbn den som en almindelig lydfil.");
      // the demo night and joined files stay in the page: use the fastest way measured there, and say so
      viaBrowser = perf && perf.browser;
      status(`${src.kind === "demo" ? "Demo-natten er lavet i programmet og findes ikke som fil" : "Sammenlagte filer kan ikke sendes til motoren"}, så den analyseres i browseren (${viaBrowser === "pool" ? "CPU-tråde" : "grafikkort via WebGL"}). Åbn en lydfil for at bruge motoren …`);
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      if (rec.format === "native") throw err;   // no browser model to fall back on
      status(`Motoren fejlede (${String(err.message || err).slice(0, 80)}). Bruger browserens vej i stedet …`);
    }
  }
  if (viaBrowser === "pool" && rec.format !== "tflite" && rec.format !== "onnx" && rec.kind !== "geo") {
    try { return await analysePool(src, rec, opts); }
    catch (err) {
      if (opts.signal && opts.signal.aborted) throw err;
      status(`CPU-trådene fejlede (${String(err.message || err).slice(0, 60)}). Bruger grafikkortet i stedet …`);
    }
  }
  try {
    return await analyseOnce(src, rec, opts);
  } catch (err) {
    if (opts.signal && opts.signal.aborted) throw err;
    if (rec.format === "tflite") throw err;
    if (rec.format === "onnx") {   // WebGPU failed: the same model on the processor (WebAssembly)
      if ((store.get("nattraek.perf", null) || {}).onnxEp === "wasm") throw err;
      await resetOnnx();
      store.set("nattraek.perf", { ...(store.get("nattraek.perf", null) || {}), onnxEp: "wasm" });
      status(`Grafikkortet fejlede (${String(err.message || err).slice(0, 60)}). Prøver processoren …`);
      return analyseOnce(src, rec, opts);
    }
    const next = await fallbackBackend();
    if (!next) throw err;
    status(`Grafikbackenden fejlede (${String(err.message || err).slice(0, 60)}). Prøver ${next} …`);
    return analyseOnce(src, rec, opts);
  }
}


// ---------------------------------------------------------------- native engine (desktop app only)
/** The engine's model id for a stored model: the catalogue ids are the manifest ids, Chirpity's have a prefix. */
export function nativeIdFor(rec) {
  if (!engine() || rec.kind === "geo" || rec.format === "tflite") return null;
  if (rec.nativeId) return rec.nativeId;
  const id = rec.catalogId || (rec.meta && rec.meta.catalogId);
  if (!id) return null;
  return /^nocmig-/.test(id) ? "chirpity-" + id : id;
}

/** A model record for an engine model, so analysis works without any model in the browser. */
export async function engineModelRecord(id = "birdnet-v2.4", kinds = ["classifier"]) {
  const T = engine();
  if (!T) return null;
  const m = (await T.modelsList()).find((x) => x.id === id && kinds.includes(x.kind));
  if (!m) return null;
  const labels = await T.modelLabels(id);
  const profile = /^chirpity/.test(id) ? "chirpity" : /^perch/.test(id) ? "perch" : /^nighthawk/.test(id) ? "nighthawk" : "birdnet";
  return { name: m.name, kind: m.kind, format: "native", supported: true, profile, sampleRate: m.sample_rate, chunkSamples: m.window_samples, labels, classes: m.classes, nativeId: id, catalogId: id, threshold: profile === "perch" ? 0.3 : THRESHOLDS[profile] || 0.5, created: Date.now(), size: 0, meta: { catalogId: id } };
}

/** Engine models that are fetched on request, as catalogue entries (desktop app and server only). */
async function engineDownloads() {
  await detect().catch(() => null);   // server mode: the transport is only known after the first request
  const T = engine();
  if (!T || !T.modelDownloads) return [];
  const list = await T.modelDownloads().catch(() => []);
  return list.map((d) => ({ id: d.id, name: d.name, family: d.family, familyName: d.family_name, version: d.version, description: d.description, kind: d.kind, companionOf: d.companion_of || undefined, source: d.source, licence: d.licence, bytes: d.download_bytes, engineInstalled: d.installed, native: true }));
}

/** Fetches an engine model (and its companions) with progress and stores records for it, so it can be chosen like any other model. */
export async function installNative(id, onStatus = () => {}) {
  const T = engine();
  const list = await T.modelInstall(id, (p) => {
    if (p.phase === "download" && p.total) onStatus(`Henter … ${Math.round((p.done / p.total) * 100)} % (${fmtMB(p.done)} af ${fmtMB(p.total)})`);
    else if (p.phase === "labels") onStatus("Gør artslisten klar …");
  });
  return adoptNative(id, list);
}

/**
 * A model download still running in the engine (started before a tab change, or on another page): follows it with
 * onStatus until it ends. → {id, rec} when one ran, else null. The desktop app records the model on completion as
 * installNative would have done.
 */
export async function followNative(onStart = () => {}, onStatus = () => {}) {
  await detect().catch(() => null);
  const T = engine();
  if (!T || !T.modelInstallProgress) return null;
  let cur = await T.modelInstallProgress().catch(() => null);
  if (!cur || !cur.running) return null;
  const id = cur.progress && cur.progress.id;
  onStart(id);
  const say = (p) => {
    if (p && p.phase === "download" && p.total) onStatus(`Henter ${p.file || ""} … ${Math.round((p.done / p.total) * 100)} % (${fmtMB(p.done)} af ${fmtMB(p.total)})`);
    else if (p && p.phase === "labels") onStatus("Gør artslisten klar …");
    else onStatus("Henter modellen …");
  };
  say(cur.progress);
  for (;;) {
    await new Promise((r) => setTimeout(r, 700));
    cur = await T.modelInstallProgress().catch(() => null);
    if (!cur || !cur.running) break;
    say(cur.progress);
  }
  const err = cur && (cur.error || (cur.progress && cur.progress.error));
  if (err) throw Object.assign(new Error(err), { id });
  const list = await T.modelDownloads().catch(() => []);
  const d = list.find((x) => x.id === id);
  if (!d || !d.installed) throw Object.assign(new Error("Hentningen blev afbrudt"), { id });
  return { id, rec: T.kind === "desktop" ? await adoptNative(id, list) : null };
}

/** Records for an installed engine model and its companions; the classifier becomes the active model. */
export async function adoptNative(id, list) {
  const T = engine();
  list = list || (await T.modelDownloads());
  const ids = [id, ...list.filter((d) => d.companion_of === id && d.installed).map((d) => d.id)];
  let main = null;
  for (const x of ids) {
    const rec = await engineModelRecord(x, ["classifier", "geo"]);
    if (!rec) continue;
    const old = (await listModels()).find((m) => m.nativeId === x || m.name === rec.name);
    if (old) await deleteModel(old.name);
    await putModel(rec);
    if (x === id) main = rec;
  }
  if (main && main.kind !== "geo") activeModel.set(main.name);
  return main;
}

/** Deletes an engine model's files and its records. */
export async function removeNative(id) {
  const T = engine();
  const list = await T.modelRemove(id);
  for (const m of await listModels()) if (m.nativeId && !list.some((d) => d.id === m.nativeId && d.installed) && list.some((d) => d.id === m.nativeId)) await deleteModel(m.name);
  return list;
}

// ---------------------------------------------------------------- downloaded models in the browser (ADR-024)
const engineIds = new WeakMap();
/** Does the current engine (desktop app, server) have model `id`? Cached per engine for the page's life. */
export async function engineHas(id) {
  const T = engine();
  if (!T || !id) return false;
  if (!engineIds.has(T)) engineIds.set(T, T.modelsList().then((l) => new Set(l.map((m) => m.id))).catch(() => new Set()));
  return (await engineIds.get(T)).has(id);
}

/** A record for a downloadable model run by onnxruntime-web in the page (`d` from the server's download list). */
function onnxRecord(d, labels, T) {
  const profile = /^perch/.test(d.id) ? "perch" : "birdnet";
  return {
    name: d.name, kind: d.kind, format: "onnx", supported: true, profile, sampleRate: d.sample_rate, chunkSamples: d.window_samples,
    labels, classes: d.classes, nativeId: d.id, catalogId: d.id, yearByWeeks: !!d.year_by_weeks,
    threshold: profile === "perch" ? 0.3 : 0.5, created: Date.now(), size: d.model_bytes,
    onnx: { url: T.downloadFileUrl(d.id), sha256: d.model_sha256, bytes: d.model_bytes, input: d.input, scores: d.outputs[0], emb: d.embeddings ? d.outputs[1] : null, softmax: d.output === "softmax" },
    meta: { catalogId: d.id, version: d.version },
  };
}

/** The server the page came from, when it is the one to fetch downloadable models from (not its own engine). */
function onnxServer() {
  const T = transport();
  return T && T.kind === "server" && T.downloadFileUrl && engine() !== T ? T : null;
}

/** Downloadable models on the server, as catalogue entries the browser runs itself. */
async function serverOnnxDownloads() {
  await detect().catch(() => null);
  const T = onnxServer();
  if (!T) return [];
  const list = await T.modelDownloads().catch(() => []);
  return list.map((d) => ({ id: d.id, name: d.name, family: d.family, familyName: d.family_name, version: d.version,
    description: d.description.replace(/ Kører i motoren \(skrivebordsprogram eller server\)\./, ""), kind: d.kind,
    companionOf: d.companion_of || undefined, source: d.source, licence: d.licence, bytes: d.model_bytes,
    serverInstalled: d.installed, browser: true }));
}

/**
 * Fetches a downloadable model into this browser: the server fetches it from the publisher first if it has not
 * (administrators only), then the page fetches the file and label list from the server, checks the SHA-256 and keeps
 * them. Companions (Geomodel V4.1 with BirdNET+ V3.0) come along. The classifier becomes the active model.
 */
export async function installOnnx(id, onStatus = () => {}) {
  const T = onnxServer();
  if (!T) throw new Error("Modellen kan kun hentes fra en Nattræk-server");
  let list = await T.modelDownloads();
  const want = (l) => [l.find((x) => x.id === id), ...l.filter((x) => x.companion_of === id)].filter(Boolean);
  if (!want(list).length) throw new Error("Serveren kender ikke modellen");
  if (want(list).some((x) => !x.installed)) {
    const u = T.user && T.user();
    if (!u || !u.admin) throw new Error(`${want(list)[0].name} er ikke hentet på serveren endnu. Bed en administrator hente den her på siden.`);
    list = await T.modelInstall(id, (p) => {
      if (p.phase === "download" && p.total) onStatus(`Serveren henter ${p.file} fra udgiveren … ${Math.round((p.done / p.total) * 100)} % (${fmtMB(p.done)} af ${fmtMB(p.total)})`);
      else if (p.phase === "labels") onStatus("Serveren gør artslisten klar …");
    });
  }
  let main = null;
  for (const d of want(list)) {
    const labels = await T.downloadLabels(d.id);
    const rec = onnxRecord(d, labels, T);
    await fetchOnnxFile(rec.onnx, d.name, onStatus);
    for (const m of await listModels()) if (m.catalogId === d.id || m.name === rec.name) await deleteModel(m.name);
    await putModel(rec);
    if (d.id === id) main = rec;
  }
  if (main && main.kind !== "geo") activeModel.set(main.name);
  onStatus(`Starter ${main.name} …`);
  const t = await testModel(main).catch(() => null);
  return { ...main, backend: t ? t.backend : "onnx" };
}

/** Removes a downloadable model (and its companions) from this browser; the server keeps its files. */
export async function removeOnnx(id) {
  for (const m of await listModels()) {
    if (m.format === "onnx" && (m.catalogId === id || (m.kind === "geo" && /^birdnet-geo-v4/.test(m.catalogId) && id === "birdnet-v3.0"))) {
      await removeOnnxFile(m.onnx);
      await deleteModel(m.name);
    }
  }
}

/** Files opened one after another, analysed by the engine one file at a time; detections are moved to their place
 * in the joined recording. Null when a part cannot be sent to the engine. (No embeddings: their time grid would not
 * be even across the joins.) */
async function analyseEngineParts(src, rec, opts) {
  const T = engine(), from = opts.from ?? 0, to = opts.to ?? src.duration;
  const onProgress = opts.onProgress || (() => {}), total = Math.max(1e-6, to - from);
  const all = [];
  let backend = "", step = 0, done = 0;
  for (const p of src.parts) {
    const a = Math.max(from, p.offset), b = Math.min(to, p.offset + p.duration);
    if (b <= a) continue;
    const source = await T.sourceFor(p.src, opts.onStatus || (() => {}));
    if (!source) return null;
    const shift = (d) => ({ ...d, t: +(d.t + p.offset).toFixed(3) });
    const r = await analyseEngine(p.src, rec, { ...opts, source, from: a - p.offset, to: b - p.offset,
      onProgress: (f, dets) => onProgress(Math.min(1, (done + f * (b - a)) / total), all.concat(dets.map(shift))) });
    for (const d of r.dets) all.push(shift(d));
    backend = r.backend; step = r.step; done += b - a;
    if (opts.signal && opts.signal.aborted) break;
  }
  onProgress(1, all);
  return { dets: all, backend, step, embeddings: null, runner: null };
}

/** One job in the engine (desktop: Rust in this process; server: its engine): decoding, resampling, windows, inference
 * and top-K all happen there. `source` comes from the transport's sourceFor(). */
export async function analyseEngine(src, rec, { source, from = 0, to = src.duration, floor, overlap = 0, lowHz = 0, highHz = 0, topK = 8, onProgress = () => {}, onStatus = () => {}, signal, geo = null } = {}) {
  const T = engine();
  const sr = rec.sampleRate || 48000, chunkSec = rec.chunkSamples / sr;
  const step = Math.max(0.5, chunkSec - Math.min(Math.max(0, overlap), chunkSec - 0.5));
  const parsed = (rec.labels || []).map(parseLabel);
  const dets = [];
  let provider = "", jobId = null, failed = null, done = null;
  const finished = new Promise((resolve) => { done = resolve; });
  const toDet = (d) => {
    const L = parsed[d.class];
    return { t: +d.t_start.toFixed(3), dur: chunkSec, cls: d.class, label: L ? L.display : d.common, sci: L ? L.sci : d.species, nb: L ? L.nonBird : false, k: L ? L.kind : "bird", m: rec.name, conf: +d.confidence.toFixed(4) };
  };
  const onEvent = (ev) => {
    if (ev.type === "started") { provider = ev.provider; onStatus(`Analyserer med ${provider.replace("ExecutionProvider", "")} …`); }
    else if (ev.type === "detections") { for (const d of ev.items) dets.push(toDet(d)); }
    else if (ev.type === "progress") onProgress(ev.total ? Math.min(1, ev.done / ev.total) : 0, dets);
    else if (ev.type === "warning") onStatus(ev.message);
    else if (ev.type === "finished") done(ev.stats);
    else if (ev.type === "failed") { failed = ev; done(null); }
  };
  const onAbort = () => { if (jobId) T.analyseCancel(jobId).catch(() => {}); };
  if (signal) signal.addEventListener("abort", onAbort);
  try {
    jobId = await T.analyseStart({
      source, model: nativeIdFor(rec), from, to, overlap, threshold: floor ?? 0.005, top_k: topK,
      band: lowHz || highHz ? [lowHz || 0, highHz || 0] : null, geo, embeddings: true,
    }, onEvent);
    if (signal && signal.aborted) onAbort();
    const stats = await finished;
    if (signal && signal.aborted) return { dets, backend: "native", step, embeddings: null, runner: null };
    if (failed) throw new Error(failed.message);
    onProgress(1, dets);
    let embeddings = null;
    try {
      const e = await T.analyseEmbeddings(jobId);
      embeddings = { model: rec.name, from, step, chunkSec, sr, dim: e.dim, count: e.rows, data: e.data };
    } catch { /* the model has none */ }
    const where = T.kind === "server" ? "server" : "native";
    return { dets, backend: `${where}: ${provider.replace("ExecutionProvider", "")} (${Math.round(stats.speed_x_realtime)}×)`, step, embeddings, runner: null };
  } finally { if (signal) signal.removeEventListener("abort", onAbort); }
}

// ---------------------------------------------------------------- CPU worker pool
let pool = null;
const defaultWorkers = () => Math.max(2, Math.min(16, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
export function stopPool() { if (pool) { pool.workers.forEach((w) => w.terminate()); pool = null; } }
async function getPool(rec, n, onStatus) {
  if (pool && pool.key === `${rec.name}|${rec.created}` && pool.workers.length === n) return pool;
  stopPool();
  const workers = [];
  const p = { key: `${rec.name}|${rec.created}`, workers };
  onStatus(`Starter ${n} CPU-tråde …`);
  await Promise.all(Array.from({ length: n }, () => new Promise((resolve, reject) => {
    const w = new Worker("/assets/js/cpu-worker.js", { type: "module" });
    w.onerror = (e) => reject(new Error("CPU-tråd kunne ikke starte: " + (e.message || "")));
    w.onmessage = (e) => { if (e.data.type === "ready") resolve(); };
    w.postMessage({ type: "init", rec });
    workers.push(w);
  })).concat([]));
  pool = p;
  return p;
}
/**
 * Analysis on several CPU workers: the recording is cut into tasks of about a minute; every worker takes the next task as soon
 * as it is free. Each worker runs the model with WebAssembly on one thread – many single-thread instances scale far better than
 * one instance with many threads.
 */
export async function analysePool(src, rec, { from = 0, to = src.duration, overlap = 0, floor, lowHz = 0, highHz = 0, topK = 8, onProgress = () => {}, onStatus = () => {}, signal, workers } = {}) {
  if (typeof Worker === "undefined") throw new Error("Browseren har ikke Web Workers");
  const sr = rec.sampleRate || 48000, N = rec.chunkSamples, chunkSec = N / sr;
  const step = Math.max(0.5, chunkSec - Math.min(Math.max(0, overlap), chunkSec - 0.5));
  const nWin = Math.max(0, Math.ceil((to - from) / step - 1e-6));
  const n = Math.max(1, Math.min(workers || +(store.get("nattraek.perf", null) || {}).workers || defaultWorkers(), Math.max(1, Math.ceil(nWin / 8))));
  const P = await getPool(rec, n, onStatus);
  const perTask = Math.max(8, Math.min(40, Math.ceil(nWin / (n * 3))));   // windows per task: small enough to balance the load
  const tasks = [];
  for (let w = 0; w < nWin; w += perTask) tasks.push({ id: tasks.length, w0: w, count: Math.min(perTask, nWin - w) });
  const results = new Array(tasks.length);
  let nextTask = 0, doneWin = 0, failure = null;
  onProgress(0, []);
  const run = (worker) => new Promise((resolve) => {
    const loop = async () => {
      if (failure || (signal && signal.aborted) || nextTask >= tasks.length) return resolve();
      const t = tasks[nextTask++];
      const t0 = from + t.w0 * step, t1 = Math.min(to, t0 + t.count * step);
      let pcm;
      try { pcm = await src.read(t0, Math.min(src.duration, t1 - step + chunkSec + 0.01)); } catch (err) { failure = err; return resolve(); }
      pcm = new Float32Array(pcm);   // own copy: it is handed over to the worker
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "done") { results[t.id] = { ...m, t0 }; doneWin += t.count; onProgress(Math.min(1, doneWin / nWin), []); loop(); }
        else if (m.type === "error") { failure = new Error(m.message); resolve(); }
      };
      worker.postMessage({ type: "task", id: t.id, pcm, sr: src.sampleRate, to: t1 - t0, opts: { floor, overlap, lowHz, highHz, topK } }, [pcm.buffer]);
    };
    loop();
  });
  if (signal) signal.addEventListener("abort", stopPool, { once: true });
  onStatus(`Analyserer på ${n} CPU-tråde …`);
  await Promise.all(P.workers.map(run));
  if (failure) { stopPool(); throw failure; }
  if (signal && signal.aborted) { stopPool(); return { dets: [], backend: "pool", step, embeddings: null, runner: null }; }
  const dets = [], embParts = [];
  for (const r of results) {
    if (!r) continue;
    for (const d of r.dets) { d.t = +(d.t + r.t0).toFixed(3); dets.push(d); }
    if (r.emb) embParts.push({ ...r.emb, t0: r.t0 });
  }
  let embeddings = null;
  if (embParts.length) {
    const dim = embParts[0].dim, total = embParts.reduce((a, c) => a + c.data.length, 0), all = new Float32Array(total);
    let o = 0; for (const c of embParts) { all.set(c.data, o); o += c.data.length; }
    embeddings = { model: rec.name, from, step, chunkSec, sr: embParts[0].sr, dim, count: total / dim, data: all };
  }
  onProgress(1, dets);
  return { dets, backend: `cpu×${n}`, step, embeddings, runner: null };
}
/** Speed of the worker pool in times real time (noise input, model already loaded). */
export async function benchmarkPool(rec, onStatus = () => {}, workers = defaultWorkers()) {
  const sr = rec.sampleRate || 48000, N = rec.chunkSamples, sec = N / sr;
  const dur = Math.max(60, workers * sec * 6);
  const pcm = new Float32Array(Math.floor(dur * sr)).map((_, i) => Math.sin(i * 0.05) * 0.3 + (Math.random() - 0.5) * 0.2);
  const src = { duration: dur, sampleRate: sr, name: "bench", async read(a, b) { return pcm.subarray(Math.floor(a * sr), Math.floor(b * sr)); } };
  await getPool(rec, workers, onStatus);
  await analysePool(src, rec, { to: Math.min(dur, workers * sec * 2), workers, onStatus: () => {} });   // warm-up: every worker builds its model
  onStatus(`CPU-tråde: ${workers} ad gangen …`);
  const t0 = performance.now();
  await analysePool(src, rec, { workers, onStatus: () => {} });
  return { workers, x: dur / ((performance.now() - t0) / 1000) };
}

/** Time a few batch sizes on this machine's hardware once and remember the fastest (per model and backend). */
export async function tuneBatch(runner, rec, N, onStatus = () => {}) {
  const gpu = /webgpu|webgl/.test(runner.backend);
  const key = `nattraek.batch.${rec.name}|${runner.backend}`;
  const saved = +store.get(key, 0);
  if (saved) return saved;
  const sizes = gpu ? [8, 16, 32, 64] : [1, 2, 4, 8];
  let best = sizes[0], bestRate = 0, ref = null;
  const mkInput = (B) => { const x = new Float32Array(B * N); for (let i = 0; i < N; i++) x[i] = Math.sin(i * 0.05) * 0.3 + Math.sin(i * 0.0031 + 1) * 0.2; for (let w = 1; w < B; w++) x.copyWithin(w * N, 0, N); return x; };
  for (const B of sizes) {
    try {
      const x = mkInput(B);
      onStatus(`Finjusterer hastighed (${B} ad gangen) …`);
      if (runner.warm) await runner.warm(B, N); else await runner.run(x, B, N);   // compile the shaders for this size
      if (!(await batchIsSane(runner, B, N))) break;          // wrong numbers at this size on this GPU: stop here
      const t0 = performance.now();
      const reps = 2;
      for (let r = 0; r < reps; r++) await runner.run(x, B, N);
      const rate = (B * reps) / ((performance.now() - t0) / 1000);   // windows per second
      if (rate > bestRate * 1.05) { bestRate = rate; best = B; }
      else if (rate < bestRate * 0.9) break;          // getting slower: stop growing
    } catch { break; }                                // out of memory etc.
  }
  store.set(key, best);
  return best;
}

/**
 * Run a classifier over [from, to) seconds of `src`. Keeps the best `topK` classes per window
 * above `floor`, so the filters can be changed afterwards without running again.
 * Calls onProgress(fraction, detections) and stops when signal.aborted.
 */
export async function analyseOnce(src, rec, { from = 0, to = src.duration, floor, overlap = 0, lowHz = 0, highHz = 0, batch = 0, topK = 8, onProgress = () => {}, onStatus = () => {}, signal } = {}) {
  if (rec.kind === "geo") throw new Error("Det er en geomodel – vælg en artsmodel (BirdNET, Perch eller egen) til analysen.");
  if (!rec.supported) throw new Error("Modellen tager ikke rå lyd som input – den kan ikke bruges her endnu.");
  const engine = await loadEngine();
  const runner = await openRunner(rec);
  const sr = rec.sampleRate || 48000, N = rec.chunkSamples, chunkSec = N / sr;
  const step = Math.max(0.5, chunkSec - Math.min(Math.max(0, overlap), chunkSec - 0.5));
  const lo = floor ?? 0.005;   // keep nearly everything so the toolbar slider can go down to 0 %
  const parsed = (rec.labels || []).map(parseLabel);
  const dets = [];
  let logits = null, embDim = 0;
  // fastest settings: big batches on the graphics card, small on CPU; always the same batch shape so shaders compile once
  const gpu = /webgpu|webgl/.test(runner.backend);
  // batch size: what "Optimér til denne computer" found, else a safe default. (Trying many sizes during an analysis
  // filled the graphics memory with buffers and left the card returning zeros, so that is done on the System page only.)
  // a downloaded ONNX model is 5–10× larger than BirdNET V2.4: 8 windows is the safe start on a small graphics card
  let B = batch || +store.get(`nattraek.batch.${rec.name}|${runner.backend}`, 0) || (gpu ? (rec.format === "onnx" ? 8 : 16) : 2);
  // read, resample and filter the next batch while the model is busy with the current one
  const prepare = async (t) => {
    const n = Math.max(1, Math.min(B, Math.ceil((to - t) / step - 1e-6)));
    const end = Math.min(src.duration, t + step * (n - 1) + chunkSec);
    let audio = engine.resample(await src.read(t, end), src.sampleRate, sr);
    if (lowHz > 0 || highHz > 0) audio = engine.bandFilter(audio, sr, lowHz, highHz);
    const buf = new Float32Array(B * N);
    for (let i = 0; i < n; i++) {
      const off = Math.round(i * step * sr);
      if (off < audio.length) buf.set(audio.subarray(off, Math.min(audio.length, off + N)), i * N);
    }
    return { t, n, buf };
  };
  if (runner.warm) {
    onStatus("Klargør grafikkortet …");
    await runner.warm(B, N);
    // test with real data; the first try may be wrong on some drivers, so try again, then try a smaller batch
    for (let ok = false, tries = 0; !ok; tries++) {
      ok = await batchIsSane(runner, B, N);
      if (ok) break;
      if (tries >= 2) {
        if (B <= 4) throw new Error("Grafikkortet giver forkerte resultater");
        B = Math.max(4, B >> 1); tries = -1; await runner.warm(B, N);
      }
    }
  }
  // keeps the best topK classes of one window without sorting thousands of values
  const pickTop = (data, i, classes) => {
    const top = [];
    const base = i * classes;
    for (let c = 0; c < classes; c++) {
      let p = data[base + c];
      if (logits) p = 1 / (1 + Math.exp(-p));
      if (p < lo || (top.length === topK && p <= top[topK - 1][1])) continue;
      let k = top.length < topK ? top.length : topK - 1;
      while (k > 0 && top[k - 1][1] < p) { top[k] = top[k - 1]; k--; }
      top[k] = [c, p];
    }
    return top;
  };
  const embChunks = [];
  const collect = ({ data, classes, emb, dim, top: gt }, t, n) => {
    if (emb && dim) embChunks.push(emb.slice(0, n * dim));
    if (dim) embDim = dim;
    if (gt) {   // best scores already picked on the graphics card
      if (logits === null) { logits = false; for (let i = 0; i < gt.val.length; i++) if (gt.val[i] < 0 || gt.val[i] > 1) { logits = true; break; } }
      for (let i = 0; i < n; i++) for (let j = 0; j < gt.k; j++) {
        let p = gt.val[i * gt.k + j]; if (logits) p = 1 / (1 + Math.exp(-p));
        if (p < lo) continue;
        const c = gt.idx[i * gt.k + j], L = parsed[c];
        dets.push({ t: +(t + i * step).toFixed(3), dur: chunkSec, cls: c, label: L ? L.display : `Klasse ${c}`, sci: L ? L.sci : "", nb: L ? L.nonBird : false, k: L ? L.kind : "bird", m: rec.name, conf: +p.toFixed(4) });
      }
      return;
    }
    if (logits === null) { let mn = Infinity, mx = -Infinity; for (let i = 0; i < Math.min(data.length, 20000); i++) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; } logits = mn < 0 || mx > 1; }
    for (let i = 0; i < n; i++) {
      for (const [c, p] of pickTop(data, i, classes)) {
        const L = parsed[c];
        dets.push({ t: +(t + i * step).toFixed(3), dur: chunkSec, cls: c, label: L ? L.display : `Klasse ${c}`, sci: L ? L.sci : "", nb: L ? L.nonBird : false, k: L ? L.kind : "bird", m: rec.name, conf: +p.toFixed(4) });
      }
    }
  };
  try {
    onProgress(0, dets);
    let next = from < to && !(signal && signal.aborted) ? prepare(from) : null;
    let prev = null, lastYield = performance.now();
    // software pipeline: queue batch k+1 on the GPU before reading the result of batch k
    while (next) {
      const cur = await next;
      if (signal && signal.aborted) break;
      const h = await runner.begin(cur.buf, B, N, topK);
      const tNext = cur.t + step * B;
      next = tNext < to ? prepare(tNext) : null;
      next && next.catch(() => {});
      if (prev) collect(await runner.end(prev.h), prev.t, prev.n);
      prev = { h, t: cur.t, n: cur.n };
      onProgress(Math.min(1, (cur.t + step * cur.n - from) / (to - from)), dets);
      if (performance.now() - lastYield > 60) { await new Promise((r) => setTimeout(r, 0)); lastYield = performance.now(); }
    }
    if (prev) {
      if (signal && signal.aborted) { try { await runner.end(prev.h); } catch { /* ignore */ } }
      else { collect(await runner.end(prev.h), prev.t, prev.n); onProgress(1, dets); }
    }
  } finally { runner.dispose(); }
  let embeddings = null;
  if (embChunks.length && embDim) {
    const total = embChunks.reduce((a, c) => a + c.length, 0), all = new Float32Array(total);
    let o = 0; for (const c of embChunks) { all.set(c, o); o += c.length; }
    embeddings = { model: rec.name, from, step, chunkSec, sr, dim: embDim, count: total / embDim, data: all };
  }
  return { dets, backend: runner.backend, step, embeddings, runner: null };
}
