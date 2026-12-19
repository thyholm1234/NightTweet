// Draws spectrogram images on the graphics card (WebGPU), with a 2D-canvas fallback.
// Colour map, brightness and contrast are applied by the GPU, so changing them is instant.

const STOPS = {
  nat: [[0, 6, 3, 18], [0.2, 40, 12, 86], [0.42, 112, 30, 128], [0.62, 196, 58, 108], [0.8, 247, 128, 70], [0.92, 252, 200, 90], [1, 255, 250, 215]],
  viridis: [[0, 68, 1, 84], [0.25, 59, 82, 139], [0.5, 33, 145, 140], [0.75, 94, 201, 98], [1, 253, 231, 37]],
  is: [[0, 4, 8, 20], [0.35, 12, 50, 92], [0.6, 30, 120, 170], [0.82, 120, 210, 230], [1, 245, 255, 255]],
  graa: [[0, 0, 0, 0], [1, 255, 255, 255]],
  papir: [[0, 255, 255, 255], [0.5, 150, 150, 150], [1, 0, 0, 0]],
};
export const COLORMAPS = { nat: "Nat (lilla)", viridis: "Viridis", is: "Is (blå)", graa: "Gråtone", papir: "Papir (sort på hvid)" };

export function makeLut(name) {
  const stops = STOPS[name] || STOPS.nat;
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let j = 0;
    while (j < stops.length - 2 && t > stops[j + 1][0]) j++;
    const a = stops[j], b = stops[j + 1], f = Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0])));
    lut[i * 4] = a[1] + (b[1] - a[1]) * f;
    lut[i * 4 + 1] = a[2] + (b[2] - a[2]) * f;
    lut[i * 4 + 2] = a[3] + (b[3] - a[3]) * f;
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

const WGSL = /* wgsl */ `
struct Levels { gain: f32, contrast: f32, pad0: f32, pad1: f32 };
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var img: texture_2d<f32>;
@group(0) @binding(2) var lut: texture_2d<f32>;
@group(0) @binding(3) var<uniform> lv: Levels;
struct VO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VO;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, 1.0 - (p[i].y + 1.0) * 0.5);
  return o;
}
@fragment fn fs(v: VO) -> @location(0) vec4f {
  let x = textureSample(img, samp, v.uv).r;
  let y = clamp((x - 0.5 + lv.gain) * lv.contrast + 0.5, 0.0, 1.0);
  return textureSample(lut, samp, vec2f(y * 0.996 + 0.002, 0.5));
}`;

/** Create the best renderer this browser offers. */
export async function createRenderer() {
  if (navigator.gpu) {
    try { return await WebGpuRenderer.create(); } catch (err) { console.warn("WebGPU renderer unavailable:", err); }
  }
  return new CanvasRenderer();
}

class WebGpuRenderer {
  static async create() {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no adapter");
    const device = await adapter.requestDevice();
    const r = new WebGpuRenderer();
    r.kind = "webgpu";
    r.device = device;
    r.format = navigator.gpu.getPreferredCanvasFormat();
    r.views = new Set();
    r.levels = { gain: 0, contrast: 1.2 };
    const module = device.createShaderModule({ code: WGSL });
    r.pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: r.format }] },
      primitive: { topology: "triangle-list" },
    });
    r.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    r.uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    r.lutTex = device.createTexture({ size: [256, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    r.setColormap("nat");
    r.setLevels(0, 1.2);
    device.lost.then((info) => { console.warn("GPU device lost", info.message); r.lost = true; });
    return r;
  }
  setColormap(name) {
    this.device.queue.writeTexture({ texture: this.lutTex }, makeLut(name), { bytesPerRow: 1024 }, [256, 1]);
    this.redrawAll();
  }
  setLevels(gain, contrast) {
    this.levels = { gain, contrast };
    this.device.queue.writeBuffer(this.uniform, 0, new Float32Array([gain, contrast, 0, 0]));
    this.redrawAll();
  }
  attach(canvas) {
    const ctx = canvas.getContext("webgpu");
    ctx.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
    const view = { canvas, ctx, tex: null, bind: null, w: 0, h: 0 };
    view.draw = (img, w, h) => this.upload(view, img, w, h);
    view.clear = () => { view.tex = null; this.paint(view); };
    view.detach = () => this.views.delete(view);
    this.views.add(view);
    return view;
  }
  upload(view, img, w, h) {
    if (!view.tex || view.w !== w || view.h !== h) {
      if (view.tex) view.tex.destroy();
      view.tex = this.device.createTexture({ size: [w, h], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      view.w = w; view.h = h;
      view.bind = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 1, resource: view.tex.createView() },
          { binding: 2, resource: this.lutTex.createView() },
          { binding: 3, resource: { buffer: this.uniform } },
        ],
      });
    }
    this.device.queue.writeTexture({ texture: view.tex }, img, { bytesPerRow: w }, [w, h]);
    this.paint(view);
  }
  paint(view) {
    if (this.lost || !view.canvas.isConnected && !view.keep) return;
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: view.ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0.03, g: 0.016, b: 0.06, a: 1 } }],
    });
    if (view.tex) { pass.setPipeline(this.pipeline); pass.setBindGroup(0, view.bind); pass.draw(3); }
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }
  redrawAll() { for (const v of this.views) if (v.tex) this.paint(v); }
}

class CanvasRenderer {
  constructor() { this.kind = "canvas"; this.views = new Set(); this.lut = makeLut("nat"); this.levels = { gain: 0, contrast: 1.2 }; }
  setColormap(name) { this.lut = makeLut(name); this.redrawAll(); }
  setLevels(gain, contrast) { this.levels = { gain, contrast }; this.redrawAll(); }
  attach(canvas) {
    const ctx = canvas.getContext("2d");
    const view = { canvas, ctx, img: null, w: 0, h: 0 };
    view.draw = (img, w, h) => { view.img = img; view.w = w; view.h = h; this.paint(view); };
    view.clear = () => { view.img = null; ctx.fillStyle = "#08040f"; ctx.fillRect(0, 0, canvas.width, canvas.height); };
    view.detach = () => this.views.delete(view);
    this.views.add(view);
    return view;
  }
  paint(view) {
    if (!view.img) return;
    const { w, h, img } = view;
    const out = view.ctx.createImageData(w, h);
    const d = out.data, lut = this.lut, { gain, contrast } = this.levels;
    const map = new Uint8Array(256);
    for (let i = 0; i < 256; i++) map[i] = Math.max(0, Math.min(255, Math.round(((i / 255 - 0.5 + gain) * contrast + 0.5) * 255)));
    for (let i = 0; i < w * h; i++) {
      const k = map[img[i]] * 4;
      d[i * 4] = lut[k]; d[i * 4 + 1] = lut[k + 1]; d[i * 4 + 2] = lut[k + 2]; d[i * 4 + 3] = 255;
    }
    if (view.canvas.width !== w || view.canvas.height !== h) { view.canvas.width = w; view.canvas.height = h; }
    view.ctx.putImageData(out, 0, 0);
  }
  redrawAll() { for (const v of this.views) this.paint(v); }
}
