// Weighted signal-to-noise ratio in dB(ISO/ITU) and the xeno-canto sound quality A–E it suggests.
//
// Method: "Weighted SNR as a quantitative guide tool in rating perceived recording sound quality A-E"
// (https://xeno-canto.org/article/275), the method of Ulf Elman's Audacity plug-in wSNR:
//   signal = highest peak after ISO 226 (80 phon) weighting, minus 3 dB (peak → RMS)
//   noise  = quietest short RMS value after ITU-R 468 weighting
//   SNR    = signal − noise
// The curves are the filter data published with the article. They are applied as linear-phase FIR filters, so the
// result does not depend on the sample rate the way the plug-in's IIR approximations do.
// No imports: the module can be tested on its own.

/** [Hz, dB] – ISO 226 equal loudness at 80 phon, inverted (weights the signal). */
export const ISO226_80 = [
  [20, -37.494859], [45, -21.88456], [100, -10.98186], [200, -4.4446595], [447, 0.2263405], [794, 1.8610405],
  [1000, 1.4932405], [1260, -1.0370595], [1587, -2.2722595], [2000, 0.9186405], [2615, 4.0005405], [3420, 4.2665405],
  [4472, 1.8428405], [5848, -3.6633595], [7647, -9.3130595], [8912, -10.570859], [10000, -10.19146], [12237, -4.2817595],
  [14990, -2.5048595], [16696, -4.9606595], [18196, -13.906659], [19209, -25.125359], [20000, -36.71846],
];
/** [Hz, dB] – ITU-R 468 noise weighting (weights the noise). */
export const ITU468 = [
  [20, -33.418335], [31.5, -29.9], [63, -23.9], [100, -19.8], [200, -13.8], [400, -7.8], [800, -1.9], [1000, 0],
  [2000, 5.6], [3150, 9], [4000, 10.5], [5000, 11.7], [6300, 12.2], [7100, 12], [8000, 11.4], [9000, 10.1], [10000, 8.1],
  [12500, 0], [14000, -5.3], [16000, -11.7], [20000, -22.2], [22050, -26.603684],
];

/** Weight in dB at `hz`: straight lines over log frequency, continued with the last slope outside the table. */
export function weightDb(curve, hz) {
  const f = Math.max(hz, 1);
  let i = 1;
  while (i < curve.length - 1 && f > curve[i][0]) i++;
  const [f0, d0] = curve[i - 1], [f1, d1] = curve[i];
  return Math.max(-120, d0 + ((d1 - d0) * Math.log(f / f0)) / Math.log(f1 / f0));
}

/** The article's table: A ≥ 50, B 35–50, C 20–35, D 5–20, E ≤ 5 dB(ISO/ITU). Takes the rounded SNR. */
export const gradeOf = (snr) => (snr >= 50 ? "A" : snr >= 35 ? "B" : snr >= 20 ? "C" : snr > 5 ? "D" : "E");

const N = 16384, HALF = 4095, HOP = N - 2 * HALF;   // blocks of overlap-save with a filter of 2·HALF + 1 taps
const toDb = (v) => 20 * Math.log10(v);

/** FFT of size N with exact twiddles (in place). */
const makeFft = () => {
  const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2), rev = new Uint32Array(N), bits = Math.log2(N);
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / N); sin[i] = Math.sin((2 * Math.PI * i) / N); }
  for (let i = 0; i < N; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  return (re, im) => {
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const half = len >> 1, step = N / len;
      for (let i = 0; i < N; i += len) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = i + k, b = a + half, c = cos[w], s = sin[w];
          const tr = re[b] * c + im[b] * s, ti = im[b] * c - re[b] * s;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  };
};

/** Real, even frequency response of a zero-phase FIR (2·HALF + 1 taps) that follows the curve. */
function response(fft, curve, sr) {
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let k = 0; k <= N / 2; k++) { const g = Math.pow(10, weightDb(curve, (k * sr) / N) / 20); re[k] = g; if (k) re[N - k] = g; }
  re[0] = 0;
  fft(re, im);                                          // real and even: forward = inverse · N
  for (let i = 0; i < N; i++) {
    const d = Math.min(i, N - i);
    re[i] = d > HALF ? 0 : (re[i] / N) * (0.5 + 0.5 * Math.cos((Math.PI * d) / (HALF + 1)));
    im[i] = 0;
  }
  fft(re, im);
  return re;
}

/**
 * Both weightings of `x` in one pass: { iso, itu }. The two responses are real, so ISO + i·ITU goes through one
 * inverse transform and comes out as the real and imaginary part. Gives the page a breath between groups of blocks;
 * resolves to null when `cancelled()` says the result is no longer wanted.
 */
export async function weightBoth(x, sr, cancelled = () => false) {
  const fft = makeFft(), hIso = response(fft, ISO226_80, sr), hItu = response(fft, ITU468, sr);
  const iso = new Float32Array(x.length), itu = new Float32Array(x.length);
  const re = new Float64Array(N), im = new Float64Array(N);
  let block = 0;
  for (let p = 0; p < x.length; p += HOP) {
    for (let i = 0; i < N; i++) { re[i] = x[p - HALF + i] || 0; im[i] = 0; }
    fft(re, im);
    // multiply by (hIso + i·hItu); conjugated, so that the next forward transform is the inverse one
    for (let k = 0; k < N; k++) {
      const a = re[k], b = im[k];
      re[k] = a * hIso[k] - b * hItu[k];
      im[k] = -(a * hItu[k] + b * hIso[k]);
    }
    fft(re, im);
    const n = Math.min(HOP, x.length - p);
    for (let i = 0; i < n; i++) { iso[p + i] = re[HALF + i] / N; itu[p + i] = -im[HALF + i] / N; }
    if (++block % 16 === 0) { await new Promise((r) => setTimeout(r)); if (cancelled()) return null; }
  }
  return { iso, itu };
}

/** RMS of windows of `win` samples, one every `hop` samples, in [a, b). `ac` leaves the mean (DC) out. */
function frameRms(x, a, b, win, hop, ac = false) {
  const out = [];
  for (let p = a; p + win <= b; p += hop) {
    let sq = 0, sum = 0;
    for (let i = p; i < p + win; i++) { sq += x[i] * x[i]; sum += x[i]; }
    out.push(Math.sqrt(Math.max(0, sq / win - (ac ? (sum / win) ** 2 : 0))));
  }
  return out;
}
const minOf = (a) => a.reduce((m, v) => (v < m ? v : m), Infinity);

/**
 * SNR of the sound in x[sig0, sig1) (sample indexes) against the noise in the whole of `x`.
 * → { snr, grade, signalDb, noiseDb, dense, clipped, lowRate }, { silent: true } when there are pauses of digital
 * silence (the noise cannot be measured then), or null (too short, no sound, or cancelled).
 */
export async function weightedSnr(x, sr, sig0 = 0, sig1 = x.length, cancelled = () => false) {
  // the filters see an abrupt start and end at the edges of `x`: the noise is measured a little inside them
  const guard = Math.round(0.1 * sr), win = Math.round(0.05 * sr), hop = Math.round(0.025 * sr);
  const n0 = guard, n1 = x.length - guard;
  if (n1 - n0 < 4 * win || sig1 <= sig0) return null;
  if (minOf(frameRms(x, n0, n1, Math.round(0.005 * sr), Math.round(0.005 * sr), true)) < 10 ** (-90 / 20)) return { silent: true };
  const w = await weightBoth(x, sr, cancelled);
  if (!w) return null;
  let peak = 0, over = 0;
  for (let i = sig0; i < sig1; i++) {
    const v = Math.abs(w.iso[i]);
    if (v > peak) peak = v;
    if (Math.abs(x[i]) > 0.999) over++;
  }
  const frames = frameRms(w.itu, n0, n1, win, hop), quiet = minOf(frames);
  if (!(peak > 0) || !(quiet > 0)) return null;
  const signalDb = toDb(peak) - 3, noiseDb = toDb(quiet), snr = Math.round(signalDb - noiseDb);
  // few values near the quietest one: something sounds all the time and the noise itself is hardly ever heard alone
  const near = frames.filter((v) => toDb(v) < noiseDb + 3).length;
  return { snr, grade: gradeOf(snr), signalDb, noiseDb, dense: near < 30 || near / frames.length < 0.01, clipped: over > 4, lowRate: sr < 30000 };
}
