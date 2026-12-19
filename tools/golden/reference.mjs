// TF.js reference scores for the golden test (tests/golden/expected/<model>.json).
//
//   node tools/golden/reference.mjs [model-id ...]
//
// Runs the web app's own TF.js models in Node (@tensorflow/tfjs-node) on the clips in tests/golden/clips,
// with the web app's own code for everything model-specific (birdnet-layer.js, chirpity-spec.js) and its
// dsp.wasm for decoding and resampling. Windows: the whole clip is converted to mono and resampled to the
// model's rate in one go, then cut into back-to-back windows (overlap 0); the last one is padded with zeros.
//
// Also writes every clip's resampled audio to tests/golden/.cache/audio/<rate>/<clip>.f32 for
// tools/convert/validate.py (not committed: it is regenerated from the clips).
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import util from "node:util";

// tfjs-node 4.22 still calls helpers that newer Node versions removed from node:util
for (const [k, f] of Object.entries({
  isNullOrUndefined: (v) => v == null, isArray: Array.isArray, isString: (v) => typeof v === "string",
  isNumber: (v) => typeof v === "number", isBoolean: (v) => typeof v === "boolean", isFunction: (v) => typeof v === "function",
  isObject: (v) => v !== null && typeof v === "object", isUndefined: (v) => v === undefined, isNull: (v) => v === null,
})) if (typeof util[k] !== "function") util[k] = f;
const tf = await import("@tensorflow/tfjs-node");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "tests", "golden");
const MODELS = join(ROOT, "src", "assets", "models");
const JS = join(ROOT, "src", "assets", "js");

const { registerMelSpecLayer } = await import(pathToFileURL(join(JS, "birdnet-layer.js")));
const { chirpityKernels, chirpitySpec } = await import(pathToFileURL(join(JS, "chirpity-spec.js")));

// ---------------------------------------------------------------- dsp.wasm
const { instance } = await WebAssembly.instantiate(readFileSync(join(ROOT, "src", "assets", "wasm", "dsp.wasm")), {});
const X = instance.exports;
const mem = () => X.memory.buffer;
function pcmToMono(bytes, bits, isFloat, ch) {
  const frames = Math.floor(bytes.length / ((bits / 8) * ch));
  const ip = X.alloc_bytes(bytes.length), op = X.alloc_bytes(frames * 4);
  new Uint8Array(mem(), ip, bytes.length).set(bytes);
  const got = X.pcm_to_mono(ip, bytes.length, bits, isFloat ? 1 : 0, ch, op);
  const out = new Float32Array(mem(), op, got).slice();
  X.free_bytes(ip, bytes.length); X.free_bytes(op, frames * 4);
  return out;
}
function resample(s, a, b) {
  if (a === b) return s;
  const nOut = Math.floor((s.length * b) / a) + 2;
  const ip = X.alloc_bytes(s.length * 4), op = X.alloc_bytes(nOut * 4);
  new Float32Array(mem(), ip, s.length).set(s);
  const got = X.resample(ip, s.length, a, b, op, nOut);
  const out = new Float32Array(mem(), op, got).slice();
  X.free_bytes(ip, s.length * 4); X.free_bytes(op, nOut * 4);
  return out;
}

// ---------------------------------------------------------------- WAV
function readWav(path) {
  const b = readFileSync(path), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") throw new Error(`${path}: not WAV`);
  let fmt = null, data = null;
  for (let o = 12; o + 8 <= b.length;) {
    const id = b.toString("ascii", o, o + 4), size = dv.getUint32(o + 4, true);
    if (id === "fmt ") fmt = { tag: dv.getUint16(o + 8, true), ch: dv.getUint16(o + 10, true), sr: dv.getUint32(o + 12, true), bits: dv.getUint16(o + 22, true) };
    if (id === "data") data = b.subarray(o + 8, o + 8 + size);
    o += 8 + size + (size & 1);
  }
  return { ...fmt, isFloat: fmt.tag === 3, mono: pcmToMono(new Uint8Array(data), fmt.bits, fmt.tag === 3, fmt.ch) };
}

// ---------------------------------------------------------------- models
const MODEL_SPECS = {
  "birdnet-v2.4": { dir: "birdnet-v2.4", sr: 48000, window: 144000, kind: "birdnet" },
  "chirpity-nocmig-2024-12": { dir: "nocmig-2024-12", sr: 24000, window: 72000, kind: "chirpity" },
  "chirpity-nocmig-2023-05": { dir: "nocmig-2023-05", sr: 24000, window: 72000, kind: "chirpity" },
  "frognet-v1.0.2": { dir: "frognet-v1.0.2", sr: 48000, window: 144000, kind: "birdnet" },
  "nighthawk-v0.3.1": { dir: "nighthawk-v0.3.1", sr: 22050, window: 22050, kind: "graph" },
};

async function open(spec) {
  const url = "file://" + join(MODELS, spec.dir, "model.json");   // tfjs-node does not decode %20
  if (spec.kind === "birdnet") {
    registerMelSpecLayer(tf);
    const m = await tf.loadLayersModel(url);
    const emb = tf.model({ inputs: m.inputs, outputs: [m.outputs[0], m.getLayer("GLOBAL_AVG_POOL").output] });
    return (x) => { const [y, e] = emb.predict(x); return { y, e }; };
  }
  const m = await tf.loadGraphModel(url);
  if (spec.kind === "graph") return (x) => ({ y: m.predict(x), e: null });   // raw audio in, scores out
  const [, H, W] = m.inputs[0].shape;
  const kern = chirpityKernels(tf, 512);
  return (x) => ({ y: m.predict(chirpitySpec(tf, x, kern, H, W)), e: null });
}

function windows(audio, N) {
  const n = Math.max(1, Math.ceil(audio.length / N - 1e-9));
  const out = new Float32Array(n * N);
  out.set(audio.subarray(0, Math.min(audio.length, n * N)));
  return { n, data: out };
}

const sha = (f32) => createHash("sha256").update(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)).digest("hex");
const r6 = (v) => Math.round(v * 1e6) / 1e6;

const clips = readdirSync(join(GOLDEN, "clips")).filter((f) => f.endsWith(".wav")).sort();
const wanted = process.argv.slice(2);
const ids = wanted.length ? wanted : Object.keys(MODEL_SPECS);
// three fixed windows get their full score vector stored: a bird, a noise clip and an edge case
const FULL = [["bird01_iliacus.wav", 0], ["noise03_traffic.wav", 1], ["edge04_clipped.wav", 0]];

mkdirSync(join(GOLDEN, "expected"), { recursive: true });
for (const id of ids) {
  const spec = MODEL_SPECS[id];
  if (!spec) throw new Error(`unknown model ${id}`);
  const run = await open(spec);
  const out = {
    model: id, reference: `@tensorflow/tfjs-node ${tf.version.tfjs}`, sample_rate: spec.sr, window_samples: spec.window,
    windowing: "whole clip → mono (dsp pcm_to_mono) → dsp resample → back-to-back windows, last zero-padded",
    output: "probabilities", clips: {}, full: [],
  };
  const cacheDir = join(GOLDEN, ".cache", "audio", String(spec.sr));
  mkdirSync(cacheDir, { recursive: true });
  for (const clip of clips) {
    const w = readWav(join(GOLDEN, "clips", clip));
    const audio = resample(w.mono, w.sr, spec.sr);
    writeFileSync(join(cacheDir, clip.replace(/\.wav$/, ".f32")), Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength));
    const { n, data } = windows(audio, spec.window);
    const x = tf.tensor2d(data, [n, spec.window]);
    const { y, e } = run(x);
    const scores = await y.data(), classes = y.shape[1];
    const emb = e ? await e.data() : null;
    x.dispose(); y.dispose(); if (e) e.dispose();
    const top = [];
    for (let i = 0; i < n; i++) {
      const row = Array.from(scores.subarray(i * classes, (i + 1) * classes), (p, c) => [c, p]);
      row.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      top.push(row.slice(0, 10).map(([c, p]) => [c, r6(p)]));
    }
    out.clips[clip] = { audio_samples: audio.length, audio_sha256: sha(audio), windows: n, classes, top10: top };
    for (const [fc, fw] of FULL) {
      if (fc === clip && fw < n) {
        out.full.push({
          clip, window: fw, scores: Array.from(scores.subarray(fw * classes, (fw + 1) * classes), r6),
          embedding: emb ? Array.from(emb.subarray(fw * 1024, (fw + 1) * 1024), r6) : null,
        });
      }
    }
    console.log(`${id} ${clip}: ${n} windows, top ${top[0][0][0]} ${top[0][0][1].toFixed(3)}`);
  }
  writeFileSync(join(GOLDEN, "expected", `${id}.json`), JSON.stringify(out) + "\n");
}
