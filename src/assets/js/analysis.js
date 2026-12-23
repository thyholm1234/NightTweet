// Selections: cut-out audio, export (WAV / PNG / CSV) and the analysis window, where a marked
// sound can be measured (time, frequency, level), played slowly, and identified with the model.
import { $, $$, esc, toast, fmtClock } from "./common.js";
import { makeLut, COLORMAPS } from "./render.js";
import { analyse, ensureModel } from "./models.js";
import { mountPiberGuide, isPipit } from "./piber-guide.js";
import { weightedSnr } from "./wsnr.js";
import { isNative, openUrl } from "./transport/tauri.js";

const DB_FLOOR = -120, DB_CEIL = -15;
const nf = (x, d = 1) => (Number.isFinite(x) ? x.toLocaleString("da-DK", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–");
const fmtHz = (f) => (f >= 1000 ? `${nf(f / 1000, 2)} kHz` : `${Math.round(f)} Hz`);
const dbfs = (v) => (v > 1e-7 ? 20 * Math.log10(v) : -Infinity);
const fmtDb = (v) => (Number.isFinite(v) ? `${nf(v, 1)} dB` : "–");

// ---------------------------------------------------------------- files
export function encodeWav(samples, sampleRate) {
  const n = samples.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  return new Blob([buf], { type: "audio/wav" });
}
export function saveBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const safe = (s) => String(s).replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[^\w\-æøåÆØÅ]+/g, "_").slice(0, 60);
export function selName(ctx, ext) {
  const t = ctx.wallAt(ctx.sel.t0);
  const p = (n) => String(n).padStart(2, "0");
  const full = ctx.sel.f0 <= 20 && ctx.sel.f1 >= (ctx.src.sampleRate / 2) * 0.97;
  return `${safe(ctx.src.name)}_${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}_${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}${full ? "" : `_${Math.round(ctx.sel.f0)}-${Math.round(ctx.sel.f1)}Hz`}.${ext}`;
}

/** Audio of [t0 - pad, t1 + pad], optionally band-filtered to the selection's frequency range. */
export async function clipAudio(ctx, { pad = 0, filter = false } = {}) {
  const { src, engine, sel } = ctx;
  const a = Math.max(0, sel.t0 - pad), b = Math.min(src.duration, sel.t1 + pad);
  let samples = await src.read(a, b);
  const sr = src.sampleRate, nyq = sr / 2;
  if (filter) samples = engine.bandFilter(samples.slice(), sr, sel.f0 > 20 ? sel.f0 : 0, sel.f1 < nyq * 0.97 ? sel.f1 : 0);
  return { samples, sr, a, b };
}
export async function exportWav(ctx, filter) {
  const { samples, sr } = await clipAudio(ctx, { filter });
  saveBlob(selName(ctx, "wav"), encodeWav(samples, sr));
  toast(`Gemt ${nf(samples.length / sr, 2)} s som WAV${filter ? " (filtreret til frekvensbåndet)" : ""}`);
}

// ---------------------------------------------------------------- maths
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
/** Average spectrum (dB re full scale, a sine of amplitude A reads 20·log10 A). Returns { db, hz } with db[k] at k·hz. */
export function averageSpectrum(x, sr, N = 2048) {
  while (N > 64 && N > x.length) N >>= 1;
  const w = new Float64Array(N); let sw = 0;
  for (let i = 0; i < N; i++) { w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); sw += w[i]; }
  const acc = new Float64Array(N / 2 + 1), re = new Float64Array(N), im = new Float64Array(N);
  let frames = 0;
  for (let s = 0; s + N <= Math.max(x.length, N); s += N / 2) {
    for (let i = 0; i < N; i++) { re[i] = (x[s + i] || 0) * w[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
    frames++;
  }
  const db = new Float64Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) db[k] = dbfs((2 * Math.sqrt(acc[k] / frames)) / sw);
  return { db, hz: sr / N };
}

/** Measurements of a clip inside a frequency band. */
export function measureSignal(x, sr, f0, f1) {
  let peak = 0, sq = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; sq += x[i] * x[i]; }
  const spec = averageSpectrum(x, sr);
  // below 100 Hz is rumble and DC (wind, handling, the recorder): never a call, and it dominated a full-band marking
  const k0 = Math.max(1, Math.ceil(100 / spec.hz), Math.floor(f0 / spec.hz)), k1 = Math.min(spec.db.length - 2, Math.ceil(f1 / spec.hz));
  let kp = k0;
  for (let k = k0; k <= k1; k++) if (spec.db[k] > spec.db[kp]) kp = k;
  let peakHz = kp * spec.hz;
  if (kp > 0 && kp < spec.db.length - 1) {                       // parabolic interpolation between bins
    const a = spec.db[kp - 1], b = spec.db[kp], c = spec.db[kp + 1], d = a - 2 * b + c;
    if (Number.isFinite(d) && d < 0) peakHz = (kp + (0.5 * (a - c)) / d) * spec.hz;
  }
  const lvl = spec.db[kp];
  const edge = (thr) => {
    let lo = kp, hi = kp;
    while (lo > k0 && spec.db[lo - 1] >= lvl - thr) lo--;
    while (hi < k1 && spec.db[hi + 1] >= lvl - thr) hi++;
    return [lo * spec.hz, hi * spec.hz];
  };
  let sw = 0, sf = 0;
  for (let k = k0; k <= k1; k++) { const p = Math.pow(10, spec.db[k] / 10); sw += p; sf += p * k * spec.hz; }
  return {
    peakAmp: dbfs(peak), rms: dbfs(Math.sqrt(sq / Math.max(1, x.length))), peakHz, peakLevel: lvl,
    bw10: edge(10), bw20: edge(20), centroid: sw > 0 ? sf / sw : NaN, spec,
  };
}

// ---------------------------------------------------------------- spectrogram image with axes (also used for PNG export)
function niceTicks(lo, hi, maxN) {
  const span = hi - lo, raw = span / Math.max(1, maxN);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || mag * 10;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}
const fmtTick = (hz) => (hz >= 1000 ? `${nf(hz / 1000, hz % 1000 ? 1 : 0)}k` : String(Math.round(hz)));

function paintImage(canvas, img, w, h, lut, gain, contrast) {
  const ctx = canvas.getContext("2d");
  canvas.width = w; canvas.height = h;
  const out = ctx.createImageData(w, h), d = out.data;
  const map = new Uint8Array(256);
  for (let i = 0; i < 256; i++) map[i] = Math.max(0, Math.min(255, Math.round(((i / 255 - 0.5 + gain) * contrast + 0.5) * 255)));
  for (let i = 0; i < w * h; i++) { const k = map[img[i]] * 4; d[i * 4] = lut[k]; d[i * 4 + 1] = lut[k + 1]; d[i * 4 + 2] = lut[k + 2]; d[i * 4 + 3] = 255; }
  ctx.putImageData(out, 0, 0);
}

// ---------------------------------------------------------------- the window
const CTX_PAD = [0, 0.25, 0.5, 1, 2];
const NOISE_PAD = 5;   // seconds on each side of the marking where the background noise of the SNR is looked for

export async function openAnalysis(ctx) {
  const { src, engine, view } = ctx;
  const sel = ctx.sel;
  const nyq = src.sampleRate / 2;
  const st = {
    pad: Math.min(1, Math.max(0.25, (sel.t1 - sel.t0) * 0.5)), fft: view.fft, cmap: view.cmap, gain: view.gain, contrast: view.contrast,
    // show the selection's band with some room around it
    fLo: Math.max(0, Math.floor(sel.f0 - (sel.f1 - sel.f0) * 0.25)), fHi: Math.min(nyq, Math.ceil(sel.f1 + (sel.f1 - sel.f0) * 0.25)),
    filter: false, rate: 1, loop: false, meas: null, img: null, w: 0, h: 0, a: 0, b: 0, samples: null, token: 0,
  };
  if (st.fHi - st.fLo < 500) { st.fLo = Math.max(0, st.fLo - 250); st.fHi = Math.min(nyq, st.fHi + 250); }

  const dlg = document.createElement("dialog");
  dlg.className = "an";
  dlg.setAttribute("aria-labelledby", "an-title");
  dlg.innerHTML = `
    <div class="an-head">
      <div><h2 id="an-title">Analysevindue</h2><p class="small muted" data-an-sub></p></div>
      <button class="btn btn-sm" type="button" data-an-close>Luk <kbd>Esc</kbd></button>
    </div>
    <div class="an-controls" role="group" aria-label="Visning">
      <label>Omkring markeringen <select class="select" data-an="pad">${CTX_PAD.map((p) => `<option value="${p}">${p ? "± " + nf(p, p % 1 ? 2 : 0) + " s" : "kun markeringen"}</option>`).join("")}</select></label>
      <label>Frekvens fra <input class="input mono" type="number" min="0" step="100" data-an="fLo"> Hz</label>
      <label>til <input class="input mono" type="number" min="100" step="100" data-an="fHi"> Hz</label>
      <label>FFT <select class="select" data-an="fft">${[256, 512, 1024, 2048, 4096].map((n) => `<option>${n}</option>`).join("")}</select></label>
      <label>Farver <select class="select" data-an="cmap">${Object.entries(COLORMAPS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></label>
      <label>Lys <input type="range" min="-0.4" max="0.4" step="0.01" data-an="gain"></label>
      <label>Kontrast <input type="range" min="0.6" max="3" step="0.05" data-an="contrast"></label>
    </div>
    <div class="an-main">
      <div class="an-plots">
        <div class="an-spec">
          <div class="an-fax" data-an-fax aria-hidden="true"></div>
          <div class="an-plot" data-an-plot tabindex="0" role="application" aria-label="Spektrogram af markeringen. Træk for at måle. Piletaster flytter krydset, Enter sætter hjørner i målerammen, Esc fjerner den."
               aria-describedby="an-hover">
            <canvas data-an-canvas></canvas><div class="an-ov" data-an-ov></div>
          </div>
          <canvas class="an-spectrum" data-an-spectrum aria-label="Gennemsnitligt frekvensspektrum" role="img"></canvas>
        </div>
        <div class="an-tax" data-an-tax aria-hidden="true"></div>
        <canvas class="an-wave" data-an-wave role="img" aria-label="Bølgeform"></canvas>
        <p class="an-hover mono" id="an-hover" data-an-hover aria-live="off">Hold musen over spektrogrammet for tid, frekvens og niveau.</p>
      </div>
      <div class="an-side">
        <div class="an-tabs" role="tablist" aria-label="Sidepanel">
          <button class="an-tab" type="button" role="tab" id="an-tab-m" aria-selected="true" aria-controls="an-panel-m" data-an-tab="m">Målinger</button>
          <button class="an-tab" type="button" role="tab" id="an-tab-pg" aria-selected="false" aria-controls="an-panel-pg" data-an-tab="pg">Piberguide${ctx.hint && isPipit(ctx.hint) ? ` <span class="an-tab-dot" title="Modellen fandt ${esc(ctx.hint.label)} her">●</span>` : ""}</button>
        </div>
        <div class="an-panel" id="an-panel-pg" role="tabpanel" aria-labelledby="an-tab-pg" data-an-panel="pg" hidden></div>
        <div class="an-panel" id="an-panel-m" role="tabpanel" aria-labelledby="an-tab-m" data-an-panel="m">
        <section aria-labelledby="an-m1"><h3 id="an-m1">Måling af markeringen</h3><dl class="an-dl" data-an-sel></dl></section>
        <section aria-labelledby="an-m6"><h3 id="an-m6">Lydkvalitet <span class="small muted">(vægtet SNR, xeno-canto A–E)</span></h3>
          <div data-an-snr aria-live="polite"><p class="muted small">Måler …</p></div>
        </section>
        <section aria-labelledby="an-m2"><h3 id="an-m2">Måleramme <span class="small muted">(træk i spektrogrammet)</span></h3>
          <dl class="an-dl" data-an-meas><dd class="muted">Træk en ramme omkring et kald for at måle varighed, frekvenser og niveau.</dd></dl>
          <div class="btn-line"><button class="btn btn-sm" type="button" data-an-measall>Mål hele markeringen</button> <button class="btn btn-sm" type="button" data-an-measclear>Fjern ramme</button></div>
        </section>
        <section aria-labelledby="an-m3"><h3 id="an-m3">Lyd</h3>
          <div class="btn-line">
            <button class="btn btn-sm btn-primary" type="button" data-an-play>Afspil markering</button>
            <label>Tempo <select class="select" data-an="rate"><option value="1">1×</option><option value="0.5">½×</option><option value="0.25">¼×</option></select></label>
          </div>
          <label class="check"><input type="checkbox" data-an="loop"> Gentag</label>
          <label class="check"><input type="checkbox" data-an="filter"> Kun de viste frekvenser (båndfilter)</label>
        </section>
        <section aria-labelledby="an-m4"><h3 id="an-m4">Hvilken art?</h3>
          <div class="btn-line"><button class="btn btn-sm btn-teal" type="button" data-an-id>Kør modellen på markeringen</button></div>
          <div class="an-ids" data-an-ids aria-live="polite"></div>
        </section>
        <section aria-labelledby="an-m5"><h3 id="an-m5">Eksportér</h3>
          <div class="btn-line">
            <button class="btn btn-sm" type="button" data-an-wav>Lyd (.wav)</button>
            <button class="btn btn-sm" type="button" data-an-png>Billede (.png)</button>
            <button class="btn btn-sm" type="button" data-an-csv>Målinger (.csv)</button>
          </div>
        </section>
        </div>
      </div>
    </div>`;
  document.body.appendChild(dlg);
  const q = (s) => $(s, dlg);
  const el = { plot: q("[data-an-plot]"), canvas: q("[data-an-canvas]"), ov: q("[data-an-ov]"), fax: q("[data-an-fax]"), tax: q("[data-an-tax]"), wave: q("[data-an-wave]"), spectrum: q("[data-an-spectrum]"), hover: q("[data-an-hover]"), sub: q("[data-an-sub]"), selDl: q("[data-an-sel]"), snr: q("[data-an-snr]"), measDl: q("[data-an-meas]"), ids: q("[data-an-ids]"), play: q("[data-an-play]") };
  const inputs = Object.fromEntries($$("[data-an]", dlg).map((c) => [c.dataset.an, c]));
  const setInputs = () => { inputs.pad.value = String(CTX_PAD.reduce((b, p) => (Math.abs(p - st.pad) < Math.abs(b - st.pad) ? p : b), 0)); inputs.fLo.value = st.fLo; inputs.fHi.value = st.fHi; inputs.fft.value = st.fft; inputs.cmap.value = st.cmap; inputs.gain.value = st.gain; inputs.contrast.value = st.contrast; inputs.rate.value = String(st.rate); inputs.loop.checked = st.loop; inputs.filter.checked = st.filter; };
  setInputs();
  el.sub.textContent = `${ctx.src.name} · ${fmtClock(ctx.wallAt(sel.t0))}–${fmtClock(ctx.wallAt(sel.t1))}`;

  let actx = null, node = null, raf = 0, playStart = 0, playRate = 1, lastMeasure = null;
  const stop = () => {
    cancelAnimationFrame(raf);
    if (node) { node.onended = null; try { node.stop(); } catch { /* stopped */ } node = null; }
    el.play.textContent = "Afspil markering";
    el.ov.querySelector(".an-playhead")?.remove();
  };
  const close = () => { stop(); st.token++; dlg.close(); };
  q("[data-an-close]").addEventListener("click", close);
  dlg.addEventListener("close", () => { stop(); dlg.remove(); ctx.onClose && ctx.onClose(); });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });

  // coordinates: t is seconds from the start of the shown clip window (a), f in Hz
  const spanT = () => st.b - st.a, spanF = () => st.fHi - st.fLo;
  const tAt = (x) => st.a + x * spanT();
  const fAt = (y) => st.fHi - y * spanF();
  const xOf = (t) => (t - st.a) / spanT();
  const yOf = (f) => (st.fHi - f) / spanF();
  // the marking covers every frequency; filter, measurements and model use the band shown in the window
  const bandCtx = () => ({ ...ctx, sel: { ...sel, f0: st.fLo, f1: st.fHi } });

  async function loadClip() {
    const my = ++st.token;
    st.a = Math.max(0, sel.t0 - st.pad); st.b = Math.min(src.duration, sel.t1 + st.pad);
    const raw = await src.read(st.a, st.b);
    if (my !== st.token) return false;
    st.samples = raw;
    return true;
  }
  function renderSpectrogram() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const box = el.plot.getBoundingClientRect();
    const w = Math.max(200, Math.min(4096, Math.round(box.width * dpr))), h = Math.max(120, Math.min(1400, Math.round(box.height * dpr)));
    const samples = st.samples;
    if (!samples || samples.length < 16) return;
    st.img = engine.spectrogram(samples, { sampleRate: src.sampleRate, fft: st.fft, cols: w, rows: h, fmin: st.fLo, fmax: st.fHi, denoise: 0, dbFloor: DB_FLOOR, dbCeil: DB_CEIL });
    st.w = w; st.h = h;
    paintImage(el.canvas, st.img, w, h, makeLut(st.cmap), st.gain, st.contrast);
  }
  function drawAxes() {
    const fT = niceTicks(st.fLo, st.fHi, 6);
    el.fax.innerHTML = fT.map((f) => `<span style="top:${yOf(f) * 100}%">${fmtTick(f)}</span>`).join("");
    const tT = niceTicks(0, spanT(), Math.max(3, Math.floor(el.plot.clientWidth / 90)));
    el.tax.innerHTML = tT.map((t) => `<span style="left:${(t / spanT()) * 100}%">${nf(t + st.a - sel.t0, spanT() < 4 ? 2 : 1)} s</span>`).join("");
  }
  function drawWave() {
    const c = el.wave, dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(el.plot.clientWidth * dpr), h = Math.round(64 * dpr);
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    g.fillStyle = "#0b1020"; g.fillRect(0, 0, w, h);
    const s = st.samples; if (!s || !s.length) return;
    let pk = 0; for (let i = 0; i < s.length; i++) pk = Math.max(pk, Math.abs(s[i]));
    const sc = (h / 2 - 3) / Math.max(pk, 1e-6);
    g.strokeStyle = "#38d1c1"; g.lineWidth = 1; g.beginPath();
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor((x / w) * s.length), i1 = Math.max(i0 + 1, Math.floor(((x + 1) / w) * s.length));
      let mn = 1, mx = -1; for (let i = i0; i < i1 && i < s.length; i++) { if (s[i] < mn) mn = s[i]; if (s[i] > mx) mx = s[i]; }
      g.moveTo(x + 0.5, h / 2 - mx * sc); g.lineTo(x + 0.5, h / 2 - mn * sc);
    }
    g.stroke();
    g.strokeStyle = "rgba(244,185,64,.9)"; g.lineWidth = Math.max(1, dpr);
    for (const t of [sel.t0, sel.t1]) { const x = xOf(t) * w; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
    c.setAttribute("aria-label", `Bølgeform, højeste udslag ${fmtDb(dbfs(pk))} i forhold til fuld skala`);
  }
  function drawSpectrum(spec) {
    const c = el.spectrum, dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(120 * dpr), h = Math.round(el.plot.clientHeight * dpr);
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    g.fillStyle = "#0b1020"; g.fillRect(0, 0, w, h);
    const lo = DB_FLOOR + 20, hi = Math.max(...spec.db.slice(1)) + 3;
    const xv = (db) => Math.max(0, Math.min(1, (db - lo) / Math.max(10, hi - lo))) * (w - 4);
    g.fillStyle = "rgba(56,209,193,.25)"; g.strokeStyle = "#38d1c1"; g.lineWidth = Math.max(1, dpr);
    g.beginPath(); g.moveTo(0, h);
    let first = true;
    for (let y = 0; y < h; y++) {
      const f = fAt(y / h), k = Math.round(f / spec.hz);
      if (k < 0 || k >= spec.db.length) continue;
      const x = xv(spec.db[k]);
      if (first) { g.moveTo(x, y); first = false; } else g.lineTo(x, y);
    }
    g.stroke();
    if (lastMeasure) { const y = yOf(lastMeasure.peakHz) * h; g.strokeStyle = "rgba(244,185,64,.9)"; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    c.setAttribute("aria-label", `Gennemsnitligt spektrum, tydeligste frekvens ${fmtHz(lastMeasure ? lastMeasure.peakHz : 0)}`);
  }
  function drawOverlay() {
    let html = `<span class="an-sel" style="left:${xOf(sel.t0) * 100}%;width:${(xOf(sel.t1) - xOf(sel.t0)) * 100}%;top:${yOf(Math.min(sel.f1, st.fHi)) * 100}%;height:${(yOf(Math.max(sel.f0, st.fLo)) - yOf(Math.min(sel.f1, st.fHi))) * 100}%"></span>`;
    const m = st.meas;
    if (m) html += `<span class="an-meas" style="left:${xOf(m.t0) * 100}%;width:${(xOf(m.t1) - xOf(m.t0)) * 100}%;top:${yOf(m.f1) * 100}%;height:${(yOf(m.f0) - yOf(m.f1)) * 100}%"></span>`;
    // the line the slope is measured along: from the start of the drag to where it was let go
    if (m && m.from && m.to) html += `<svg class="an-slope" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><line x1="${xOf(m.from.t) * 100}" y1="${yOf(m.from.f) * 100}" x2="${xOf(m.to.t) * 100}" y2="${yOf(m.to.f) * 100}"/></svg>`;
    // points set from the pipit guide (start, end, modulation tops …)
    for (const k of st.marks || []) {
      if (k.t != null && k.f != null) html += `<span class="an-mark" style="left:${xOf(k.t) * 100}%;top:${yOf(k.f) * 100}%" title="${esc(k.label)}"><b>${esc(k.short || "")}</b></span>`;
      else if (k.t != null) html += `<span class="an-mark-t" style="left:${xOf(k.t) * 100}%" title="${esc(k.label)}"><b>${esc(k.short || "")}</b></span>`;
      else if (k.f != null) html += `<span class="an-mark-f" style="top:${yOf(k.f) * 100}%" title="${esc(k.label)}"><b>${esc(k.short || "")}</b></span>`;
    }
    if (st.cross) html += `<span class="an-cx" style="left:${st.cross.x * 100}%"></span><span class="an-cy" style="top:${st.cross.y * 100}%"></span>`;
    el.ov.innerHTML = html;
  }

  // ---- measurements
  const row = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  async function measureSelection() {
    const { samples, sr } = await clipAudio(bandCtx(), { filter: st.filter });
    const m = measureSignal(samples, sr, st.fLo, st.fHi);
    lastMeasure = m;
    el.selDl.innerHTML = [
      row("Start", `${fmtClock(ctx.wallAt(sel.t0))}.${String(Math.round((ctx.wallAt(sel.t0).getMilliseconds()))).padStart(3, "0")}`),
      row("Varighed", `${nf(sel.t1 - sel.t0, 3)} s`),
      row("Frekvensbånd (vist)", `${fmtHz(st.fLo)} – ${fmtHz(st.fHi)}`),
      row("Tydeligste frekvens", `${fmtHz(m.peakHz)} · ${fmtDb(m.peakLevel)}`),
      row("Båndbredde −10 dB", `${fmtHz(m.bw10[0])} – ${fmtHz(m.bw10[1])}`),
      row("Båndbredde −20 dB", `${fmtHz(m.bw20[0])} – ${fmtHz(m.bw20[1])}`),
      row("Tyngdepunkt", fmtHz(m.centroid)),
      row("Højeste udslag", fmtDb(m.peakAmp)),
      row("Effektivværdi (RMS)", fmtDb(m.rms)),
    ].join("");
    drawSpectrum(m.spec);
  }
  // sound quality: the marking's strongest sound against the quietest moment in and around it. Always the unfiltered
  // sound (a band filter would remove noise and flatter the recording), so it is measured once per window.
  let snr = null;
  async function measureSnr() {
    const a = Math.max(0, sel.t0 - NOISE_PAD), b = Math.min(src.duration, sel.t1 + NOISE_PAD), sr = src.sampleRate;
    try {
      const x = await src.read(a, b);
      const m = await weightedSnr(x, sr, Math.round((sel.t0 - a) * sr), Math.min(x.length, Math.round((sel.t1 - a) * sr)), () => !dlg.open);
      if (!dlg.open) return;
      if (!m || m.silent) {
        el.snr.innerHTML = `<p class="muted small">${m ? "Kan ikke måles: der er pauser med helt digital stilhed i eller omkring markeringen, så baggrundsstøjen kendes ikke." : "Kan ikke måles: der er for lidt lyd i og omkring markeringen."}</p>`;
        return;
      }
      snr = m;
      const notes = [
        m.dense && "Tæt lydbillede: der er næsten ingen pauser uden andre lyde, så støjen er svær at måle, og tallet er usikkert.",
        m.clipped && "Lyden er overstyret i markeringen.",
        m.lowRate && `Optagelsen har kun frekvenser op til ${fmtHz(sr / 2)}, så støjen kan være undervurderet.`,
      ].filter(Boolean);
      el.snr.innerHTML = `<dl class="an-dl">${[
        row("Foreslået kvalitet", `<b class="an-grade" data-grade="${m.grade}">${m.grade}</b>`),
        row("SNR", `${m.snr} dB(ISO/ITU)`),
        row("Signal (ISO 226)", fmtDb(m.signalDb)),
        row("Støj (ITU-R 468)", fmtDb(m.noiseDb)),
      ].join("")}</dl>
        ${notes.map((t) => `<p class="small an-snr-note">${t}</p>`).join("")}
        <p class="small muted">Kraftigste lyd i markeringen mod det stilleste øjeblik i og op til ${NOISE_PAD} s omkring den. Måles altid uden båndfilter. Metode: Ulf Elman (wSNR), <a class="an-src" href="https://xeno-canto.org/article/275" target="_blank" rel="noopener">artikel på xeno-canto ↗</a></p>
        <div class="btn-line"><button class="btn btn-sm" type="button" data-an-snrcopy title="Kopiér teksten til bemærkningsfeltet på xeno-canto">Kopiér “SNR ${m.snr}dB(ISO/ITU)”</button></div>`;
    } catch (err) { console.warn(err); if (dlg.open) el.snr.innerHTML = `<p class="muted small">Kunne ikke måles: ${esc(err.message)}</p>`; }
  }
  el.snr.addEventListener("click", async (e) => {
    const link = e.target.closest("a.an-src");
    if (link) { if (isNative()) { e.preventDefault(); openUrl(link.href).catch(() => {}); } return; }
    if (!snr || !e.target.closest("[data-an-snrcopy]")) return;
    const text = `SNR ${snr.snr}dB(ISO/ITU)`;
    try { await navigator.clipboard.writeText(text); toast(`Kopieret: ${text}`); } catch { toast(`Kunne ikke kopiere – skriv selv: ${text}`, 6000); }
  });
  function measureBox() {
    const m = st.meas;
    if (!m || !st.img) { el.measDl.innerHTML = `<dd class="muted">Træk en ramme omkring et kald for at måle varighed, frekvenser og niveau.</dd>`; return; }
    const x0 = Math.max(0, Math.floor(xOf(m.t0) * st.w)), x1 = Math.min(st.w - 1, Math.ceil(xOf(m.t1) * st.w) - 1);
    const y0 = Math.max(0, Math.floor(yOf(m.f1) * st.h)), y1 = Math.min(st.h - 1, Math.ceil(yOf(m.f0) * st.h) - 1);
    if (x1 < x0 || y1 < y0) return;
    const toDb = (v) => DB_FLOOR + (v / 255) * (DB_CEIL - DB_FLOOR);
    let best = -1, bx = x0, by = y0, sum = 0, n = 0;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const v = st.img[y * st.w + x]; sum += v; n++; if (v > best) { best = v; bx = x; by = y; } }
    // start / end frequency = loudest row near the left / right edge of the frame
    const edgeF = (xa, xb) => { const acc = new Float64Array(y1 - y0 + 1); for (let x = xa; x <= xb; x++) for (let y = y0; y <= y1; y++) acc[y - y0] += st.img[y * st.w + x]; let bi = 0; acc.forEach((v, i) => { if (v > acc[bi]) bi = i; }); return fAt((y0 + bi + 0.5) / st.h); };
    const span = Math.max(1, Math.round((x1 - x0 + 1) * 0.15));
    // the slope follows the drag: from where the frame was started to where it was let go (a falling call is
    // drawn from top left to bottom right). Without a direction (the whole marking) the loudest rows at the edges.
    const dir = m.from && m.to;
    const fStart = dir ? m.from.f : edgeF(x0, Math.min(x1, x0 + span - 1));
    const fEnd = dir ? m.to.f : edgeF(Math.max(x0, x1 - span + 1), x1);
    const slopeDt = dir ? m.to.t - m.from.t : m.t1 - m.t0;
    const dur = m.t1 - m.t0, df = m.f1 - m.f0;
    el.measDl.innerHTML = [
      row("Varighed", `${nf(dur, 3)} s`),
      row("Fra – til", `${nf(m.t0 - sel.t0, 3)} s → ${nf(m.t1 - sel.t0, 3)} s`),
      row("Frekvens", `${fmtHz(m.f0)} – ${fmtHz(m.f1)} (Δ ${fmtHz(df)})`),
      row("Kraftigste punkt", `${fmtHz(fAt((by + 0.5) / st.h))} ved ${nf(tAt((bx + 0.5) / st.w) - sel.t0, 3)} s`),
      row("Kraftigste niveau", fmtDb(toDb(best))),
      row("Gennemsnitsniveau", fmtDb(toDb(sum / n))),
      row("Startfrekvens → slut", `${fmtHz(fStart)} → ${fmtHz(fEnd)}${dir ? "" : " (kraftigste ved kanterne)"}`),
      row("Hældning", Math.abs(slopeDt) > 1e-4 ? `${nf((fEnd - fStart) / Math.abs(slopeDt) / 1000, 1)} kHz/s${fEnd < fStart ? " (faldende)" : fEnd > fStart ? " (stigende)" : ""}` : "–"),
    ].join("");
  }

  // ---- pointer: crosshair readout + measurement frame
  const pt = (e) => { const b = el.plot.getBoundingClientRect(); return { x: Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)), y: Math.max(0, Math.min(1, (e.clientY - b.top) / b.height)) }; };
  function readout(p) {
    st.cross = p;
    const t = tAt(p.x), f = fAt(p.y);
    let lvl = "–";
    if (st.img) { const v = st.img[Math.min(st.h - 1, Math.floor(p.y * st.h)) * st.w + Math.min(st.w - 1, Math.floor(p.x * st.w))]; lvl = fmtDb(DB_FLOOR + (v / 255) * (DB_CEIL - DB_FLOOR)); }
    const wt = ctx.wallAt(t);
    el.hover.textContent = `${fmtClock(wt)}.${String(wt.getMilliseconds()).padStart(3, "0")} · ${nf(t - sel.t0, 3)} s fra markeringens start · ${fmtHz(f)} · ${lvl}`;
    drawOverlay();
  }
  let drag = null;
  el.plot.addEventListener("pointermove", (e) => {
    const p = pt(e);
    if (drag) {
      const a = drag.p, t0 = Math.min(tAt(a.x), tAt(p.x)), t1 = Math.max(tAt(a.x), tAt(p.x)), f0 = Math.min(fAt(a.y), fAt(p.y)), f1 = Math.max(fAt(a.y), fAt(p.y));
      st.meas = { t0, t1, f0, f1, from: { t: tAt(a.x), f: fAt(a.y) }, to: { t: tAt(p.x), f: fAt(p.y) } };
      measureBox();
    }
    readout(p);
  });
  el.plot.addEventListener("pointerleave", () => { if (!drag) { st.cross = null; drawOverlay(); } });
  // the pipit guide can ask for one point: the next click (or Enter on the keyboard cross) answers it
  const endPick = (v) => { const cb = st.pick; st.pick = null; el.plot.classList.toggle("is-picking", false); if (cb) cb(v); };
  el.plot.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (st.pick) { e.preventDefault(); const p = pt(e); endPick({ t: tAt(p.x), f: fAt(p.y) }); return; }
    el.plot.setPointerCapture(e.pointerId); drag = { p: pt(e) }; st.meas = null;
  });
  el.plot.addEventListener("pointerup", (e) => {
    if (!drag) return;
    const p = pt(e);
    if (Math.abs(p.x - drag.p.x) * el.plot.clientWidth < 4 && Math.abs(p.y - drag.p.y) * el.plot.clientHeight < 4) { st.meas = null; measureBox(); }
    drag = null; drawOverlay();
  });
  // keyboard: arrows move the cross, Enter sets a corner of the frame
  el.plot.addEventListener("keydown", (e) => {
    const c = st.cross || { x: (xOf(sel.t0) + xOf(sel.t1)) / 2, y: 0.5 };
    const stepK = e.shiftKey ? 0.1 : 0.01;
    if (e.key === "ArrowLeft") c.x -= stepK; else if (e.key === "ArrowRight") c.x += stepK;
    else if (e.key === "ArrowUp") c.y -= stepK; else if (e.key === "ArrowDown") c.y += stepK;
    else if (e.key === "Enter") {
      e.preventDefault();
      if (st.pick) { endPick({ t: tAt(c.x), f: fAt(c.y) }); return; }
      if (!st.corner) { st.corner = { ...c }; el.hover.textContent = "Første hjørne sat – flyt krydset og tryk Enter igen."; }
      else { const a = st.corner; st.corner = null; st.meas = { t0: Math.min(tAt(a.x), tAt(c.x)), t1: Math.max(tAt(a.x), tAt(c.x)), f0: Math.min(fAt(a.y), fAt(c.y)), f1: Math.max(fAt(a.y), fAt(c.y)), from: { t: tAt(a.x), f: fAt(a.y) }, to: { t: tAt(c.x), f: fAt(c.y) } }; measureBox(); drawOverlay(); }
      return;
    } else if (e.key === "Escape" && st.pick) { e.stopPropagation(); endPick(null); return; }
    else if (e.key === "Escape" && st.meas) { e.stopPropagation(); st.meas = null; st.corner = null; measureBox(); drawOverlay(); return; }
    else return;
    e.preventDefault();
    c.x = Math.max(0, Math.min(1, c.x)); c.y = Math.max(0, Math.min(1, c.y));
    readout(c);
  });
  q("[data-an-measall]").addEventListener("click", () => { st.meas = { t0: sel.t0, t1: sel.t1, f0: st.fLo, f1: st.fHi }; measureBox(); drawOverlay(); });
  q("[data-an-measclear]").addEventListener("click", () => { st.meas = null; measureBox(); drawOverlay(); });

  // ---- controls
  let redrawTimer = 0;
  async function refresh(reload) {
    if (reload && !(await loadClip())) return;
    renderSpectrogram(); drawAxes(); drawWave(); drawOverlay(); measureBox();
    await measureSelection();
  }
  $$("[data-an]", dlg).forEach((c) => c.addEventListener("change", async () => {
    const k = c.dataset.an;
    if (k === "pad") { st.pad = +c.value; return refresh(true); }
    if (k === "fLo" || k === "fHi") {
      let lo = Math.max(0, +inputs.fLo.value || 0), hi = Math.min(nyq, +inputs.fHi.value || nyq);
      if (hi - lo < 100) { if (k === "fLo") lo = Math.max(0, hi - 100); else hi = Math.min(nyq, lo + 100); toast("Frekvensområdet skal være mindst 100 Hz"); }
      st.fLo = lo; st.fHi = hi; inputs.fLo.value = lo; inputs.fHi.value = hi;
      return refresh(false);
    }
    if (k === "fft") { st.fft = +c.value; return refresh(false); }
    if (k === "cmap") { st.cmap = c.value; return refresh(false); }
    if (k === "rate") { st.rate = +c.value; return; }
    if (k === "loop") { st.loop = c.checked; return; }
    if (k === "filter") { st.filter = c.checked; return measureSelection(); }
  }));
  for (const k of ["gain", "contrast"]) inputs[k].addEventListener("input", () => { st[k] = +inputs[k].value; paintImage(el.canvas, st.img, st.w, st.h, makeLut(st.cmap), st.gain, st.contrast); });
  let ro = null;
  if (window.ResizeObserver) { ro = new ResizeObserver(() => { clearTimeout(redrawTimer); redrawTimer = setTimeout(() => dlg.open && refresh(false), 150); }); ro.observe(el.plot); }
  dlg.addEventListener("close", () => ro && ro.disconnect());

  // ---- playback of the selection
  async function playSel() {
    if (node) { stop(); return; }
    const { samples, sr } = await clipAudio(bandCtx(), { filter: st.filter });
    if (!samples.length) return;
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    await actx.resume();
    const buf = actx.createBuffer(1, samples.length, sr); buf.copyToChannel(samples, 0);
    let pk = 0; for (let i = 0; i < samples.length; i++) pk = Math.max(pk, Math.abs(samples[i]));
    const g = actx.createGain(); g.gain.value = Math.min(30, 0.6 / Math.max(pk, 1e-4));
    node = actx.createBufferSource(); node.buffer = buf; node.loop = st.loop; node.playbackRate.value = st.rate;
    node.connect(g).connect(actx.destination);
    node.onended = stop;
    node.start(); playStart = actx.currentTime; playRate = st.rate;
    el.play.textContent = "Stop";
    const dur = sel.t1 - sel.t0;
    const tick = () => {
      if (!node) return;
      let t = (actx.currentTime - playStart) * playRate; if (st.loop) t %= dur;
      let ph = el.ov.querySelector(".an-playhead");
      if (!ph) { ph = document.createElement("span"); ph.className = "an-playhead"; el.ov.appendChild(ph); }
      ph.style.left = `${xOf(sel.t0 + Math.min(t, dur)) * 100}%`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }
  el.play.addEventListener("click", playSel);

  // ---- species on the selection
  q("[data-an-id]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; el.ids.innerHTML = `<p class="muted small">Gør modellen klar …</p>`;
    const rec = await ensureModel((t) => { el.ids.innerHTML = `<p class="muted small">${esc(t)}</p>`; }).catch(() => null);
    btn.disabled = false;
    if (!rec) { el.ids.innerHTML = `<p class="muted small">Ingen model valgt. Installér BirdNET under <a href="/features/copilot/">Modeller</a>.</p>`; return; }
    btn.disabled = true; el.ids.innerHTML = `<p class="muted small">Lytter med ${esc(rec.name)} …</p>`;
    try {
      const chunk = rec.chunkSamples / (rec.sampleRate || 48000);
      const res = await analyse(src, rec, {
        from: sel.t0, to: Math.max(sel.t1, sel.t0 + 0.2), floor: 0.02, topK: 8, overlap: sel.t1 - sel.t0 > chunk ? chunk / 2 : 0,
        lowHz: st.filter && st.fLo > 20 ? st.fLo : 0, highHz: st.filter && st.fHi < nyq * 0.97 ? st.fHi : 0,
      });
      const best = new Map();
      for (const d of res.dets) { const b = best.get(d.cls); if (!b || d.conf > b.conf) best.set(d.cls, d); }
      const top = [...best.values()].sort((a, b) => b.conf - a.conf).slice(0, 6);
      el.ids.innerHTML = top.length
        ? `<ul class="an-idlist">${top.map((d) => `<li><span class="conf"><i style="width:${Math.round(d.conf * 100)}%"></i></span><span class="nm">${esc(d.label)}${d.sci && d.sci !== d.label ? ` <small>${esc(d.sci)}</small>` : ""}</span><b>${Math.round(d.conf * 100)}%</b>${ctx.onUse ? `<button class="btn btn-sm" type="button" data-use="${esc(d.label)}">Brug</button>` : ""}</li>`).join("")}</ul><p class="small muted">Model: ${esc(rec.name)} (${esc(res.backend)})${st.filter ? " · filtreret til de viste frekvenser" : ""}</p>`
        : `<p class="muted small">Modellen fandt ingen art over 2 % i markeringen.</p>`;
    } catch (err) { el.ids.innerHTML = `<p class="small" style="color:var(--red)">Fejl: ${esc(err.message)}</p>`; }
    btn.disabled = false;
  });
  el.ids.addEventListener("click", (e) => { const b = e.target.closest("[data-use]"); if (b && ctx.onUse) { ctx.onUse(b.dataset.use, sel); close(); } });

  // ---- export
  q("[data-an-wav]").addEventListener("click", () => exportWav(bandCtx(), st.filter));
  q("[data-an-png]").addEventListener("click", () => savePng());
  q("[data-an-csv]").addEventListener("click", () => saveCsv());
  function savePng() {
    const padL = 64, padB = 40, padT = 34, W = st.w, H = st.h;
    const c = document.createElement("canvas"); c.width = W + padL + 16; c.height = H + padB + padT;
    const g = c.getContext("2d");
    g.fillStyle = "#0a0f1d"; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(el.canvas, padL, padT);
    g.fillStyle = "#e7ecf7"; g.strokeStyle = "#9aa7c4"; g.font = "13px sans-serif"; g.textBaseline = "middle";
    g.fillText(`${src.name} · ${fmtClock(ctx.wallAt(sel.t0))} · ${nf(sel.t1 - sel.t0, 2)} s · ${fmtHz(st.fLo)}–${fmtHz(st.fHi)}`, padL, 16);
    g.textAlign = "right";
    for (const f of niceTicks(st.fLo, st.fHi, 8)) { const y = padT + yOf(f) * H; g.fillText(fmtTick(f), padL - 8, y); g.beginPath(); g.moveTo(padL - 4, y); g.lineTo(padL, y); g.stroke(); }
    g.textAlign = "center";
    for (const t of niceTicks(0, spanT(), 8)) { const x = padL + (t / spanT()) * W; g.fillText(`${nf(t + st.a - sel.t0, spanT() < 4 ? 2 : 1)} s`, x, padT + H + 16); g.beginPath(); g.moveTo(x, padT + H); g.lineTo(x, padT + H + 4); g.stroke(); }
    g.strokeStyle = "rgba(244,185,64,.95)"; g.lineWidth = 2; g.setLineDash([6, 4]);
    g.strokeRect(padL + xOf(sel.t0) * W, padT + yOf(Math.min(sel.f1, st.fHi)) * H, (xOf(sel.t1) - xOf(sel.t0)) * W, (yOf(Math.max(sel.f0, st.fLo)) - yOf(Math.min(sel.f1, st.fHi))) * H);
    c.toBlob((b) => { if (b) { saveBlob(selName(ctx, "png"), b); toast("Spektrogram gemt som billede"); } }, "image/png");
  }
  function saveCsv() {
    const m = lastMeasure; if (!m) return;
    const rows = [["Fil", src.name], ["Start (ur)", `${fmtClock(ctx.wallAt(sel.t0))}`], ["Start i filen (s)", sel.t0.toFixed(3)], ["Slut i filen (s)", sel.t1.toFixed(3)], ["Varighed (s)", (sel.t1 - sel.t0).toFixed(3)],
      ["Laveste viste frekvens (Hz)", Math.round(st.fLo)], ["Højeste viste frekvens (Hz)", Math.round(st.fHi)], ["Tydeligste frekvens (Hz)", Math.round(m.peakHz)], ["Niveau ved tydeligste frekvens (dBFS)", m.peakLevel.toFixed(1)],
      ["-10 dB nedre (Hz)", Math.round(m.bw10[0])], ["-10 dB øvre (Hz)", Math.round(m.bw10[1])], ["-20 dB nedre (Hz)", Math.round(m.bw20[0])], ["-20 dB øvre (Hz)", Math.round(m.bw20[1])],
      ["Tyngdepunkt (Hz)", Math.round(m.centroid)], ["Højeste udslag (dBFS)", m.peakAmp.toFixed(1)], ["RMS (dBFS)", m.rms.toFixed(1)], ["Båndfilter brugt", st.filter ? "ja" : "nej"]];
    if (snr) rows.push(["SNR (dB(ISO/ITU), uden båndfilter)", snr.snr], ["Foreslået lydkvalitet (A–E)", snr.grade], ["SNR usikker (tæt lydbillede)", snr.dense ? "ja" : "nej"]);
    saveBlob(selName(ctx, "csv"), new Blob(["﻿" + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(";")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
    toast("Målinger gemt som CSV");
  }

  // ---- side panel tabs: measurements | pipit guide
  let guide = null;
  function showTab(name) {
    for (const b of $$("[data-an-tab]", dlg)) b.setAttribute("aria-selected", String(b.dataset.anTab === name));
    for (const pn of $$("[data-an-panel]", dlg)) pn.hidden = pn.dataset.anPanel !== name;
    dlg.classList.toggle("has-guide", name === "pg");
    if (name !== "pg" && st.pick) endPick(null);
    if (name === "pg" && !guide) {
      guide = mountPiberGuide(q("[data-an-panel=pg]"), {
        hint: ctx.hint || null,
        rel: (t) => t - sel.t0,
        measure: () => st.meas,
        pick: (label) => new Promise((resolve) => {
          if (st.pick) endPick(null);
          st.pick = resolve; el.plot.classList.toggle("is-picking", true);
          el.hover.textContent = `Klik i spektrogrammet: ${label} (Esc fortryder)`;
          el.plot.focus();
        }),
        // the guide counts time from the marking's start
        setMarks: (marks) => { st.marks = marks.map((k) => ({ ...k, t: k.t == null ? null : k.t + sel.t0 })); drawOverlay(); },
        setBand: (lo, hi) => { st.fLo = Math.max(0, lo); st.fHi = Math.min(nyq, hi); setInputs(); refresh(false); },
        onUse: ctx.onUse ? (label) => { ctx.onUse(label, sel); close(); } : null,
      });
    }
  }
  for (const b of $$("[data-an-tab]", dlg)) b.addEventListener("click", () => showTab(b.dataset.anTab));
  dlg.addEventListener("close", () => endPick(null));
  q(".an-tabs").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const next = q('[data-an-tab][aria-selected="false"]'); showTab(next.dataset.anTab); next.focus();
  });

  dlg.showModal();
  if (ctx.guide) showTab("pg");
  await refresh(true);
  measureSnr();
  if (!ctx.guide) q("[data-an-close]").focus();
  return { close };
}
