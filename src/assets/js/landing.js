// Landing page: sign-in card, live hardware check and a live preview drawn by the real engine.
import { $, $$, esc, gpuInfo, updateGpuChips, session } from "./common.js";
import { loadEngine, simdSupported } from "./engine.js";
import { createRenderer } from "./render.js";
import { DemoSource } from "./audio.js";
import { mountAuth } from "./auth.js";

mountAuth();

const s = session.get();
if (s) {
  $$("[data-signed-in]").forEach((el) => (el.hidden = false));
  $$("[data-signed-in-name]").forEach((el) => (el.textContent = s.name));
}

gpuInfo().then((info) => {
  updateGpuChips(info);
  const cores = $("[data-cores]");
  if (cores) cores.innerHTML = `<b>${info.cores}</b> processorkerner`;
  const mem = $("[data-mem]");
  if (mem) mem.innerHTML = info.memory ? `<b>≥ ${info.memory} GB</b> hukommelse` : "hukommelse: ukendt";
});
const simd = $("[data-simd]");
if (simd) simd.innerHTML = `<b>WebAssembly</b>${simdSupported() ? " + SIMD" : ""}`;

// Live preview: three 20-second rows from the demo night, computed by the Rust engine
(async () => {
  const host = $("[data-preview-rows]");
  if (!host) return;
  try {
    const [engine, renderer] = await Promise.all([loadEngine(), createRenderer()]);
    renderer.setColormap("nat");
    renderer.setLevels(0, 1.3);
    const src = new DemoSource();
    const base = 2 * 3600 + 7 * 60; // 20:28:00 in the demo night
    const canvases = $$("canvas", host);
    for (let i = 0; i < canvases.length; i++) {
      const c = canvases[i];
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      c.width = Math.max(64, Math.round(c.clientWidth * dpr));
      c.height = Math.max(32, Math.round(c.clientHeight * dpr));
      const view = renderer.attach(c);
      view.keep = true;
      const samples = await src.read(base + i * 20, base + (i + 1) * 20);
      const img = engine.spectrogram(samples, { sampleRate: src.sampleRate, fft: 1024, cols: c.width, rows: c.height, fmin: 0, fmax: 12000, denoise: 0.6, dbFloor: -120, dbCeil: -15 });
      view.draw(img, c.width, c.height);
    }
    const tag = $("[data-preview-tag]");
    if (tag) tag.textContent = `Tegnet live af lydmotoren · ${renderer.kind === "webgpu" ? "WebGPU" : "Canvas"}`;
  } catch (err) {
    const tag = $("[data-preview-tag]");
    if (tag) tag.textContent = "Forhåndsvisning utilgængelig: " + esc(err.message);
  }
})();
