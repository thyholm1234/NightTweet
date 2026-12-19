// Sound "fingerprints" (BirdNET's 1024 numbers before the classifier layer): similarity search inside a
// recording, and a small classifier trained on the person's own labelled markings. Works on cosine
// similarity / softmax regression, written from scratch for this app.
import { loadTf, openRunner } from "./models.js";
import { loadEngine } from "./engine.js";

export const BACKGROUND = "Baggrund";

export function unit(v) {
  let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const k = s > 0 ? 1 / Math.sqrt(s) : 0;
  const o = new Float32Array(v.length); for (let i = 0; i < v.length; i++) o[i] = v[i] * k;
  return o;
}
/** Normalise every row of an embeddings block once (cached on the object). */
export function unitRows(E) {
  if (E.__u) return E.__u;
  const { dim, count, data } = E, out = new Float32Array(data.length);
  for (let r = 0; r < count; r++) out.set(unit(data.subarray(r * dim, (r + 1) * dim)), r * dim);
  return (E.__u = out);
}

/** Fingerprint of the 3 s window centred on `t` seconds. */
export async function embedWindow(rec, src, t) {
  const sr = rec.sampleRate || 48000, N = rec.chunkSamples, sec = N / sr;
  const t0 = Math.max(0, Math.min(src.duration - sec, t - sec / 2));
  const engine = await loadEngine();
  const audio = engine.resample(await src.read(t0, Math.min(src.duration, t0 + sec)), src.sampleRate, sr);
  const buf = new Float32Array(N); buf.set(audio.subarray(0, N));
  const runner = await openRunner(rec);
  try {
    const r = await runner.run(buf, 1, N);
    if (!r.emb) throw new Error("Modellen giver ikke lydfingeraftryk – brug BirdNET (TF.js)");
    return unit(r.emb.slice(0, r.dim));
  } finally { runner.dispose(); }
}

/** Windows most similar to `q`, best first; windows closer than `gap` seconds to a better hit are dropped. */
export function searchSimilar(E, q, { minSim = 0.7, topN = 60, gap = 3 } = {}) {
  const U = unitRows(E), { dim, count } = E, hits = [];
  for (let r = 0; r < count; r++) {
    let s = 0; const o = r * dim;
    for (let i = 0; i < dim; i++) s += U[o + i] * q[i];
    if (s >= minSim) hits.push({ i: r, t: E.from + r * E.step, sim: s });
  }
  hits.sort((a, b) => b.sim - a.sim);
  const out = [];
  for (const h of hits) { if (out.length >= topN) break; if (out.every((x) => Math.abs(x.t - h.t) >= gap)) out.push(h); }
  return out;
}

/**
 * Train softmax regression on labelled fingerprints. examples: [{label, v}] (v unit length).
 * Returns { labels, dim, W (dim×K), b, acc (hold-out accuracy or null), n }.
 */
export async function trainClassifier(examples, name, onStatus = () => {}) {
  const { tf } = await loadTf();
  const labels = [...new Set(examples.map((e) => e.label))].sort((a, b) => (a === BACKGROUND ? 1 : b === BACKGROUND ? -1 : a.localeCompare(b, "da")));
  if (labels.length < 2) throw new Error("Brug mindst to klasser (fx en art og baggrund)");
  const dim = examples[0].v.length, K = labels.length;
  const idx = (e) => labels.indexOf(e.label);
  const fit = async (set) => {
    const X = tf.tensor2d(Float32Array.from(set.flatMap((e) => Array.from(e.v))), [set.length, dim]);
    const Y = tf.oneHot(tf.tensor1d(set.map(idx), "int32"), K);
    const cnt = labels.map((_, k) => set.filter((e) => idx(e) === k).length || 1);
    const w = tf.tensor1d(set.map((e) => set.length / (K * cnt[idx(e)])));      // balance the classes
    const W = tf.variable(tf.randomNormal([dim, K], 0, 0.01)), b = tf.variable(tf.zeros([K]));
    const opt = tf.train.adam(0.05);
    for (let ep = 0; ep < 250; ep++) {
      opt.minimize(() => {
        const logits = X.matMul(W).add(b).mul(12);                            // unit vectors: scale logits up
        const ce = tf.losses.softmaxCrossEntropy(Y, logits, w);
        return ce.add(W.square().mean().mul(1e-3));
      });
      if (ep % 50 === 0) { onStatus(`Træner … ${Math.round((ep / 250) * 100)} %`); await tf.nextFrame(); }
    }
    const out = { W: await W.data(), b: await b.data(), X, Y, w };
    return out;
  };
  const predict = (m, X) => tf.tidy(() => X.matMul(tf.tensor2d(m.W, [dim, K])).add(tf.tensor1d(m.b)).mul(12).argMax(1)).dataSync();
  // hold-out check (needs enough examples), then retrain on everything
  let acc = null;
  if (examples.length >= 20) {
    const shuf = examples.slice().sort(() => Math.random() - 0.5), cut = Math.floor(shuf.length * 0.8);
    const tr = shuf.slice(0, cut), te = shuf.slice(cut);
    if (new Set(tr.map((e) => e.label)).size === K && te.length) {
      const m = await fit(tr);
      const pred = predict(m, tf.tensor2d(Float32Array.from(te.flatMap((e) => Array.from(e.v))), [te.length, dim]));
      acc = te.filter((e, i) => idx(e) === pred[i]).length / te.length;
      m.X.dispose(); m.Y.dispose(); m.w.dispose();
    }
  }
  const m = await fit(examples);
  m.X.dispose(); m.Y.dispose(); m.w.dispose();
  return { id: "c" + Date.now().toString(36), name, created: Date.now(), labels, dim, W: Array.from(m.W), b: Array.from(m.b), acc, n: examples.length };
}

/** Apply a trained classifier to stored fingerprints: one detection per window for the best non-background class. */
export function classifyWindows(c, E, { floor = 0.05 } = {}) {
  const U = unitRows(E), { dim, count } = E, K = c.labels.length, dets = [];
  const bg = c.labels.indexOf(BACKGROUND);
  for (let r = 0; r < count; r++) {
    const z = new Float64Array(K); let mx = -Infinity;
    for (let k = 0; k < K; k++) { let s = c.b[k]; for (let i = 0; i < dim; i++) s += U[r * dim + i] * c.W[i * K + k]; z[k] = s * 12; if (z[k] > mx) mx = z[k]; }
    let sum = 0; for (let k = 0; k < K; k++) { z[k] = Math.exp(z[k] - mx); sum += z[k]; }
    let best = -1, bp = 0;
    for (let k = 0; k < K; k++) { if (k === bg) continue; const p = z[k] / sum; if (p > bp) { bp = p; best = k; } }
    if (best >= 0 && bp >= floor) dets.push({ t: +(E.from + r * E.step).toFixed(3), dur: E.chunkSec, cls: best, label: c.labels[best], sci: "", nb: false, k: "bird", m: "Egen: " + c.name, conf: +bp.toFixed(4) });
  }
  return dets;
}
