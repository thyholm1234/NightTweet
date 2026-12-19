// Thin wrapper around the Rust/WebAssembly audio engine (/assets/wasm/dsp.wasm).
// Works both on the page and inside Web Workers.

const WASM_URL = "/assets/wasm/dsp.wasm";
let enginePromise = null;

export function loadEngine() {
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    let instance;
    if (WebAssembly.instantiateStreaming) {
      try {
        ({ instance } = await WebAssembly.instantiateStreaming(fetch(WASM_URL), {}));
      } catch { instance = null; }
    }
    if (!instance) {
      const bytes = await (await fetch(WASM_URL)).arrayBuffer();
      ({ instance } = await WebAssembly.instantiate(bytes, {}));
    }
    return new Engine(instance.exports);
  })();
  return enginePromise;
}

class Engine {
  constructor(x) { this.x = x; this.version = x.engine_version(); }
  mem() { return this.x.memory.buffer; }
  alloc(bytes) { return this.x.alloc_bytes(bytes); }
  free(ptr, bytes) { this.x.free_bytes(ptr, bytes); }

  /** Float32Array samples → Uint8Array image (cols × rows, row 0 = highest frequency). */
  spectrogram(samples, o) {
    const n = samples.length, nb = n * 4, outBytes = o.cols * o.rows;
    const sp = this.alloc(nb), op = this.alloc(outBytes);
    try {
      new Float32Array(this.mem(), sp, n).set(samples);
      this.x.spectrogram(sp, n, o.sampleRate, o.fft, o.cols, o.rows, o.fmin, o.fmax, o.dbFloor ?? -120, o.dbCeil ?? -15, op);
      if (o.denoise > 0) this.x.denoise(op, o.cols, o.rows, o.denoise);
      return new Uint8Array(this.mem(), op, outBytes).slice();
    } finally { this.free(sp, nb); this.free(op, outBytes); }
  }

  /** Interleaved PCM bytes → mono Float32Array. */
  pcmToMono(bytes, bits, isFloat, channels) {
    const frames = Math.floor(bytes.length / ((bits / 8) * channels));
    const ip = this.alloc(bytes.length), op = this.alloc(frames * 4);
    try {
      new Uint8Array(this.mem(), ip, bytes.length).set(bytes);
      const got = this.x.pcm_to_mono(ip, bytes.length, bits, isFloat ? 1 : 0, channels, op);
      return new Float32Array(this.mem(), op, got).slice();
    } finally { this.free(ip, bytes.length); this.free(op, frames * 4); }
  }

  /** Change sample rate. */
  resample(samples, srIn, srOut) {
    if (srIn === srOut) return samples;
    const nOut = Math.floor((samples.length * srOut) / srIn) + 2;
    const ip = this.alloc(samples.length * 4), op = this.alloc(nOut * 4);
    try {
      new Float32Array(this.mem(), ip, samples.length).set(samples);
      const got = this.x.resample(ip, samples.length, srIn, srOut, op, nOut);
      return new Float32Array(this.mem(), op, got).slice();
    } finally { this.free(ip, samples.length * 4); this.free(op, nOut * 4); }
  }

  /** Band filter (Rust): cut rumble below lowHz and hiss above highHz (0 = off). Returns a new array. */
  bandFilter(samples, sampleRate, lowHz = 0, highHz = 0) {
    if (!(lowHz > 0) && !(highHz > 0)) return samples;
    if (!this.x.band_filter) return samples;
    const nb = samples.length * 4, ip = this.alloc(nb);
    try {
      const view = new Float32Array(this.mem(), ip, samples.length);
      view.set(samples);
      this.x.band_filter(ip, samples.length, sampleRate, lowHz, highHz);
      return new Float32Array(this.mem(), ip, samples.length).slice();
    } finally { this.free(ip, nb); }
  }

  peak(samples) {
    const ip = this.alloc(samples.length * 4);
    try { new Float32Array(this.mem(), ip, samples.length).set(samples); return this.x.peak(ip, samples.length); }
    finally { this.free(ip, samples.length * 4); }
  }
}

/** Is WebAssembly SIMD available? (the engine is compiled with it) */
export function simdSupported() {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch { return false; }
}

// ---------------------------------------------------------------- worker pool
/** Spread spectrogram work over the computer's processor cores. */
export class WorkerPool {
  constructor(size) {
    const cores = navigator.hardwareConcurrency || 2;
    this.size = size || Math.max(1, Math.min(cores - 1, 12));
    this.workers = [];
    this.queue = [];
    this.jobs = new Map();
    this.nextId = 1;
    this.failed = false;
    for (let i = 0; i < this.size; i++) {
      try {
        const w = new Worker("/assets/js/spectro-worker.js", { type: "module" });
        w.busy = 0;
        w.onmessage = (e) => this.done(w, e.data);
        w.onerror = (e) => { this.failed = true; console.warn("worker error", e.message); };
        this.workers.push(w);
      } catch (err) { this.failed = true; console.warn("no workers", err); break; }
    }
  }
  run(msg, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.jobs.set(id, { resolve, reject });
      this.queue.push({ id, msg, transfer });
      this.pump();
    });
  }
  pump() {
    while (this.queue.length) {
      const w = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a), this.workers[0]);
      if (!w || w.busy >= 2) return;
      const job = this.queue.shift();
      w.busy++;
      w.postMessage({ id: job.id, ...job.msg }, job.transfer);
    }
  }
  done(w, data) {
    w.busy = Math.max(0, w.busy - 1);
    const job = this.jobs.get(data.id);
    this.jobs.delete(data.id);
    if (job) (data.error ? job.reject(new Error(data.error)) : job.resolve(data));
    this.pump();
  }
  clearQueue() {
    for (const j of this.queue) { const job = this.jobs.get(j.id); if (job) job.reject(new Error("cancelled")); this.jobs.delete(j.id); }
    this.queue = [];
  }
}
