// A real-input STFT for TensorFlow.js' WebGPU backend, written for this app from the textbook
// definition of the Stockham autosort FFT (radix 2, decimation in frequency; see e.g. Van Loan,
// "Computational Frameworks for the Fast Fourier Transform", 1992, §1.7). No third-party code.
//
// Each frame is transformed as a full complex N-point FFT. Stockham reads from one buffer and writes the
// next in natural order, so there is no bit-reversal pass and no half-length packing of the real signal.
// It replaces the "STFT as a big convolution" of birdnet-layer.js where that is faster: O(N log N) per frame
// instead of O(N · bins). The path is opt-in (System → Avanceret → GPU-FFT) and checked against the
// convolution before use (birdnet-layer.js, verifyFft).
//
// Layout: one row per frame, 2N floats: real parts in [0, N), imaginary parts in [N, 2N).
// Kernels:
//   NtWindow   : frame `f` of window `b` times the periodic Hann window → complex row (imaginary part 0)
//   NtStockham : one stage. With stride s and half-length m = N/(2s), output j = p·s + q (p < m, q < s):
//                  a = x[q + s·p], b = x[q + s·(p + m)], w = exp(-iπp/m)
//                  y[q + 2s·p] = a + b,   y[q + 2s·p + s] = (a − b)·w
//   NtRealBins : real part of bins lo … lo+bins−1 of the finished rows

let ready = null;

export function registerFftKernels(tf) {
  if (ready !== null) return ready;
  ready = false;
  try {
    if (!tf.findBackendFactory || !tf.findBackendFactory("webgpu")) return false;
    const program = (shaderKey, outputShape, threads, inputs, body) => ({
      variableNames: inputs, outputShape, shaderKey, workgroupSize: [64, 1, 1],
      dispatchLayout: { x: outputShape.map((_, i) => i) }, dispatch: [Math.ceil(threads / 64), 1, 1],
      getUserCode: () => `fn main(index: i32) {\n  if (index >= ${threads}) { return; }\n${body}\n}`,
    });
    const kernel = (kernelName, make) => tf.registerKernel({
      kernelName, backendName: "webgpu",
      kernelFunc: ({ backend, inputs, attrs }) => backend.runWebGPUProgram(make(attrs), Object.values(inputs), "float32"),
    });
    const f32 = (v) => (Number.isInteger(v) ? `${v}.0` : `${v}`);

    kernel("NtWindow", ({ rows, frames, N, step }) => program(`nt_win_${rows}_${frames}_${N}_${step}`, [rows, 2 * N], rows * N, ["sig"], `
  let row = index / ${N};
  let n = index % ${N};
  let src = (row % ${frames}) * ${step} + n;
  let hann = 0.5 - 0.5 * cos(${f32(2 * Math.PI / N)} * f32(n));
  setOutputAtIndex(row * ${2 * N} + n, getSig(row / ${frames}, src) * hann);
  setOutputAtIndex(row * ${2 * N} + ${N} + n, 0.0);`));

    kernel("NtStockham", ({ rows, N, s }) => {
      const m = N / (2 * s), half = N / 2;
      return program(`nt_stockham_${rows}_${N}_${s}`, [rows, 2 * N], rows * half, ["buf"], `
  let row = index / ${half};
  let j = index % ${half};
  let p = j / ${s};
  let q = j % ${s};
  let ia = q + ${s} * p;
  let ib = ia + ${s * m};
  let aRe = getBuf(row, ia);
  let aIm = getBuf(row, ia + ${N});
  let bRe = getBuf(row, ib);
  let bIm = getBuf(row, ib + ${N});
  let ang = ${f32(-Math.PI / m)} * f32(p);
  let wRe = cos(ang);
  let wIm = sin(ang);
  let dRe = aRe - bRe;
  let dIm = aIm - bIm;
  let o0 = row * ${2 * N} + q + ${2 * s} * p;
  let o1 = o0 + ${s};
  setOutputAtIndex(o0, aRe + bRe);
  setOutputAtIndex(o0 + ${N}, aIm + bIm);
  setOutputAtIndex(o1, dRe * wRe - dIm * wIm);
  setOutputAtIndex(o1 + ${N}, dRe * wIm + dIm * wRe);`);
    });

    kernel("NtRealBins", ({ rows, lo, bins }) => program(`nt_bins_${rows}_${lo}_${bins}`, [rows, bins], rows * bins, ["buf"], `
  setOutputAtIndex(index, getBuf(index / ${bins}, ${lo} + index % ${bins}));`));

    ready = true;
  } catch { ready = false; }
  return ready;
}

/** signal [B, L] → real part of the FFT of Hann-windowed frames, bins lo … lo+bins-1: [B, frames, bins]. */
export function realStft(tf, signal, N, step, lo, bins) {
  // a dispatch holds at most 65535 workgroups of 64 threads; the window pass has N threads per frame
  const [B, L] = signal.shape, frames = Math.floor((L - N) / step) + 1;
  const perSignal = frames * N, fit = Math.max(1, Math.floor((65535 * 64) / perSignal));
  if (B > fit) {
    const parts = [];
    for (let b = 0; b < B; b += fit) {
      const piece = signal.slice([b, 0], [Math.min(fit, B - b), L]);
      parts.push(realStft(tf, piece, N, step, lo, bins));
      piece.dispose();
    }
    const joined = tf.concat(parts, 0);
    parts.forEach((t) => t.dispose());
    return joined;
  }
  const rows = B * frames, engine = tf.engine();
  let buf = engine.runKernel("NtWindow", { sig: signal }, { rows, frames, N, step });
  for (let s = 1; s < N; s *= 2) {
    const next = engine.runKernel("NtStockham", { buf }, { rows, N, s });
    buf.dispose();
    buf = next;
  }
  const re = engine.runKernel("NtRealBins", { buf }, { rows, lo, bins });
  buf.dispose();
  const out = re.reshape([B, frames, bins]);
  re.dispose();
  return out;
}

/**
 * The same thing for the WebGL backend (and CPU), built on TensorFlow.js' own rfft, which WebGL does have.
 * Frames are gathered with an index matrix, windowed, and the real part of bins lo … lo+bins-1 is kept.
 */
const idxCache = new Map();
export function realStftGeneric(tf, signal, N, step, lo, bins) {
  const [B, L] = signal.shape, frames = Math.floor((L - N) / step) + 1;
  const key = `${frames}_${N}_${step}`;
  let idx = idxCache.get(key), win = idxCache.get("w" + N);
  if (!idx) {
    const a = new Int32Array(frames * N);
    for (let f = 0; f < frames; f++) for (let n = 0; n < N; n++) a[f * N + n] = f * step + n;
    idx = tf.keep(tf.tensor1d(a, "int32")); idxCache.set(key, idx);
  }
  if (!win) {
    const w = new Float32Array(N); for (let n = 0; n < N; n++) w[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
    win = tf.keep(tf.tensor1d(w)); idxCache.set("w" + N, win);
  }
  return tf.tidy(() => {
    const fr = tf.gather(signal, idx, 1).reshape([B, frames, N]).mul(win);   // [B, frames, N]
    const re = tf.real(tf.spectral.rfft(fr.reshape([B * frames, N])));       // [B·frames, N/2+1]
    return re.slice([0, lo], [-1, bins]).reshape([B, frames, bins]);
  });
}
