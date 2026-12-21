// Nattræk analyser: stacked spectrogram rows, playback, manual entry and night totals.
import { render as renderResults, fileName as resultFileName, FORMATS as RESULT_FORMATS } from "./results-export.js";
import { $, $$, store, esc, download, initShell, toast, fmtClock, fmtDate, fmtOffset, fmtDuration, toLocalInput, fromLocalInput, SPECIES, RECENT_KEY } from "./common.js";
import { loadEngine, WorkerPool, simdSupported } from "./engine.js";
import { openAudio, ConcatSource, DemoSource, detectStart, recordingKey } from "./audio.js";
import { createRenderer, COLORMAPS } from "./render.js";
import { mountTotals } from "./totals.js";
import { getModel, listModels, activeModel, analyse, labelName, ensureModel, installFromServer } from "./models.js";
import { activeProject, setActiveProject, listProjects, createProject, renameProject, syncEntries } from "./db.js";
import { mountStats } from "./stats.js";
import { putEmbeddings, getEmbeddings, putClassifier, listClassifiers, deleteClassifier } from "./db.js";
import { embedWindow, searchSimilar, trainClassifier, classifyWindows, unitRows, unit, BACKGROUND } from "./vector.js";
import { setupHotkeys } from "./hotkeys.js";
import { filters, speciesRules, inRange, applyFilters, computeGeoSet, removedSummary } from "./filters.js";
import { KINDS } from "./species.js";
import { speciesKey, sciFor } from "./species.js";
import { isNative, filesPick, filesStartup, onFiles, RemoteFile, openUrl } from "./transport/tauri.js";
import { requireLogin } from "./transport/index.js";
import { startSync, queue as syncQueue } from "./sync.js";
import { maybeShowOnboarding } from "./onboarding.js";

await requireLogin();   // server mode: no session → /login/
// server mode: the person's projects, nights and analysed recordings come from (and go to) the account
startSync().catch(() => {});
window.addEventListener("nattraek:synced", () => { fillProjects().catch(() => {}); statsView && statsView.refresh(); });
import { openAnalysis, exportWav } from "./analysis.js";
import { isPipit } from "./piber-guide.js";

initShell();
maybeShowOnboarding();

const VIEW_KEY = "nattraek.view";
const view = Object.assign({ rows: 3, secs: 20, cmap: "nat", gain: 0, contrast: 1.3, denoise: 0.6, fmin: 0, fmax: 12000, bandAudio: false, fft: 1024, overlap: 0 }, store.get(VIEW_KEY, {}));
const S = {
  src: null, key: null, start: null, auto: null, manualStart: false,
  page: 0, cursor: null, playing: false, playT: 0,
  files: [], cur: -1, concat: false, emb: null, similar: [], entries: [], dets: [], rows: [], token: 0, sel: null,
};
let statsView = null;
let renderer = null, pool = null, engine = null, totals = null, analysisCtl = null;
const cache = new Map();
const CACHE_MAX = 48;

const el = {
  rows: $("[data-rows]"), scroll: $("[data-rows-scroll]"), empty: $("[data-empty]"), navbar: $("[data-navbar]"),
  page: $("[data-page]"), pos: $("[data-pos]"), goto: $("[data-goto]"),
  fname: $("[data-fname]"), wall: $("[data-wall]"), off: $("[data-off]"), form: $("[data-entry-form]"), sp: $("[data-sp]"), calls: $("[data-calls]"), birds: $("[data-birds]"), note: $("[data-note]"),
  entries: $("[data-entries]"), recent: $("[data-recent]"),
  detTable: $("[data-det-table]"), detEmpty: $("[data-det-empty]"), detCount: $("[data-det-count]"), detHidden: $("[data-det-hidden]"),
  prog: $("[data-prog]"), progText: $("[data-prog-text]"), cancel: $("[data-cancel]"), play: $("[data-play]"),
};

// the panel under the spectrograms folds open and shut; while it is open only one spectrogram row is shown, so the
// detections, totals and statistics underneath get the room
const DRAWER_KEY = "nattraek.drawer";
let drawerOpen = store.get(DRAWER_KEY, false);
const shownRows = () => (drawerOpen ? 1 : view.rows);
const pageLen = () => shownRows() * view.secs;
// "Overlap" under Visning: the next page starts this share of a page before the end of the current one, so a call at
// the edge is seen whole on both pages
const pageStep = () => pageLen() * (1 - Math.max(0, Math.min(0.75, +view.overlap || 0)));
const pageStart = () => S.page * pageStep();
const pageCount = () => (S.src ? Math.max(1, Math.ceil(Math.max(0, S.src.duration - pageLen()) / pageStep() - 1e-9) + 1) : 1);
const wallAt = (t) => new Date(S.start.getTime() + t * 1000);
const nowT = () => (S.playing ? S.playT : S.cursor ?? pageStart());

// ---------------------------------------------------------------- boot
async function boot() {
  const cm = $('[data-set="cmap"]');
  cm.innerHTML = Object.entries(COLORMAPS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("");
  for (const c of $$("[data-set]")) { if (c.type === "checkbox") c.checked = !!view[c.dataset.set]; else c.value = String(view[c.dataset.set]); }
  fillSpecies();
  renderRecent();
  try {
    engine = await loadEngine();
  } catch (err) {
    setEngineChip("bad", "Motor kunne ikke starte");
    toast("WebAssembly-motoren kunne ikke indlæses: " + err.message, 6000);
    return;
  }
  renderer = await createRenderer();
  pool = new WorkerPool();
  renderer.setColormap(view.cmap);
  renderer.setLevels(view.gain, view.contrast);
  setEngineChip(renderer.kind === "webgpu" ? "ok" : "warn",
    `<b>WASM${simdSupported() ? "+SIMD" : ""}</b> · ${pool.size} kerner · ${renderer.kind === "webgpu" ? "WebGPU" : "Canvas"}`);
  // desktop app: files from the command line, else an empty page – the synthetic demo night exists only in the
  // page, so the engine cannot analyse it (it stays one click away)
  if (isNative()) {
    const infos = await filesStartup().catch(() => []);
    if (infos && infos.length) await addFiles(infos.map((i) => new RemoteFile(i)));
    return;
  }
  await openSource(new DemoSource(), true);
}
// the engine badge was removed from the page; what runs is on the System page (kept as a no-op for its callers)
function setEngineChip() {}

// ---------------------------------------------------------------- recordings
function recKey() { return "nattraek.rec." + S.key; }
let persistTimer = 0;
function persist() {
  if (!S.src) return;
  const data = {
    name: S.src.name, duration: S.src.duration, start: S.start.toISOString(), manualStart: S.manualStart,
    entries: S.entries, dets: S.dets.slice(0, 30000), page: S.page, cursor: S.cursor, updated: Date.now(),
  };
  if (!store.set(recKey(), data)) {   // storage full: keep only the stronger hits, then none
    data.dets = S.dets.filter((d) => d.conf >= 0.1).slice(0, 4000);
    if (!store.set(recKey(), data)) { data.dets = []; store.set(recKey(), data); }
  }
  if (S.src.kind !== "demo") syncQueue("rec", S.key, data);   // server: the analysed night goes to the account
  syncEntries(activeProject(), S.key, S.src.name, S.start, S.entries).then(() => statsView && statsView.refresh()).catch(() => {});
  const idx = store.get("nattraek.recs", []);
  if (!idx.includes(S.key)) { idx.push(S.key); store.set("nattraek.recs", idx); }
}
function persistSoon() { clearTimeout(persistTimer); persistTimer = setTimeout(persist, 400); }

async function openSource(src, quiet) {
  stopPlay();
  pool && pool.clearQueue();
  cache.clear();
  S.src = src;
  S.sel = null; S.emb = null; S.similar = [];
  { const k = recordingKey(src); getEmbeddings(k).then((e) => { if (e && S.key === k) S.emb = e; }).catch(() => {}); }
  if (selEl.bar) setSelection(null);
  S.key = recordingKey(src);
  const saved = store.get(recKey(), null);
  S.auto = detectStart(src);
  S.manualStart = !!(saved && saved.manualStart && saved.start);
  S.start = S.manualStart ? new Date(saved.start) : S.auto.date;
  S.entries = (saved && saved.entries) || [];
  S.dets = (saved && saved.dets) || [];
  S.page = Math.min((saved && saved.page) || 0, pageCount() - 1);
  S.cursor = saved && saved.cursor != null ? saved.cursor : null;
  el.fname.textContent = src.name; el.fname.title = src.name;
  // a recording opened for the first time: the person approves (or corrects) the start time before anything is
  // stored, since clock times, hour totals and eBird dates all hang on it. Not during "Find fugle i alle filer".
  if (!saved && src.kind !== "demo" && !analysisCtl) {
    const d = await askStart(src);
    if (d) { S.start = d; S.manualStart = d.getTime() !== S.auto.date.getTime(); }
  }
  showStart();
  el.empty.hidden = true;
  el.rows.hidden = false;
  el.navbar.hidden = false;
  buildRows();
  renderPage();
  renderEntries();
  renderDets();
  refreshGeoFilter();
  updateClock();
  refreshTotals();
  persist();
  if (!quiet) openedToast(src.name);
}
/** "Opened …", and a warning when the start time could not be read from the file. */
function openedToast(name) {
  if (!S.manualStart && S.auto.guess) toast(`Åbnet: ${name}. Starttiden er et gæt (${S.auto.source}) – ret den under “Starttid …”, hvis den er forkert.`, 7000);
  else toast(`Åbnet: ${name}`);
}

const startBtn = $("[data-start-edit]");
function showStart() {
  if (!startBtn) return;
  const guess = !S.manualStart && !!S.auto.guess;
  startBtn.classList.toggle("is-guess", guess);
  startBtn.title = `Optagelsen starter ${fmtDate(S.start)} ${fmtClock(S.start)} (${S.manualStart ? "sat manuelt" : S.auto.source}). Klik for at rette.`;
}
/** Ask the person to approve the recording's start time; resolves to the chosen Date, or null to keep the found one. */
function askStart(src, { title = "Godkend starttidspunkt" } = {}) {
  const auto = detectStart(src);
  const cur = S.src === src && S.start ? S.start : auto.date;
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "mode-dlg start-dlg";
    dlg.setAttribute("aria-labelledby", "start-h");
    dlg.innerHTML = `<form method="dialog">
      <h2 id="start-h">${esc(title)}</h2>
      <p class="start-file"><b>${esc(src.name)}</b><br><span class="muted">${fmtDuration(src.duration)} · ${(src.sampleRate / 1000).toFixed(1).replace(".0", "")} kHz${src.format ? " · " + esc(src.format) : ""}</span></p>
      <label class="start-l">Optagelsen startede
        <input class="input mono" type="datetime-local" step="1" required data-start-in></label>
      <p class="small ${auto.guess ? "start-guess" : "muted"}">${auto.guess
        ? `Tiden kunne ikke læses i filen – den er et gæt (${esc(auto.source)}). Ret den, så klokkeslæt, timetal og eBird-datoer passer.`
        : `Fundet i ${esc(auto.source)}: ${fmtDate(auto.date)} ${fmtClock(auto.date)}.`}</p>
      <div class="mode-foot">
        <button class="btn btn-sm" type="button" data-start-auto>Brug den fundne tid</button>
        <button class="btn btn-sm btn-primary" value="ok">Godkend</button>
      </div>
    </form>`;
    document.body.appendChild(dlg);
    const inp = $("[data-start-in]", dlg);
    inp.value = toLocalInput(cur);
    $("[data-start-auto]", dlg).addEventListener("click", () => { inp.value = toLocalInput(auto.date); inp.focus(); });
    let val = null;
    dlg.addEventListener("submit", () => { val = fromLocalInput(inp.value); });
    dlg.addEventListener("close", () => { dlg.remove(); resolve(val); });
    dlg.showModal();
    inp.focus();
  });
}
if (startBtn) startBtn.addEventListener("click", async () => {
  if (!S.src) return;
  const d = await askStart(S.src, { title: "Ret starttidspunkt" });
  if (!d || d.getTime() === S.start.getTime()) return;
  S.start = d; S.manualStart = d.getTime() !== S.auto.date.getTime();
  showStart(); relabel(); renderEntries(); renderDets(); refreshGeoFilter(); updateClock(); refreshTotals(); persist();
  toast(S.manualStart ? "Starttidspunkt sat manuelt – det bruges i stedet for metadata" : "Starttidspunktet fra filen bruges");
});

// ---------------------------------------------------------------- rows
function buildRows() {
  for (const r of S.rows) r.view && r.view.detach();
  el.rows.innerHTML = "";
  S.rows = [];
  const mobile = window.innerWidth < 820;
  const avail = el.scroll.clientHeight - 16;
  const n = shownRows();
  const rowH = mobile ? 130 : Math.max(80, Math.min(320, Math.floor((avail - (n - 1) * 10) / n) - 18));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (let r = 0; r < n; r++) {
    const row = document.createElement("div");
    row.className = "srow";
    row.innerHTML = `<div class="fax" style="height:${rowH}px"></div>
      <div class="sbox" style="height:${rowH}px"><canvas></canvas><div class="ov"></div><span class="row-label"></span><span class="row-busy" hidden>beregner …</span></div>
      <div class="tax"></div>`;
    el.rows.appendChild(row);
    const sbox = row.querySelector(".sbox"), canvas = row.querySelector("canvas");
    const w = Math.max(64, Math.min(4096, Math.round(sbox.clientWidth * dpr)));
    const h = Math.max(48, Math.min(1024, Math.round(rowH * dpr)));
    canvas.width = w; canvas.height = h;
    const rv = { r, row, sbox, canvas, w, h, t0: 0, ov: row.querySelector(".ov"), label: row.querySelector(".row-label"), busy: row.querySelector(".row-busy"), fax: row.querySelector(".fax"), tax: row.querySelector(".tax") };
    rv.view = renderer.attach(canvas);
    rv.play = document.createElement("span"); rv.play.className = "mk-play"; rv.play.hidden = true;
    sbox.tabIndex = 0;
    sbox.setAttribute("role", "application");
    sbox.addEventListener("pointerdown", (e) => startDrag(rv, e));
    sbox.addEventListener("pointermove", (e) => moveDrag(rv, e));
    sbox.addEventListener("pointerup", (e) => endDrag(rv, e));
    sbox.addEventListener("pointercancel", () => { drag = null; });
    sbox.addEventListener("dblclick", (e) => { setCursor(timeAt(rv, e)); play(); });
    sbox.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault(); e.stopPropagation();
      setCursor((S.cursor ?? rv.t0) + d * (e.shiftKey ? 5 : 1));
      if (S.cursor < pageStart() || S.cursor >= pageStart() + pageLen()) goTo(S.cursor);
    });
    S.rows.push(rv);
  }
  drawFreqAxis();
}
// ---- selections: drag in a spectrogram row to mark a stretch of time. A marking always covers the full height
// (every frequency): the whole stretch goes on to the analysis window, where the frequencies are framed and measured.
let drag = null;
function startDrag(rv, e) {
  if (e.button !== 0 || !S.src) return;
  rv.sbox.setPointerCapture(e.pointerId);
  drag = { rv, x: e.clientX, y: e.clientY, t: timeAt(rv, e), moved: false };
}
function moveDrag(rv, e) {
  if (!drag || drag.rv !== rv) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
  drag.moved = true;
  const clampT = (t) => Math.max(rv.t0, Math.min(Math.min(rv.t0 + view.secs, S.src.duration), t));
  const t = clampT(timeAt(rv, e));
  setSelection(fullSel(Math.min(drag.t, t), Math.max(drag.t, t)), true);
}
function endDrag(rv, e) {
  if (!drag) return;
  const d = drag; drag = null;
  if (!d.moved) { setCursor(timeAt(rv, e)); return; }
  if (S.sel && S.sel.t1 - S.sel.t0 < 0.03) { setSelection(null); toast("Markeringen var for kort – træk over et længere stykke"); }
  else if (S.sel) { selTo.sp.value = ""; suggestSpecies(); }
}
const selEl = { bar: $("[data-sel-bar]"), clock: $("[data-sel-clock]"), f: Object.fromEntries($$("[data-sel-f]").map((i) => [i.dataset.selF, i])) };
function setSelection(sel, live) {
  S.sel = sel;
  selEl.bar.classList.toggle("is-empty", !sel);
  for (const c of selEl.bar.querySelectorAll("input, button")) c.disabled = !sel;
  if (!sel) selEl.clock.textContent = "ingen – træk vandret i spektrogrammet";
  if (sel) {
    const a = wallAt(sel.t0), b = wallAt(sel.t1);
    selEl.clock.textContent = `${fmtClock(a)}.${String(a.getMilliseconds()).padStart(3, "0")} – ${fmtClock(b)}.${String(b.getMilliseconds()).padStart(3, "0")} · ${(sel.t1 - sel.t0).toFixed(2).replace(".", ",")} s`;
    if (!live || document.activeElement !== selEl.f.t0) for (const k of ["t0", "t1"]) if (document.activeElement !== selEl.f[k]) selEl.f[k].value = sel[k].toFixed(2);
  }
  drawOverlays();
}
setSelection(null);   // the marking's controls stay in the toolbar, greyed out until something is marked
for (const [k, inp] of Object.entries(selEl.f)) inp.addEventListener("change", () => {
  if (!S.sel) return;
  const n = { ...S.sel, [k]: +inp.value };
  if (n.t1 - n.t0 < 0.03) { toast("Slut skal ligge mindst 0,03 s efter start"); inp.value = S.sel[k].toFixed(2); return; }
  setSelection(fullSel(Math.max(0, n.t0), Math.min(S.src.duration, n.t1)));
});
/** A marking: a stretch of time over every frequency (0 Hz to the Nyquist frequency). */
const fullSel = (t0, t1) => ({ t0, t1, f0: 0, f1: nyquist() });
const selCtx = () => ({ src: S.src, engine, sel: S.sel, view, wallAt, onUse: (label, sel) => { goTo(sel.t0 + Math.min(0.5, (sel.t1 - sel.t0) / 2)); el.sp.value = label; el.calls.value = "1"; el.calls.focus(); el.calls.select(); toast(`${label} sat ind i indtastningen`); } });
let analysisOpen = false;
/** The model's best detection overlapping the marking (the analysis window offers the pipit guide for pipits). */
function selHint() {
  if (!S.sel) return null;
  let best = null;
  for (const d of visibleDets()) if (d.t < S.sel.t1 && d.t + d.dur > S.sel.t0 && (!best || d.conf > best.conf)) best = d;
  return best ? { label: best.label, sci: best.sci || "", conf: best.conf } : null;
}
/** Open the analysis window on the marking; `guide: true` opens the pipit guide in it straight away. */
async function openSelection({ guide = false } = {}) {
  if (!S.sel) { toast("Markér først et lydstykke: træk vandret i spektrogrammet (eller tryk M)"); return; }
  if (analysisOpen) return;
  analysisOpen = true;
  stopPlay();
  // the marking covers every frequency: the call is framed in the window
  try { await openAnalysis({ ...selCtx(), hint: selHint(), guide, onClose: () => { analysisOpen = false; } }); } catch (err) { analysisOpen = false; console.warn(err); toast("Analysevinduet kunne ikke åbnes: " + err.message, 5000); }
}
$("[data-sel-open]").addEventListener("click", () => openSelection());
// small boxes: send the marking to the entry form (species, calls, birds) at the marking's start
const selTo = { sp: $("[data-sel-sp]"), calls: $("[data-sel-calls]"), birds: $("[data-sel-birds]") };
function sendSelection(save) {
  if (!S.sel) return;
  const sp = selTo.sp.value.trim();
  if (save && !sp) { selTo.sp.classList.add("is-bad"); selTo.sp.focus(); toast("Skriv hvilken art markeringen er"); return; }
  selTo.sp.classList.remove("is-bad");
  setCursor(S.sel.t0);
  el.sp.value = sp;
  el.calls.value = String(Math.max(1, parseInt(selTo.calls.value, 10) || 1));
  el.birds.value = selTo.birds.value;
  el.note.value = `Markering ${S.sel.t0.toFixed(2)}–${S.sel.t1.toFixed(2)} s`;
  if (save) { el.form.requestSubmit(); selTo.calls.value = "1"; selTo.birds.value = ""; }
  else { (sp ? el.calls : el.sp).focus(); toast("Markeringen er lagt i indtastningen"); }
}
$("[data-sel-to]").addEventListener("click", () => sendSelection(false));
$("[data-sel-save]").addEventListener("click", () => sendSelection(true));
// suggest the best model hit that overlaps the marking
function suggestSpecies() {
  if (!S.sel || selTo.sp.value) return;
  let best = null;
  for (const d of visibleDets()) if (d.t < S.sel.t1 && d.t + d.dur > S.sel.t0 && (!best || d.conf > best.conf)) best = d;
  if (best) selTo.sp.value = best.label;
}
$("[data-sel-clear]").addEventListener("click", () => setSelection(null));
$("[data-sel-wav]").addEventListener("click", async () => { try { await exportWav(selCtx(), view.bandAudio || false); } catch (err) { toast("Kunne ikke gemme: " + err.message, 5000); } });
$("[data-sel-play]").addEventListener("click", () => { if (S.sel) { S.playing ? stopPlay() : play(S.sel.t0, S.sel.t1, S.sel); } });
function markFromCursor() {
  if (!S.src) return;
  const t0 = S.cursor ?? pageStart();
  setSelection(fullSel(t0, Math.min(S.src.duration, t0 + 2)));
  toast("Markeret 2 s fra markøren – justér i feltene ovenfor, eller tryk A for at analysere");
}

function timeAt(rv, e) {
  const b = rv.sbox.getBoundingClientRect();
  return rv.t0 + ((e.clientX - b.left) / b.width) * view.secs;
}
const nyquist = () => (S.src ? S.src.sampleRate / 2 : 24000);
const fRange = () => { const nyq = nyquist(); const hi = Math.min(view.fmax, nyq); return [Math.min(view.fmin, hi - 100), hi]; };
const fTick = (hz) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0).replace(".", ",")}k` : String(Math.round(hz)));
function drawFreqAxis() {
  const [lo, hi] = fRange();
  const span = hi - lo, raw = span / 4, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw) || mag * 10;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-6; v += step) ticks.push(v);
  const html = ticks.map((f) => `<span style="top:${((hi - f) / span) * 100}%">${fTick(f)}</span>`).join("");
  for (const rv of S.rows) rv.fax.innerHTML = html;
}
function niceStep(secs, width) {
  const max = Math.max(2, Math.floor(width / 70));
  return [0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((s) => secs / s <= max) || 60;
}
function relabel() {
  for (const rv of S.rows) {
    const t1 = Math.min(rv.t0 + view.secs, S.src.duration);
    rv.label.textContent = rv.t0 < S.src.duration ? `${fmtClock(wallAt(rv.t0))} – ${fmtClock(wallAt(t1))}` : "";
    const step = niceStep(view.secs, rv.sbox.clientWidth);
    let html = "";
    for (let s = 0; s <= view.secs + 1e-9; s += step) {
      const t = rv.t0 + s;
      if (t > S.src.duration) break;
      const left = (s / view.secs) * 100;
      if (left > 98.5) continue;
      html += `<span style="left:${left}%">${fmtClock(wallAt(t))}</span>`;
    }
    rv.tax.innerHTML = html;
  }
  const ps = pageStart();
  el.pos.textContent = `${fmtClock(wallAt(ps))}–${fmtClock(wallAt(Math.min(S.src.duration, ps + pageLen())))} · side ${S.page + 1}/${pageCount()}`;
}

function cacheKey(t0, w, h) { return `${S.key}|${t0}|${view.secs}|${w}x${h}|${view.fft}|${view.fmin}|${view.fmax}|${view.denoise}`; }
async function getImage(t0, w, h) {
  const key = cacheKey(t0, w, h);
  if (cache.has(key)) { const v = cache.get(key); cache.delete(key); cache.set(key, v); return v; }
  const src = S.src, sr = src.sampleRate;
  const want = Math.round(view.secs * sr);
  let samples = await src.read(t0, Math.min(src.duration, t0 + view.secs));
  if (samples.length < want) { const p = new Float32Array(want); p.set(samples); samples = p; }
  const opts = { sampleRate: sr, fft: view.fft, cols: w, rows: h, fmin: fRange()[0], fmax: fRange()[1], denoise: view.denoise, dbFloor: -120, dbCeil: -15 };
  let img;
  try {
    if (!pool || pool.failed || !pool.workers.length) throw new Error("no pool");
    img = (await pool.run({ samples, opts }, [samples.buffer])).img;
  } catch (err) {
    if (err.message === "cancelled") throw err;
    img = engine.spectrogram(samples.buffer.byteLength ? samples : await src.read(t0, t0 + view.secs), opts);
  }
  cache.set(key, img);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return img;
}

async function renderPage() {
  if (!S.src) return;
  const token = ++S.token;
  const ps = pageStart();
  el.page.max = String(pageCount() - 1);
  el.page.value = String(S.page);
  S.rows.forEach((rv) => (rv.t0 = ps + rv.r * view.secs));
  relabel();
  drawOverlays();
  pool && pool.clearQueue();
  const jobs = S.rows.map(async (rv) => {
    if (rv.t0 >= S.src.duration) { rv.view.clear(); return; }
    rv.busy.hidden = cache.has(cacheKey(rv.t0, rv.w, rv.h));
    rv.busy.hidden = !rv.busy.hidden ? false : true;
    try {
      const img = await getImage(rv.t0, rv.w, rv.h);
      if (token !== S.token) return;
      rv.view.draw(img, rv.w, rv.h);
    } catch (err) {
      if (err.message !== "cancelled") console.warn(err);
    } finally { if (token === S.token) rv.busy.hidden = true; }
  });
  await Promise.all(jobs);
  if (token !== S.token) return;
  // read ahead: next page
  const next = ps + pageStep();
  for (const rv of S.rows) {
    const t0 = next + rv.r * view.secs;
    if (t0 < S.src.duration) getImage(t0, rv.w, rv.h).catch(() => {});
  }
}

// S.dets holds every raw model hit (low floor); what is shown depends on the filters (toolbar threshold, sound types,
// rules per species, and everything under "Modeller og filtre": geo filter, species list, time of night, hits in a
// row, hits per species, top species only, merging into call events). The result is cached until something changes.
let hiddenNB = 0, hiddenLow = 0, hiddenDate = 0, hiddenOther = "";
let visCache = { key: "", dets: null, out: [] };
let geoState = { key: "", set: null, note: "" };
function visibleDets() {
  const f = filters.get();
  const key = JSON.stringify(f) + "|" + (S.start ? S.start.getTime() : 0) + "|" + geoState.key;
  if (visCache.dets === S.dets && visCache.key === key) return visCache.out;
  const kinds = new Set(f.classes && f.classes.length ? f.classes : ["bird"]);
  const rules = speciesRules(f.perSpecies);
  const t0 = S.start ? S.start.getTime() : 0;
  hiddenNB = 0; hiddenDate = 0;
  const pre = S.dets.filter((d) => {
    if (!kinds.has(d.k || (d.nb ? "other" : "bird"))) { hiddenNB++; return false; }
    const r = rules.size ? rules.get(d.sci ? d.sci.toLowerCase() : speciesKey(d.label)) : null;
    if (r && r.range && !inRange(new Date(t0 + d.t * 1000), r.range)) { hiddenDate++; return false; }
    return true;
  });
  // sound types are chosen above; "only birds" in applyFilters would hide the types the person asked for
  const res = applyFilters(pre, { settings: { ...f, onlyBirds: false }, start: S.start, geoSet: f.geo.on ? geoState.set : null });
  hiddenLow = res.removed.threshold;
  const { threshold, ...rest } = res.removed;
  hiddenOther = removedSummary(rest);
  visCache = { key, dets: S.dets, out: res.kept };
  return res.kept;
}
/** The geo filter's species set for the open recording (async: the geomodel runs in the browser or the engine). */
async function refreshGeoFilter() {
  const f = filters.get();
  const week = S.start ? S.start.toDateString() : "";
  const want = f.geo.on ? JSON.stringify(f.geo) + "|" + week + "|" + (activeModel.get() || "") : "";
  if (want === geoState.key) { if (S.src) { renderDets(); drawOverlays(); } return; }
  if (!want) { geoState = { key: "", set: null, note: "" }; }
  else {
    try {
      const rec = activeModel.get() ? await getModel(activeModel.get()).catch(() => null) : null;
      const g = await computeGeoSet(f, S.start || new Date(), rec);
      // only a real result is kept: "no geomodel yet" must be looked at again once the model has been fetched
      geoState = { key: g.set ? want : "", set: g.set, note: g.note };
    } catch (err) { geoState = { key: "", set: null, note: "Geofilter: " + err.message }; }
  }
  if (S.src) { renderDets(); drawOverlays(); }
}
window.addEventListener("nattraek:filters", () => refreshGeoFilter());
window.addEventListener("storage", (e) => { if (e.key === "nattraek.filters") refreshGeoFilter(); });
function drawOverlays() {
  if (!S.src) return;
  const focus = $("[data-det-focus]").value;
  const vis = visibleDets().filter((d) => !focus || d.label === focus);
  for (const rv of S.rows) {
    const t0 = rv.t0, t1 = t0 + view.secs;
    let html = "";
    for (const d of vis) {
      if (d.t + d.dur <= t0 || d.t >= t1) continue;
      const l = Math.max(0, (d.t - t0) / view.secs) * 100, r = Math.min(1, (d.t + d.dur - t0) / view.secs) * 100;
      // the arrow in the top right corner sends the detection to the entry panel (same as "Brug" in the list)
      html += `<span class="mk-det" style="left:${l}%;width:${r - l}%"><b>${esc(d.label)} ${Math.round(d.conf * 100)}%</b><button class="mk-use" type="button" data-det-use data-t="${d.t}" data-dur="${d.dur}" data-label="${esc(d.label)}" title="${esc(d.label)} til indtastning" aria-label="Send ${esc(d.label)} til indtastningen">➜</button></span>`;
    }
    for (const h of S.similar) {
      if (h.t + 3 <= t0 || h.t >= t1) continue;
      const l = Math.max(0, (h.t - t0) / view.secs) * 100, r = Math.min(1, (h.t + 3 - t0) / view.secs) * 100;
      html += `<span class="mk-sim" style="left:${l}%;width:${r - l}%"><b>${Math.round(h.sim * 100)}%</b></span>`;
    }
    for (const e of S.entries) {
      if (e.t < t0 || e.t >= t1) continue;
      html += `<span class="mk-entry" style="left:${((e.t - t0) / view.secs) * 100}%"><b>${esc(e.sp)} ×${e.calls}${e.birds ? " · " + e.birds + " f" : ""}</b></span>`;
    }
    if (S.sel && S.sel.t1 > t0 && S.sel.t0 < t1) {
      const l = Math.max(0, (S.sel.t0 - t0) / view.secs) * 100, r = Math.min(1, (S.sel.t1 - t0) / view.secs) * 100;
      html += `<span class="mk-sel" style="left:${l}%;width:${r - l}%;top:0;height:100%"></span>`;
    }
    if (S.cursor != null && S.cursor >= t0 && S.cursor < t1) html += `<span class="mk-cursor" style="left:${((S.cursor - t0) / view.secs) * 100}%"></span>`;
    rv.ov.innerHTML = html;
    rv.ov.appendChild(rv.play);
  }
}

// the arrow on a detection box: put the species in the entry panel, at the detection
function useDetection(t, dur, label) {
  goTo(t + Math.min(0.5, dur / 2));
  el.sp.value = label; el.calls.value = "1"; el.calls.focus(); el.calls.select();
}
el.rows.addEventListener("pointerdown", (e) => { if (e.target.closest("[data-det-use]")) e.stopPropagation(); }, true);
el.rows.addEventListener("click", (e) => {
  const b = e.target.closest("[data-det-use]");
  if (!b) return;
  e.stopPropagation();
  useDetection(+b.dataset.t, +b.dataset.dur, b.dataset.label);
});

// ---------------------------------------------------------------- navigation
function goPage(p) {
  p = Math.max(0, Math.min(pageCount() - 1, p));
  if (p === S.page) return;
  S.page = p;
  renderPage();
  updateClock();
  persistSoon();
}
function goTo(t) {
  S.page = Math.max(0, Math.min(pageCount() - 1, Math.floor(t / pageStep())));
  S.cursor = t;
  renderPage();
  updateClock();
  persistSoon();
}
function setCursor(t) {
  if (!S.src) return;
  S.cursor = Math.max(0, Math.min(S.src.duration, t));
  if (S.playing) stopPlay();
  drawOverlays();
  updateClock();
  persistSoon();
}
$("[data-prev]").addEventListener("click", () => goPage(S.page - 1));
$("[data-next]").addEventListener("click", () => goPage(S.page + 1));
el.page.addEventListener("input", () => goPage(+el.page.value));
el.goto.addEventListener("change", () => {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(el.goto.value);
  if (!m || !S.src) return;
  let d = new Date(S.start.getFullYear(), S.start.getMonth(), S.start.getDate(), +m[1], +m[2], +(m[3] || 0));
  if (d < S.start) d = new Date(d.getTime() + 86400e3);
  const t = (d - S.start) / 1000;
  if (t > S.src.duration) { toast("Det klokkeslæt ligger efter optagelsens slutning"); return; }
  goTo(t);
});

function updateClock() {
  if (!S.src) return;
  const t = nowT();
  el.wall.textContent = fmtClock(wallAt(t));
  el.off.textContent = `${fmtDate(wallAt(t))} · i filen ${fmtOffset(t)}`;
}

// ---------------------------------------------------------------- playback
let actx = null, node = null, playInfo = null, raf = 0;
async function play(from, to, sel) {
  if (!S.src) return;
  stopPlay();
  const t0 = from ?? S.cursor ?? pageStart();
  let t1 = to ?? Math.min(S.src.duration, Math.max(pageStart() + pageLen(), t0 + 2));
  if (t1 - t0 > 120) t1 = t0 + 120;
  let samples = await S.src.read(t0, t1);
  if (!samples.length) return;
  if (sel && view.bandAudio && engine) { samples = engine.bandFilter(samples.slice(), S.src.sampleRate, sel.f0 > 20 ? sel.f0 : 0, sel.f1 < nyquist() * 0.97 ? sel.f1 : 0); }
  else if (view.bandAudio && engine) { const [lo, hi] = fRange(); samples = engine.bandFilter(samples.slice(), S.src.sampleRate, lo > 0 ? lo : 0, hi < nyquist() * 0.97 ? hi : 0); }
  actx = actx || new (window.AudioContext || window.webkitAudioContext)();
  await actx.resume();
  const buf = actx.createBuffer(1, samples.length, S.src.sampleRate);
  buf.copyToChannel(samples, 0);
  const pk = engine ? engine.peak(samples) : 1;
  const g = actx.createGain();
  g.gain.value = Math.min(30, 0.6 / Math.max(pk, 1e-4));
  node = actx.createBufferSource();
  node.buffer = buf;
  node.connect(g).connect(actx.destination);
  node.onended = () => { if (playInfo && playInfo.node === node) stopPlay(); };
  node.start();
  playInfo = { t0, t1, at: actx.currentTime, node };
  S.playing = true; S.playT = t0;
  el.play.querySelector("span").textContent = "Stop";
  el.play.setAttribute("aria-label", "Stop afspilningen (mellemrum)");
  const tick = () => {
    if (!S.playing) return;
    S.playT = playInfo.t0 + (actx.currentTime - playInfo.at);
    if (S.playT >= pageStart() + pageLen() && S.playT < playInfo.t1) goPage(S.page + 1);
    for (const rv of S.rows) {
      const inRow = S.playT >= rv.t0 && S.playT < rv.t0 + view.secs;
      rv.play.hidden = !inRow;
      if (inRow) rv.play.style.left = `${((S.playT - rv.t0) / view.secs) * 100}%`;
    }
    updateClock();
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
}
function stopPlay() {
  cancelAnimationFrame(raf);
  if (node) { try { node.stop(); } catch { /* already stopped */ } }
  if (S.playing && playInfo) S.cursor = Math.min(S.playT, S.src ? S.src.duration : S.playT);
  node = null; playInfo = null; S.playing = false;
  S.rows.forEach((rv) => (rv.play.hidden = true));
  el.play.querySelector("span").textContent = "Afspil";
  el.play.setAttribute("aria-label", "Afspil fra markøren (mellemrum)");
  drawOverlays();
  updateClock();
}
el.play.addEventListener("click", () => (S.playing ? stopPlay() : play()));

// ---------------------------------------------------------------- manual entry
function fillSpecies(extra = []) {
  const all = Array.from(new Set([...SPECIES, ...extra]));
  $("[data-species-list]").innerHTML = all.map((s) => `<option value="${esc(s)}">`).join("");
}
function renderRecent() {
  const rec = store.get(RECENT_KEY, []);
  el.recent.innerHTML = rec.slice(0, 8).map((s) => `<button type="button" data-pick="${esc(s)}">${esc(s)}</button>`).join("");
}
el.recent.addEventListener("click", (e) => {
  const b = e.target.closest("[data-pick]");
  if (!b) return;
  el.sp.value = b.dataset.pick;
  el.sp.classList.remove("is-bad");
  el.calls.focus(); el.calls.select();
});
$$("[data-step]").forEach((b) => b.addEventListener("click", () => {
  const [field, d] = b.dataset.step.split(":");
  const inp = field === "calls" ? el.calls : el.birds;
  const min = field === "calls" ? 1 : 0;
  inp.value = String(Math.max(min, (parseInt(inp.value, 10) || 0) + +d));
}));
el.form.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!S.src) { toast("Åbn en optagelse først"); return; }
  const sp = el.sp.value.trim();
  if (!sp) { el.sp.classList.add("is-bad"); el.sp.focus(); toast("Skriv hvilken art du hørte"); return; }
  el.sp.classList.remove("is-bad");
  const t = Math.round(nowT() * 100) / 100;
  const entry = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), t, sp,
    calls: Math.max(1, parseInt(el.calls.value, 10) || 1),
    birds: Math.max(0, parseInt(el.birds.value, 10) || 0),
    note: el.note.value.trim(), saved: new Date().toISOString(),
  };
  S.entries.push(entry);
  S.entries.sort((a, b) => a.t - b.t);
  const rec = [sp, ...store.get(RECENT_KEY, []).filter((x) => x !== sp)].slice(0, 12);
  store.set(RECENT_KEY, rec);
  renderRecent();
  persist();
  renderEntries(entry.id);
  drawOverlays();
  refreshTotals();
  el.calls.value = "1"; el.birds.value = ""; el.note.value = "";
  el.sp.focus(); el.sp.select();
  toast(`Gemt: ${sp} ×${entry.calls} kl. ${fmtClock(wallAt(t))}`);
});
el.sp.addEventListener("input", () => el.sp.classList.remove("is-bad"));

function renderEntries(flashId) {
  const list = S.entries;
  el.entries.innerHTML = list.length
    ? list.map((e) => `<div class="ent${e.id === flashId ? " is-new" : ""}" data-id="${e.id}" title="Gå til ${fmtClock(wallAt(e.t))}">
        <span class="t">${fmtClock(wallAt(e.t))}</span>
        <span class="sp">${esc(e.sp)}${e.note ? `<small>${esc(e.note)}</small>` : ""}</span>
        <span class="n">${e.calls} k${e.birds ? ` · ${e.birds} f` : ""}</span>
        <button class="del" type="button" aria-label="Slet ${esc(e.sp)} kl. ${fmtClock(wallAt(e.t))}" data-del="${e.id}">×</button>
      </div>`).join("")
    : `<div class="entry-empty">Ingen indtastninger endnu. Klik i spektrogrammet for at sætte markøren, skriv arten og tryk <kbd>Enter</kbd>.</div>`;
  $("[data-sum-n]").textContent = list.length;
  $("[data-sum-calls]").textContent = list.reduce((a, e) => a + e.calls, 0);
  $("[data-sum-birds]").textContent = list.reduce((a, e) => a + (e.birds || 0), 0);
  if (flashId) { const n = el.entries.querySelector(`[data-id="${flashId}"]`); n && n.scrollIntoView({ block: "nearest" }); }
}
el.entries.addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    const gone = S.entries.find((x) => x.id === del.dataset.del);
    S.entries = S.entries.filter((x) => x.id !== del.dataset.del);
    persist(); renderEntries(); drawOverlays(); refreshTotals();
    if (gone) toast(`Slettet: ${gone.sp} kl. ${fmtClock(wallAt(gone.t))}`);
    return;
  }
  const row = e.target.closest("[data-id]");
  if (row) { const en = S.entries.find((x) => x.id === row.dataset.id); en && goTo(en.t); }
});

// ---------------------------------------------------------------- tabs, totals
/** A small text question in the page (window.prompt does not show in the desktop app's web view). */
function askText(title, label, value) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "mode-dlg";
    dlg.setAttribute("aria-labelledby", "ask-h");
    dlg.innerHTML = `<form method="dialog"><h2 id="ask-h">${esc(title)}</h2>
      <label class="start-l">${esc(label)} <input class="input" maxlength="60" required data-ask-in></label>
      <div class="mode-foot"><button class="btn btn-sm" type="button" data-ask-cancel>Annullér</button> <button class="btn btn-sm btn-primary" value="ok">OK</button></div></form>`;
    document.body.appendChild(dlg);
    const inp = $("[data-ask-in]", dlg);
    inp.value = value || "";
    let val = null;
    dlg.addEventListener("submit", () => { val = inp.value; });
    $("[data-ask-cancel]", dlg).addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", () => { dlg.remove(); resolve(val); });
    dlg.showModal();
    inp.focus(); inp.select();
  });
}
async function fillProjects() {
  const sel = $("[data-project]"), list = await listProjects();
  sel.innerHTML = list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  sel.value = activeProject();
}
$("[data-project]").addEventListener("change", (e) => { if (S.src) persist(); setActiveProject(e.target.value); if (S.src) persist(); toast("Projekt: " + e.target.selectedOptions[0].textContent); });
$("[data-project-new]").addEventListener("click", async () => {
  const name = await askText("Nyt projekt", "Navn på projektet (fx Ringsted 2026)", "");
  if (!name || !name.trim()) return;
  const p = await createProject(name); await fillProjects(); setActiveProject(p.id); $("[data-project]").value = p.id; toast("Projekt oprettet: " + p.name);
});
$("[data-project-rename]").addEventListener("click", async () => {
  const sel = $("[data-project]"), cur = sel.selectedOptions[0];
  const name = await askText("Omdøb projekt", "Nyt navn til projektet", cur ? cur.textContent : "");
  if (!name || !name.trim()) return;
  await renameProject(sel.value, name); await fillProjects(); statsView && statsView.refresh();
});
fillProjects();
function selectTab(name) {
  if (name === "stat" && !statsView) statsView = mountStats($('[data-panel="stat"]'));
  $$("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== name));
  if (name === "tot") refreshTotals(true);
  if (name === "cust") renderCustom();
  if (name === "keys") hotkeys.render($('[data-panel="keys"]'));
}
$$("[data-tab]").forEach((b) => b.addEventListener("click", () => { selectTab(b.dataset.tab); if (!drawerOpen) setDrawer(true); }));
$("[data-open-totals]").addEventListener("click", () => { selectTab("tot"); setDrawer(true); $(".bottom").scrollIntoView({ block: "nearest", behavior: "smooth" }); });
function setDrawer(open) {
  const anchor = S.src ? pageStart() : 0;
  drawerOpen = open;
  store.set(DRAWER_KEY, open);
  const d = $("[data-drawer]"), b = $("[data-drawer-toggle]");
  d.classList.toggle("is-open", open);
  b.setAttribute("aria-expanded", String(open));
  b.firstElementChild.textContent = open ? "▼" : "▲";
  $("[data-drawer-label]").textContent = open ? "Skjul" : "Vis";
  b.title = open ? "Fold panelet ned og vis alle spektrogramrækker" : "Fold panelet op (fund, totaler, statistik)";
  if (S.src && renderer) { S.page = Math.min(pageCount() - 1, Math.floor(anchor / pageStep())); buildRows(); renderPage(); drawOverlays(); updateClock(); }
}
$("[data-drawer-toggle]").addEventListener("click", () => setDrawer(!drawerOpen));
setDrawer(drawerOpen);
// a species in the list on the left: only its detections on the right and in the spectrograms
$("[data-det-species]").addEventListener("click", (e) => {
  const b = e.target.closest("[data-det-sp]");
  if (!b) return;
  $("[data-det-focus]").value = b.dataset.detSp;
  renderDets(); drawOverlays();
});
function refreshTotals(force) {
  const host = $('[data-panel="tot"]');
  if (host.hidden && !force) return;
  const getRecs = () => {
    if (!S.src) return [];
    const out = [{ start: S.start, entries: S.entries, name: S.src.name }];
    for (const it of S.files) {
      if (!it.key || it.key === S.key) continue;
      const d = store.get("nattraek.rec." + it.key, null);
      if (d && d.entries && d.entries.length) out.push({ start: new Date(d.start), entries: d.entries, name: d.name });
    }
    return out;
  };
  if (!totals) totals = mountTotals(host, getRecs); else totals.refresh();
}

// ---------------------------------------------------------------- model detections
let VIS = [], EMPTY_TXT = "";
function renderDets() {
  const all = visibleDets();
  const fsel = $("[data-det-focus]");
  if (fsel.value && !all.some((d) => d.label === fsel.value)) fsel.value = "";
  const focus = fsel.value;
  // left: every species with its number of detections and best score; a click shows only that species on the right
  const groups = new Map();
  for (const d of all) { const g = groups.get(d.label) || { n: 0, best: 0 }; g.n++; g.best = Math.max(g.best, d.conf); groups.set(d.label, g); }
  const side = $("[data-det-species]");
  side.hidden = all.length === 0;
  side.innerHTML = `<button type="button" class="det-sp${focus ? "" : " is-on"}" data-det-sp="" aria-pressed="${!focus}"><span>Alle arter</span><b>${all.length}</b></button>`
    + [...groups].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0], "da"))
      .map(([name, g]) => `<button type="button" class="det-sp${name === focus ? " is-on" : ""}" data-det-sp="${esc(name)}" aria-pressed="${name === focus}" title="Højeste sikkerhed ${Math.round(g.best * 100)} %"><span>${esc(name)}</span><b>${g.n}</b></button>`).join("");
  const vis = focus ? all.filter((d) => d.label === focus) : all;
  VIS = vis;
  el.detCount.textContent = S.dets.length ? `(${all.length})` : "";
  el.detEmpty.hidden = vis.length > 0;
  if (!EMPTY_TXT) EMPTY_TXT = el.detEmpty.innerHTML;
  el.detEmpty.innerHTML = S.dets.length && !vis.length ? `Ingen fugle over ${Math.round(filters.get().threshold * 100)} %. Sænk sikkerheden i værktøjslinjen.` : EMPTY_TXT;
  el.detTable.hidden = vis.length === 0;
  const multi = new Set(vis.map((d) => d.m)).size > 1;
  $("[data-col-model]").hidden = !multi;
  const names = [...groups.keys()].sort((a, b) => a.localeCompare(b, "da"));
  fsel.innerHTML = `<option value="">Alle fund (${names.length} arter)</option>` + names.map((n) => `<option value="${esc(n)}"${n === focus ? " selected" : ""}>${esc(n)}</option>`).join("");
  $("[data-det-export]").hidden = vis.length === 0;
  el.detHidden.textContent = S.dets.length ? `${hiddenLow} under tærsklen, ${hiddenNB} af skjulte lydtyper${hiddenDate ? ", " + hiddenDate + " uden for artens datointerval" : ""}${hiddenOther ? ", " + hiddenOther : ""} er skjult.${geoState.note ? " " + geoState.note + "." : ""}` : "";
  const rows = vis.slice(0, 1500).map((d, i) => `<tr data-t="${d.t}">
      <td class="mono">${fmtClock(wallAt(d.t))}</td><td>${esc(d.label)}${d.n > 1 ? ` <span class="muted small" title="${d.n} lydstykker i træk lagt sammen til én hændelse">×${d.n}</span>` : ""}</td>
      <td><span class="conf"><i style="width:${Math.round(d.conf * 100)}%"></i></span>${Math.round(d.conf * 100)}%</td>${multi ? `<td class="muted">${esc(d.m || "")}</td>` : ""}
      <td class="det-acts" data-i="${i}"><button class="btn btn-sm" type="button" data-use="${i}" title="Sæt arten i indtastningen">Brug</button><button class="btn btn-sm btn-icon${d.ok ? " is-on" : ""}" type="button" data-ok title="${d.ok ? "Bekræftet – vises altid" : "Bekræft fundet (vises altid, også under tærsklen)"}" aria-label="Bekræft">✓</button><button class="btn btn-sm btn-icon" type="button" data-fix title="Ret arten" aria-label="Ret arten">✎</button><button class="btn btn-sm btn-icon" type="button" data-del title="Slet fundet" aria-label="Slet fundet">✕</button>${d.sci ? `<a class="btn btn-sm btn-icon" data-xc href="https://xeno-canto.org/explore?query=${encodeURIComponent(d.sci)}" target="_blank" rel="noopener" title="Hør referencekald af ${esc(d.sci)} på xeno-canto">xc</a>` : ""}${isPipit(d) ? `<button class="btn btn-sm" type="button" data-pg title="Åbn fundet i analysevinduet med piberguiden">Piber</button>` : ""}</td></tr>`).join("");
  el.detTable.querySelector("tbody").innerHTML = rows;
}
/** The raw hits behind a shown (maybe merged) detection: same species and model inside its time span. */
function rawOf(d) {
  const key = d.key || (d.sci ? d.sci.toLowerCase() : speciesKey(d.label));
  return S.dets.filter((x) => (x.sci ? x.sci.toLowerCase() : speciesKey(x.label)) === key && (x.m || "") === (d.m || "") && x.t >= d.t - 1e-3 && x.t < d.t + Math.max(d.dur, 0.01));
}
function editDets(d, fn) {
  const hit = new Set(rawOf(d));
  S.dets = S.dets.flatMap((x) => (hit.has(x) ? fn({ ...x }) : [x]));
  renderDets(); drawOverlays(); persist();
}
el.detTable.addEventListener("click", (e) => {
  const cell = e.target.closest("[data-i]");
  const d = cell ? VIS[+cell.dataset.i] : null;
  if (d && e.target.closest("[data-xc]")) {
    if (isNative()) { e.preventDefault(); openUrl(e.target.closest("[data-xc]").href).catch(() => {}); }
    return;
  }
  if (d && e.target.closest("[data-pg]")) {
    // the detection's stretch (at least 1 s) as the marking, then the analysis window with the pipit guide
    goTo(d.t);
    setSelection(fullSel(d.t, Math.min(S.src.duration, d.t + Math.max(1, d.dur || 0))));
    openSelection({ guide: true });
    return;
  }
  if (d && e.target.closest("[data-ok]")) { editDets(d, (x) => [{ ...x, ok: !d.ok }]); return; }
  if (d && e.target.closest("[data-del]")) { editDets(d, () => []); toast(`${d.label} kl. ${fmtClock(wallAt(d.t))} er slettet`); return; }
  if (d && e.target.closest("[data-fix]")) {
    const td = cell.parentElement.children[1];
    td.innerHTML = `<input class="input input-sm" list="species-list" value="${esc(d.label)}" aria-label="Ny art" style="width:12em">`;
    const inp = td.querySelector("input");
    inp.focus(); inp.select();
    const done = (save) => {
      const name = inp.value.trim();
      if (!save || !name || name === d.label) { renderDets(); return; }
      const sci = sciFor(name) || (/^[A-Z][a-z]+ [a-z-]+$/.test(name) ? name : "");
      // a corrected hit is a bird the person has checked: it is shown whatever the model thought
      editDets(d, (x) => [{ ...x, label: name, sci, nb: false, k: "bird", ok: true, was: x.was || x.label }]);
      toast(`Rettet til ${name}`);
    };
    inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(true); if (ev.key === "Escape") done(false); ev.stopPropagation(); });
    inp.addEventListener("blur", () => done(true), { once: true });
    return;
  }
  const use = e.target.closest("[data-use]");
  const tr = e.target.closest("[data-t]");
  if (use) {
    const d = VIS[+use.dataset.use];
    useDetection(d.t, d.dur, d.label);
    return;
  }
  if (tr) goTo(+tr.dataset.t);
});

// which sound types are shown (birds, frogs, insects, …): the models tag every class; the choice is a filter
const kindsSel = $("[data-kinds]");
function fillKinds() {
  const on = new Set(filters.get().classes || ["bird"]);
  kindsSel.querySelector(".kinds-list").innerHTML = KINDS.map(([id, name]) => `<label class="check"><input type="checkbox" value="${id}"${on.has(id) ? " checked" : ""}> ${esc(name)}</label>`).join("");
  const names = KINDS.filter(([id]) => on.has(id)).map(([, n]) => n.replace(/\s*\(.*\)$/, ""));
  kindsSel.querySelector("summary span").textContent = names.length === KINDS.length ? "Alle" : names.length > 2 ? `${names.length} typer` : names.join(" + ") || "Ingen";
}
kindsSel.addEventListener("change", () => {
  const classes = [...kindsSel.querySelectorAll("input:checked")].map((i) => i.value);
  filters.update({ classes: classes.length ? classes : ["bird"] });
  fillKinds();
  if (S.src) { renderDets(); drawOverlays(); }
});
window.addEventListener("nattraek:filters", fillKinds);
fillKinds();

// choose one or several models; hits from all of them end up in one list (tagged with the model)
const MSEL = "nattraek.models.sel";
const msel = $("[data-models-sel]");
async function fillModelSel() {
  if (!msel) return;   // the picker left the toolbar; the choice made earlier (or the active model) still applies
  const all = (await listModels()).filter((m) => m.kind === "classifier" && m.supported);
  const act = activeModel.get();
  let chosen = store.get(MSEL, []).filter((n) => all.some((m) => m.name === n));
  if (!chosen.length && act) chosen = [act];
  msel.querySelector(".kinds-list").innerHTML = all.length ? all.map((m) => `<label class="check"><input type="checkbox" value="${esc(m.name)}"${chosen.includes(m.name) ? " checked" : ""}> ${esc(m.name)}</label>`).join("") : '<span class="muted small">Ingen modeller hentet endnu – tryk Find fugle, så hentes standardmodellen.</span>';
  msel.querySelector("summary span").textContent = chosen.length > 1 ? `${chosen.length} valgt` : chosen[0] ? chosen[0].replace(/\s*\(.*\)\s*$/, "").slice(0, 22) : "automatisk";
}
if (msel) msel.addEventListener("change", () => { store.set(MSEL, [...msel.querySelectorAll("input:checked")].map((i) => i.value)); fillModelSel(); });
fillModelSel();
async function chosenModels() {
  const names = store.get(MSEL, []);
  const recs = [];
  for (const n of names) { const r = await getModel(n).catch(() => null); if (r && r.supported) recs.push(r); }
  return recs;
}
$("[data-analyse]").addEventListener("click", async () => {
  if (!S.src || analysisCtl) return;
  const first = await prepareModel();
  if (!first) return;
  const extra = await chosenModels();
  const recs = extra.length ? extra : [first];
  fillModelSel();
  analysisCtl = new AbortController();
  for (let i = 0; i < recs.length && !analysisCtl.signal.aborted; i++) {
    const rec = recs[i];
    if (!rec.labels || !rec.labels.length) { toast(`${rec.name} mangler labels og springes over`, 4000); continue; }
    await runAnalysis(rec, recs.length > 1 ? `Model ${i + 1}/${recs.length} (${rec.name}) · ` : "");
  }
  analysisCtl = null; el.cancel.hidden = true; setTimeout(() => (el.prog.hidden = true), 2500);
});
async function prepareModel() {
  analysisCtl = new AbortController();
  el.prog.hidden = false; el.cancel.hidden = true;
  let rec = null;
  try {
    rec = await ensureModel((t) => { el.progText.textContent = t; });   // fetched from the server the first time
  } catch (err) { toast("Kunne ikke hente modellen: " + err.message, 6000); }
  analysisCtl = null;
  if (rec) refreshGeoFilter();   // the geomodel may have come with the model just now
  if (!rec) {
    el.prog.hidden = true;
    toast("Der er ingen model på serveren – tilføj en under Modeller", 5000);
    return null;
  }
  if (rec.labels && rec.labels.length) fillSpecies(rec.labels.map(labelName));
  return rec;
}
/** Analyse the open recording. `label` prefixes the progress text (e.g. "Fil 2/9 · "). */
async function runAnalysis(rec, label = "", signal) {
  const own = !analysisCtl;
  if (own) analysisCtl = new AbortController();
  el.prog.hidden = false; el.cancel.hidden = false;
  el.progText.textContent = `${label}Starter ${rec.name} …`;
  selectTab("det");
  const t0 = performance.now();
  let lastDraw = 0, ok = false;
  const others = S.dets.filter((d) => d.m && d.m !== rec.name);   // keep hits from other models
  try {
    const res = await analyse(S.src, rec, {
      signal: analysisCtl.signal,
      onStatus: (t) => { el.progText.textContent = label + t; },
      onProgress: (f, dets) => {
        el.prog.firstElementChild.style.width = `${(f * 100).toFixed(1)}%`;
        const secs = (performance.now() - t0) / 1000;
        el.progText.textContent = `${label}${Math.round(f * 100)}% · ${dets.length} fund · ${(f * S.src.duration / Math.max(secs, 0.01)).toFixed(0)}× realtid`;
        if (performance.now() - lastDraw > 800) { S.dets = others.concat(dets); renderDets(); drawOverlays(); lastDraw = performance.now(); }
      },
    });
    S.dets = others.concat(res.dets).sort((a, b) => a.t - b.t || b.conf - a.conf);
    ok = !analysisCtl.signal.aborted;
    if (res.embeddings && ok) { S.emb = res.embeddings; putEmbeddings({ key: S.key, ...res.embeddings }).catch(() => {}); }
    el.progText.textContent = `${label}Færdig: ${res.dets.length} fund på ${((performance.now() - t0) / 1000).toFixed(1)} s (${res.backend})`;
  } catch (err) {
    el.progText.textContent = "Fejl: " + err.message;
    toast("Analysen stoppede: " + err.message, 5000);
  } finally {
    if (own) { analysisCtl = null; el.cancel.hidden = true; setTimeout(() => (el.prog.hidden = true), 1500); }
    renderDets(); drawOverlays(); persist();
    const it = S.files.find((f) => f.key === S.key); if (it && ok) it.analysed = true;
    renderFiles();
  }
  return ok;
}
$("[data-det-focus]").addEventListener("change", drawOverlays);
$("[data-det-export]").addEventListener("click", (e) => {
  const b = e.target.closest("[data-export]"); if (!b || !S.src) return;
  const f = b.dataset.export, dets = visibleDets();
  if (!dets.length) { toast("Der er ingen viste fund at gemme"); return; }
  const fl = filters.get();
  const g = fl.geo || {};
  download(resultFileName(S.src, f), renderResults(f, S.src.name, dets, { lowHz: fl.lowHz || 0, highHz: fl.highHz || (S.src.sampleRate / 2), start: S.start, duration: S.src.duration, lat: g.lat === "" ? null : g.lat, lon: g.lon === "" ? null : g.lon, place: g.place || "" }), RESULT_FORMATS[f].type);
  toast(`${dets.length} fund gemt som ${RESULT_FORMATS[f].label}`);
});
el.cancel.addEventListener("click", () => analysisCtl && analysisCtl.abort());
// confidence threshold in the toolbar (shared with the filter settings on the models page); the filters event
// re-renders the detections (refreshGeoFilter)
const thrIn = $("[data-thr]"), thrOut = $("[data-thr-out]");
function showThr() { const v = Math.round(filters.get().threshold * 100); thrIn.value = String(v); thrOut.textContent = v + " %"; thrIn.setAttribute("aria-valuetext", v + " procent"); }
showThr();
thrIn.addEventListener("input", () => filters.update({ threshold: +thrIn.value / 100 }));
window.addEventListener("nattraek:filters", showThr);
window.addEventListener("storage", (e) => { if (e.key === "nattraek.filters") showThr(); });

// ---------------------------------------------------------------- settings
$$("[data-set]").forEach((c) => {
  const k = c.dataset.set;
  const apply = () => {
    let v = c.type === "checkbox" ? c.checked : c.type === "range" || k !== "cmap" ? +c.value : c.value;
    if (k === "fmin" || k === "fmax") {
      const nyq = nyquist();
      let lo = k === "fmin" ? v : view.fmin, hi = k === "fmax" ? v : view.fmax;
      if (!Number.isFinite(lo) || lo < 0) lo = 0;
      if (!Number.isFinite(hi) || hi <= 0) hi = 12000;
      hi = Math.min(hi, nyq);
      if (hi - lo < 200) { if (k === "fmin") lo = Math.max(0, hi - 200); else hi = Math.min(nyq, lo + 200); toast("Frekvensområdet skal være mindst 200 Hz bredt"); }
      view.fmin = lo; view.fmax = hi;
      $('[data-set="fmin"]').value = String(lo); $('[data-set="fmax"]').value = String(hi);
      $("[data-freq-preset]").value = "";
      store.set(VIEW_KEY, view);
      if (S.src && renderer) { cache.clear(); drawFreqAxis(); renderPage(); drawOverlays(); }
      return;
    }
    if (view[k] === v) return;
    const anchor = pageStart();
    view[k] = v;
    store.set(VIEW_KEY, view);
    if (!S.src || !renderer) return;
    if (k === "cmap") renderer.setColormap(v);
    else if (k === "gain" || k === "contrast") renderer.setLevels(view.gain, view.contrast);
    else if (k === "bandAudio") toast(v ? "Lyden filtreres nu til det viste frekvensområde (afspilning og eksport)" : "Lyden afspilles uden filter");
    else if (k === "rows" || k === "secs" || k === "overlap") { S.page = Math.min(pageCount() - 1, Math.floor(anchor / pageStep())); buildRows(); renderPage(); updateClock(); }
    else { cache.clear(); drawFreqAxis(); renderPage(); }
  };
  c.addEventListener(c.type === "range" && (k === "gain" || k === "contrast") ? "input" : "change", apply);
});
// "Visning": appearance presets set brightness, contrast and noise filter together (colours and frequencies stay)
const VIEW_PRESETS = {
  standard: { gain: 0, contrast: 1.3, denoise: 0.6 },
  weak: { gain: 0.12, contrast: 1.8, denoise: 0.7 },
  noisy: { gain: -0.05, contrast: 1.6, denoise: 0.85 },
  raw: { gain: 0, contrast: 1, denoise: 0 },
};
$$("[data-view-preset]").forEach((b) => b.addEventListener("click", () => {
  const p = VIEW_PRESETS[b.dataset.viewPreset];
  for (const [k, v] of Object.entries(p)) {
    const c = $(`[data-set="${k}"]`);
    c.value = String(v);
    c.dispatchEvent(new Event(k === "denoise" ? "change" : "input"));
  }
  toast(`Visning: ${b.textContent}`);
}));
// the popup closes when the person clicks or presses Esc outside it
const viewPop = $("[data-view-pop]");
document.addEventListener("pointerdown", (e) => { if (viewPop.open && !viewPop.contains(e.target)) viewPop.open = false; });
viewPop.addEventListener("keydown", (e) => { if (e.key === "Escape") { viewPop.open = false; viewPop.querySelector("summary").focus(); } });
$("[data-freq-preset]").addEventListener("change", (e) => {
  const m = /^(\d+)-(\d+)$/.exec(e.target.value);
  if (!m) return;
  const hi = Math.min(+m[2], nyquist());
  view.fmin = +m[1]; view.fmax = hi;
  $('[data-set="fmin"]').value = String(view.fmin); $('[data-set="fmax"]').value = String(view.fmax);
  store.set(VIEW_KEY, view);
  if (S.src && renderer) { cache.clear(); drawFreqAxis(); renderPage(); drawOverlays(); }
  toast(`Viser ${view.fmin}–${view.fmax} Hz`);
});

// ---------------------------------------------------------------- files
const AUDIO_RX = /audio|wav|flac|mp3|ogg|opus|m4a|aac/i;
const natural = new Intl.Collator("da", { numeric: true, sensitivity: "base" });
/** Ask how several files should be shown: back to back as one recording, or one at a time. */
function askMode(list) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "mode-dlg";
    dlg.setAttribute("aria-labelledby", "mode-h");
    dlg.innerHTML = `<form method="dialog">
      <h2 id="mode-h">${list.length} lydfiler valgt</h2>
      <p class="muted">Filerne er sorteret efter navn. Hvordan vil du åbne dem?</p>
      <ol class="mode-files">${list.slice(0, 8).map((f) => `<li>${esc(f.name)}</li>`).join("")}${list.length > 8 ? `<li>… og ${list.length - 8} flere</li>` : ""}</ol>
      <div class="mode-choices">
        <button class="mode-choice" value="concat" autofocus><b>Læg i forlængelse af hinanden</b><span>Én sammenhængende optagelse. Spektrogram, markeringer og analyse går på tværs af filerne.</span></button>
        <button class="mode-choice" value="single"><b>Vis dem individuelt</b><span>Én fil ad gangen med en liste, hvor du skifter. Du kan køre analysen på alle.</span></button>
      </div>
      <div class="mode-foot"><button class="btn btn-sm" value="cancel">Annullér</button></div>
    </form>`;
    document.body.appendChild(dlg);
    let val = "cancel";
    dlg.addEventListener("click", (e) => { const b = e.target.closest("button[value]"); if (b) val = b.value; });
    dlg.addEventListener("close", () => { dlg.remove(); resolve(val); });
    dlg.showModal();
  });
}
async function openConcat(files) {
  if (S.src) persist();
  const srcs = [];
  try {
    for (let i = 0; i < files.length; i++) {
      toast(`Åbner fil ${i + 1}/${files.length}: ${files[i].name} …`, 20000);
      srcs.push(await openAudio(files[i], (m) => toast(m, 20000)));
    }
  } catch (err) { toast("Kunne ikke åbne filerne: " + err.message, 7000); return; }
  S.files = []; S.cur = -1;
  S.concat = srcs.length > 1;
  await openSource(new ConcatSource(srcs), true);
  renderFiles();
  toast(`${srcs.length} filer lagt i forlængelse (${fmtDuration(S.src.duration)})`);
}
/** Add files; with several, a popup lets the user choose between one long recording and individual files. */
async function addFiles(list) {
  const fresh = Array.from(list || []).filter((f) => AUDIO_RX.test(f.type + f.name)).sort((a, b) => natural.compare(a.name, b.name));
  if (!fresh.length) { toast("Det ligner ikke lydfiler"); return; }
  if (fresh.length > 1) {
    const mode = await askMode(fresh);
    if (mode === "cancel") return;
    if (mode === "concat") { await openConcat(fresh); return; }
  }
  S.concat = false;
  const known = new Set(S.files.map((f) => f.name + "|" + f.file.size));
  const add = fresh.filter((f) => !known.has(f.name + "|" + f.size)).map((file) => ({ file, name: file.name, src: null, key: null, dur: null, analysed: false, err: "" }));
  if (!add.length) { toast("Filerne er allerede på listen"); return; }
  S.files.push(...add);
  S.files.sort((a, b) => natural.compare(a.name, b.name));
  const cur = S.cur >= 0 ? S.files.find((f) => f.key === S.key) : null;
  S.cur = cur ? S.files.indexOf(cur) : -1;
  await openFileAt(Math.min(...add.map((f) => S.files.indexOf(f))));
}
async function openFileAt(i) {
  const it = S.files[i];
  if (!it) return false;
  if (S.src) persist();
  try {
    toast(`Åbner ${it.name} …`, 10000);
    if (!it.src) { it.src = await openAudio(it.file, (m) => toast(m, 20000)); if (it.file.nativeId) it.src.nativeId = it.file.nativeId; }
    for (const o of S.files) if (o !== it && o.src && o.src.kind === "memory") o.src = null;   // free decoded audio of other files
    S.cur = i; S.concat = false;
    await openSource(it.src, true);
    it.key = S.key; it.dur = it.src.duration; it.err = "";
    const saved = store.get(recKey(), null);
    it.analysed = !!(saved && saved.dets && saved.dets.length);
    renderFiles();
    openedToast(it.name);
    return true;
  } catch (err) {
    it.err = err.message; renderFiles();
    toast(`Kunne ikke åbne ${it.name}: ${err.message}`, 7000);
    return false;
  }
}
const fl = { box: $("[data-files]"), list: $("[data-files-list]"), title: $("[data-files-title]") };
function fileStats(it) {
  const d = it.key ? store.get("nattraek.rec." + it.key, null) : null;
  const thr = filters.get().threshold;
  const birds = d && d.dets ? d.dets.filter((x) => !x.nb && x.conf >= thr).length : 0;
  return { birds, entries: d && d.entries ? d.entries.length : 0 };
}
function renderFiles() {
  const concat = S.concat && S.src && S.src.parts;
  for (const sel of ["[data-file-prev]", "[data-file-next]", "[data-analyse-all]"]) $(sel).hidden = !!concat;
  fl.box.hidden = concat ? false : S.files.length < 2;
  if (concat) {
    fl.title.textContent = `Sammenlagt optagelse (${S.src.parts.length} filer, ${fmtDuration(S.src.duration)})`;
    fl.list.innerHTML = S.src.parts.map((p, i) => `<li><button type="button" class="file-item" data-part="${p.offset}" title="${esc(p.src.name)}"><span class="fn">${i + 1}. ${esc(p.src.name)}</span><span class="fi">starter ${fmtClock(wallAt(p.offset))} · ${fmtDuration(p.duration)}</span></button></li>`).join("");
    return;
  }
  if (S.files.length < 2) return;
  fl.title.textContent = `Filer (${S.files.length})`;
  fl.list.innerHTML = S.files.map((it, i) => {
    const st = fileStats(it);
    const info = it.err ? `<span class="bad">fejl</span>` : [it.dur != null ? fmtDuration(it.dur) : "", it.analysed ? `${st.birds} fugle` : "", st.entries ? `${st.entries} indtastet` : ""].filter(Boolean).join(" · ");
    return `<li><button type="button" class="file-item${i === S.cur ? " is-cur" : ""}" data-file="${i}"${i === S.cur ? ' aria-current="true"' : ""} title="${esc(it.name)}"><span class="fn">${esc(it.name)}</span><span class="fi">${info || "ikke åbnet"}</span></button></li>`;
  }).join("");
}
fl.list.addEventListener("click", (e) => {
  const part = e.target.closest("[data-part]");
  if (part) { goTo(+part.dataset.part); return; } const b = e.target.closest("[data-file]"); if (b && !analysisCtl) openFileAt(+b.dataset.file); });
$("[data-file-prev]").addEventListener("click", () => { if (S.cur > 0 && !analysisCtl) openFileAt(S.cur - 1); });
$("[data-file-next]").addEventListener("click", () => { if (S.cur < S.files.length - 1 && !analysisCtl) openFileAt(S.cur + 1); });
$("[data-files-clear]").addEventListener("click", () => { if (analysisCtl) return; if (S.concat) { fl.box.hidden = true; return; } S.files = S.files.filter((f) => f.key === S.key); S.cur = S.files.length ? 0 : -1; renderFiles(); toast("Listen er lukket – den åbne fil beholdes"); });
$("[data-analyse-all]").addEventListener("click", async () => {
  if (analysisCtl || S.files.length < 1) return;
  const rec = await prepareModel();
  if (!rec) return;
  analysisCtl = new AbortController();
  const total = S.files.length;
  let done = 0, skipped = 0;
  for (let i = 0; i < total && !analysisCtl.signal.aborted; i++) {
    const it = S.files[i];
    if (it.analysed && it.key) { skipped++; continue; }   // keep earlier results
    if (i !== S.cur && !(await openFileAt(i))) continue;
    if (await runAnalysis(rec, `Fil ${i + 1}/${total} · `)) done++;
  }
  const aborted = analysisCtl.signal.aborted;
  analysisCtl = null; el.cancel.hidden = true; setTimeout(() => (el.prog.hidden = true), 2500);
  toast(aborted ? `Stoppet efter ${done} filer` : `Færdig: ${done} filer analyseret${skipped ? `, ${skipped} havde allerede fund` : ""}`, 6000);
});
$("[data-file-in]").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
// desktop app: files come from Rust (dialog, drag-and-drop, command line), so the engine can read them itself
if (isNative()) {
  const fromRust = (infos) => infos && infos.length && addFiles(infos.map((i) => new RemoteFile(i)));
  document.addEventListener("click", async (e) => {
    const lab = e.target.closest('label[for="file-in"]');
    if (!lab) return;
    e.preventDefault();
    try { fromRust(await filesPick(e.shiftKey ? "folder" : "files")); } catch (err) { toast("Kunne ikke åbne filer: " + (err.message || err), 6000); }
  }, true);
  onFiles(fromRust).catch(() => {});
}
$$("[data-demo]").forEach((b) => b.addEventListener("click", () => { if (S.src) persist(); S.cur = -1; S.concat = false; S.files = []; openSource(new DemoSource()).then(renderFiles); }));
const dropTarget = document.body;
dropTarget.addEventListener("dragover", (e) => { e.preventDefault(); $("[data-drop]") && $("[data-drop]").classList.add("is-over"); });
dropTarget.addEventListener("dragleave", () => $("[data-drop]") && $("[data-drop]").classList.remove("is-over"));
dropTarget.addEventListener("drop", (e) => {
  e.preventDefault();
  $("[data-drop]") && $("[data-drop]").classList.remove("is-over");
  addFiles(e.dataTransfer.files);
});

// ---------------------------------------------------------------- keyboard
// ---------------------------------------------------------------- fingerprints: similar sounds + own model
/** A BirdNET-type model that can give fingerprints; downloads the server's one if none is installed. */
async function embeddingModel() {
  if (S.emb) { const r = await getModel(S.emb.model).catch(() => null); if (r) return r; }
  const mine = (await listModels()).find((m) => m.kind === "classifier" && m.supported && m.format === "layers-model" && /birdnet/i.test(m.name));
  if (mine) return mine;
  toast("Henter BirdNET til lydfingeraftryk …", 8000);
  return installFromServer("birdnet-v2.4", (t) => { el.progText.textContent = t; });
}
async function needEmbeddings() {
  if (S.emb) return true;
  if (analysisCtl) { toast("Vent til analysen er færdig"); return false; }
  const rec = await embeddingModel();
  analysisCtl = new AbortController();
  toast("Laver lydfingeraftryk af optagelsen (som en BirdNET-analyse) …", 6000);
  await runAnalysis(rec, "Lydfingeraftryk · ");
  analysisCtl = null; el.cancel.hidden = true; setTimeout(() => (el.prog.hidden = true), 2000);
  return !!S.emb;
}
const simBox = $('[data-panel="sim"]'), custBox = $('[data-panel="cust"]');
let simQuery = null, simMin = 0.7;
async function findSimilar() {
  if (!S.sel || !S.src) { toast("Markér først et lydstykke i spektrogrammet"); return; }
  if (!(await needEmbeddings())) { toast("Kunne ikke lave lydfingeraftryk – er BirdNET (TF.js) hentet?", 5000); return; }
  try {
    const rec = await embeddingModel();
    simQuery = await embedWindow(rec, S.src, (S.sel.t0 + S.sel.t1) / 2);
    simQuery.__at = [S.sel.t0, S.sel.t1];
    runSimilar();
    selectTab("sim");
  } catch (err) { toast("Søgningen mislykkedes: " + err.message, 6000); }
}
function runSimilar() {
  if (!simQuery || !S.emb) return;
  S.similar = searchSimilar(S.emb, simQuery, { minSim: simMin, topN: 80, gap: 2 });
  $("[data-sim-count]").textContent = S.similar.length ? `(${S.similar.length})` : "";
  renderSimilar(); drawOverlays();
}
function renderSimilar() {
  if (!simQuery) { simBox.innerHTML = '<p class="muted">Markér et lydstykke og tryk <b>Find lignende</b> (eller S). Appen sammenligner lydens fingeraftryk med resten af optagelsen – også lyde modellen ikke satte et navn på.</p>'; return; }
  simBox.innerHTML = `<div class="st-head"><b>${S.similar.length} lignende lyde</b>
      <label>Mindst ligner <select class="select" data-sim-min>${[0.5, 0.6, 0.7, 0.8, 0.9].map((v) => `<option value="${v}"${v === simMin ? " selected" : ""}>${Math.round(v * 100)} %</option>`).join("")}</select></label>
      <label>Art <input class="input" list="species-list" placeholder="art til alle" data-sim-sp></label>
      <button class="btn btn-sm" type="button" data-sim-train>Tilføj alle til egen model</button></div>
    ${S.similar.length ? `<table class="tbl"><thead><tr><th>Tid</th><th>Ligner</th><th></th></tr></thead><tbody>${S.similar.map((h, i) => `<tr><td class="mono">${fmtClock(wallAt(h.t))}</td><td><span class="conf"><i style="width:${Math.round(h.sim * 100)}%"></i></span>${Math.round(h.sim * 100)} %</td><td><button class="btn btn-sm" type="button" data-sim-go="${i}">Gå til</button> <button class="btn btn-sm" type="button" data-sim-play="${i}">Afspil</button></td></tr>`).join("")}</tbody></table>` : '<p class="muted">Ingen lyde over grænsen – sænk „Mindst ligner“.</p>'}`;
}
simBox.addEventListener("change", (e) => { if (e.target.matches("[data-sim-min]")) { simMin = +e.target.value; runSimilar(); } });
simBox.addEventListener("click", async (e) => {
  const go = e.target.closest("[data-sim-go]"), pl = e.target.closest("[data-sim-play]");
  if (go) goTo(S.similar[+go.dataset.simGo].t);
  if (pl) { const h = S.similar[+pl.dataset.simPlay]; goTo(h.t); play(h.t, Math.min(S.src.duration, h.t + 3)); }
  if (e.target.closest("[data-sim-train]")) {
    const label = (simBox.querySelector("[data-sim-sp]").value || "").trim();
    if (!label) { toast("Skriv hvilken art lydene er"); return; }
    const U = unitRows(S.emb), tr = await loadTrain();
    for (const h of S.similar) tr.examples.push({ label, v: U.slice(h.i * S.emb.dim, (h.i + 1) * S.emb.dim) });
    await saveTrain(tr); toast(`${S.similar.length} eksempler af ${label} er lagt i træningssættet`); renderCustom();
  }
});
// own classifier: training set per project, trained heads, export/import
const trainId = () => "trainset:" + activeProject();
async function loadTrain() { return (await listClassifiers()).find((c) => c.id === trainId()) || { id: trainId(), examples: [] }; }
const saveTrain = (t) => putClassifier(t);
async function addTrain() {
  if (!S.sel || !S.src) { toast("Markér først et lydstykke"); return; }
  const label = selTo.sp.value.trim();
  if (!label) { selTo.sp.classList.add("is-bad"); selTo.sp.focus(); toast("Skriv artens navn i feltet Art – det bliver navnet på klassen"); return; }
  selTo.sp.classList.remove("is-bad");
  try {
    const v = await embedWindow(await embeddingModel(), S.src, (S.sel.t0 + S.sel.t1) / 2);
    const tr = await loadTrain(); tr.examples.push({ label, v }); await saveTrain(tr);
    toast(`Lagt i træningssættet: ${label} (${tr.examples.filter((x) => x.label === label).length} eksempler)`); renderCustom();
  } catch (err) { toast("Kunne ikke lave eksemplet: " + err.message, 6000); }
}
async function renderCustom() {
  const tr = await loadTrain(), cls = (await listClassifiers()).filter((c) => !c.id.startsWith("trainset:"));
  const counts = new Map(); for (const e of tr.examples) counts.set(e.label, (counts.get(e.label) || 0) + 1);
  custBox.innerHTML = `
    <p class="muted small">Markér lyde, skriv artens navn i feltet <b>Art</b> og tryk <b>Til træning</b> (T). Tilføj også <b>baggrund</b>, så modellen lærer hvad den ikke skal finde. Mindst 5 eksempler pr. klasse giver brugbare resultater.</p>
    <h3>Træningssæt (${tr.examples.length} eksempler)</h3>
    ${counts.size ? `<table class="tbl" style="max-width:520px"><thead><tr><th>Klasse</th><th class="r">Eksempler</th><th></th></tr></thead><tbody>${[...counts].map(([l, n]) => `<tr><td>${esc(l)}</td><td class="r">${n}</td><td><button class="btn btn-sm" type="button" data-cu-rm="${esc(l)}" aria-label="Fjern klassen ${esc(l)}">Fjern</button></td></tr>`).join("")}</tbody></table>` : '<p class="muted">Tomt endnu.</p>'}
    <p class="st-tools"><button class="btn btn-sm" type="button" data-cu-bg>Tilføj 30 baggrundsvinduer fra denne optagelse</button>
      <input class="input" placeholder="Navn på modellen" data-cu-name value="Min model" aria-label="Navn på den nye model" style="width:180px">
      <button class="btn btn-sm btn-teal" type="button" data-cu-train>Træn model</button>
      <span class="small muted" data-cu-status aria-live="polite"></span></p>
    <h3>Egne modeller (${cls.length})</h3>
    ${cls.length ? `<table class="tbl"><thead><tr><th>Navn</th><th>Klasser</th><th class="r">Eksempler</th><th class="r">Test</th><th></th></tr></thead><tbody>${cls.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.labels.filter((l) => l !== BACKGROUND).join(", "))}</td><td class="r">${c.n}</td><td class="r">${c.acc == null ? "–" : Math.round(c.acc * 100) + " %"}</td><td><button class="btn btn-sm btn-primary" type="button" data-cu-run="${c.id}">Kør på optagelsen</button> <button class="btn btn-sm" type="button" data-cu-exp="${c.id}">Eksportér</button> <button class="btn btn-sm" type="button" data-cu-del="${c.id}" aria-label="Slet modellen ${esc(c.name)}">Slet</button></td></tr>`).join("")}</tbody></table>` : '<p class="muted">Ingen trænede modeller endnu.</p>'}
    <p class="st-tools"><label class="btn btn-sm" for="cu-import">Importér model …</label><input id="cu-import" type="file" accept=".json,application/json" hidden data-cu-import></p>`;
}
custBox.addEventListener("click", async (e) => {
  const q = (sel) => e.target.closest(sel);
  const rm = q("[data-cu-rm]"), bg = q("[data-cu-bg]"), tn = q("[data-cu-train]"), run = q("[data-cu-run]"), exp = q("[data-cu-exp]"), del = q("[data-cu-del]");
  if (rm) { const tr = await loadTrain(); tr.examples = tr.examples.filter((x) => x.label !== rm.dataset.cuRm); await saveTrain(tr); renderCustom(); }
  if (bg) {
    if (!(await needEmbeddings())) return;
    const U = unitRows(S.emb), busy = visibleDets().map((d) => d.t), tr = await loadTrain();
    const free = []; for (let r = 0; r < S.emb.count; r++) { const t = S.emb.from + r * S.emb.step; if (busy.every((b) => Math.abs(b - t) > 3)) free.push(r); }
    free.sort(() => Math.random() - 0.5);
    for (const r of free.slice(0, 30)) tr.examples.push({ label: BACKGROUND, v: U.slice(r * S.emb.dim, (r + 1) * S.emb.dim) });
    await saveTrain(tr); toast(`${Math.min(30, free.length)} baggrundsvinduer tilføjet`); renderCustom();
  }
  if (tn) {
    const tr = await loadTrain(), st = custBox.querySelector("[data-cu-status]");
    try {
      const c = await trainClassifier(tr.examples, custBox.querySelector("[data-cu-name]").value.trim() || "Min model", (t) => (st.textContent = t));
      await putClassifier(c); toast(`Model trænet${c.acc != null ? " – test " + Math.round(c.acc * 100) + " %" : ""}`, 5000); renderCustom();
    } catch (err) { st.textContent = err.message; toast(err.message, 6000); }
  }
  if (run) {
    if (!(await needEmbeddings())) return;
    const c = (await listClassifiers()).find((x) => x.id === run.dataset.cuRun);
    const dets = classifyWindows(c, S.emb);
    S.dets = S.dets.filter((d) => d.m !== "Egen: " + c.name).concat(dets).sort((a, b) => a.t - b.t || b.conf - a.conf);
    renderDets(); drawOverlays(); persist(); selectTab("det"); toast(`${dets.length} fund med ${c.name}`);
  }
  if (exp) { const c = (await listClassifiers()).find((x) => x.id === exp.dataset.cuExp); download(`${c.name}.nattraek-model.json`, JSON.stringify({ format: "nattraek-classifier", ...c }), "application/json"); }
  if (del && confirm("Slet modellen?")) { await deleteClassifier(del.dataset.cuDel); renderCustom(); }
});
custBox.addEventListener("change", async (e) => {
  if (!e.target.matches("[data-cu-import]")) return;
  try { const o = JSON.parse(await e.target.files[0].text()); if (o.format !== "nattraek-classifier") throw new Error("Det er ikke en Nattræk-model"); delete o.format; o.id = "c" + Date.now().toString(36); await putClassifier(o); toast("Model importeret: " + o.name); renderCustom(); } catch (err) { toast("Kunne ikke importere: " + err.message, 6000); }
  e.target.value = "";
});
$("[data-sel-sim]").addEventListener("click", findSimilar);
$("[data-sel-train]").addEventListener("click", addTrain);
window.addEventListener("nattraek:similar", findSimilar);
window.addEventListener("nattraek:train", addTrain);
renderSimilar();

const hotkeys = setupHotkeys({
  play: () => (S.playing ? stopPlay() : play()),
  next: () => goPage(S.page + 1), prev: () => goPage(S.page - 1),
  first: () => goPage(0), last: () => goPage(pageCount() - 1),
  mark: () => markFromCursor(), analyse: () => openSelection(),
  similar: () => window.dispatchEvent(new CustomEvent("nattraek:similar")),
  train: () => window.dispatchEvent(new CustomEvent("nattraek:train")),
  clear: () => { if (S.sel) setSelection(null); },
  species: () => { el.sp.focus(); el.sp.select(); }, note: () => { el.note.focus(); el.note.select(); },
  callsUp: () => { el.calls.value = String((parseInt(el.calls.value, 10) || 0) + 1); },
  callsDown: () => { el.calls.value = String(Math.max(1, (parseInt(el.calls.value, 10) || 1) - 1)); },
  save: () => el.form.requestSubmit(),
});


let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (S.src && renderer) { buildRows(); renderPage(); } }, 200);
});
window.addEventListener("beforeunload", persist);

// species from the active model, if any
(async () => {
  const n = activeModel.get();
  if (!n) return;
  const rec = await getModel(n).catch(() => null);
  if (rec && rec.labels && rec.labels.length) fillSpecies(rec.labels.map(labelName));
})();

boot();
