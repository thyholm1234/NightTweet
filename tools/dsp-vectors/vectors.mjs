// Runs a dsp.wasm on fixed test inputs and prints every output as JSON.
//   node tools/dsp-vectors/vectors.mjs <dsp.wasm> [--full]
// Without --full only a SHA-256 per case is printed: run it on two builds and compare (byte-for-byte check).
// With --full the outputs themselves are printed; crates/dsp/tests/vectors.json was made this way from the
// original wasm/ build, and `cargo test -p nattraek-dsp` checks the native build against it.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [file, flag] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(file), {});
const x = instance.exports;
const mem = () => x.memory.buffer;

function signal(n, seed) {
  let s = Math.imul(seed, 2654435761) >>> 0 || 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    const noise = s / 4294967295 - 0.5;
    out[i] = Math.sin(i * 0.05) * 0.3 + Math.sin(i * 0.0031 + 1) * 0.2 + noise * 0.1;
  }
  return out;
}
function put(arr) {
  const p = x.alloc_bytes(arr.byteLength);
  new Uint8Array(mem(), p, arr.byteLength).set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  return p;
}

const cases = {};
const sig = signal(48000, 11);

for (const [name, o] of Object.entries({
  spec_wide: { sr: 48000, fft: 1024, cols: 64, rows: 48, fmin: 0, fmax: 24000, lo: -120, hi: -15 },
  spec_narrow: { sr: 48000, fft: 512, cols: 40, rows: 100, fmin: 1500, fmax: 3000, lo: -100, hi: -20 },
})) {
  const sp = put(sig), op = x.alloc_bytes(o.cols * o.rows);
  x.spectrogram(sp, sig.length, o.sr, o.fft, o.cols, o.rows, o.fmin, o.fmax, o.lo, o.hi, op);
  cases[name] = { u8: Array.from(new Uint8Array(mem(), op, o.cols * o.rows)) };
  x.denoise(op, o.cols, o.rows, 0.6);
  cases[name + "_denoise"] = { u8: Array.from(new Uint8Array(mem(), op, o.cols * o.rows)) };
}

for (const [a, b] of [[44100, 48000], [48000, 24000], [44100, 24000], [22050, 48000]]) {
  const s = sig.subarray(0, 4000), nOut = Math.floor((s.length * b) / a) + 2;
  const ip = put(s), op = x.alloc_bytes(nOut * 4);
  const got = x.resample(ip, s.length, a, b, op, nOut);
  cases[`resample_${a}_${b}`] = { f32: Array.from(new Float32Array(mem(), op, got)) };
}

{
  const s = sig.subarray(0, 4000).slice(), p = put(s);
  x.band_filter(p, s.length, 24000, 300, 8000);
  cases.band_filter = { f32: Array.from(new Float32Array(mem(), p, s.length)) };
}

for (const [bits, isFloat, ch] of [[8, 0, 1], [16, 0, 2], [24, 0, 2], [32, 0, 1], [32, 1, 2], [64, 1, 1]]) {
  const bytes = new Uint8Array(600);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 255;
  if (isFloat) { // keep floats finite: write real values
    const v = bits === 32 ? new Float32Array(bytes.buffer) : new Float64Array(bytes.buffer);
    for (let i = 0; i < v.length; i++) v[i] = Math.sin(i) * 0.8;
  }
  const frames = Math.floor(bytes.length / ((bits / 8) * ch));
  const ip = put(bytes), op = x.alloc_bytes(frames * 4);
  const got = x.pcm_to_mono(ip, bytes.length, bits, isFloat, ch, op);
  cases[`pcm_${bits}_${isFloat}_${ch}`] = { input: Array.from(bytes), bits, isFloat, ch, f32: Array.from(new Float32Array(mem(), op, got)) };
}

{
  const p = put(sig);
  cases.peak = { f32: [x.peak(p, sig.length)] };
}
cases.version = { u32: [x.engine_version()] };

if (flag === "--full") {
  console.log(JSON.stringify(cases));
} else {
  const out = {};
  for (const [k, v] of Object.entries(cases)) {
    const data = v.u8 ? Uint8Array.from(v.u8) : v.f32 ? new Uint8Array(Float32Array.from(v.f32).buffer) : Uint8Array.from(v.u32);
    out[k] = createHash("sha256").update(data).digest("hex").slice(0, 16);
  }
  console.log(JSON.stringify(out, null, 1));
}
