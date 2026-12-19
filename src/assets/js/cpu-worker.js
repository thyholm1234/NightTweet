// One member of the CPU worker pool: runs a model on the processor with TensorFlow.js + WebAssembly (SIMD),
// one thread. Several of these side by side use all cores (see analysePool in models.js).
self.__tfBackend = "wasm";
import { analyseOnce } from "./models.js";

let rec = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") { rec = m.rec; self.postMessage({ type: "ready" }); return; }
    if (m.type === "task") {
      const sr = m.sr, pcm = m.pcm;
      const src = { duration: pcm.length / sr, sampleRate: sr, name: "task", async read(a, b) { return pcm.subarray(Math.max(0, Math.floor(a * sr)), Math.min(pcm.length, Math.floor(b * sr))); } };
      const r = await analyseOnce(src, rec, { ...m.opts, from: 0, to: m.to, batch: m.opts.batch || 0 });
      const emb = r.embeddings;
      self.postMessage({ type: "done", id: m.id, dets: r.dets, backend: r.backend, step: r.step, emb }, emb ? [emb.data.buffer] : []);
    }
  } catch (err) {
    self.postMessage({ type: "error", id: m.id, message: String((err && err.message) || err) });
  }
};
