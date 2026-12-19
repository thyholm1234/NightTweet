// Web Worker: computes spectrogram images with the WebAssembly engine.
import { loadEngine } from "./engine.js";

const ready = loadEngine();

self.onmessage = async (e) => {
  const { id, samples, opts } = e.data;
  try {
    const engine = await ready;
    const t0 = performance.now();
    const img = engine.spectrogram(samples, opts);
    self.postMessage({ id, img, ms: performance.now() - t0 }, [img.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
