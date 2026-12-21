// "Modeller og filtre": pick BirdNET / Perch / own model, manage stored models, location + geo
// filter, and the advanced detection filters (all saved instantly in the browser).
import { $, $$, esc, initShell, toast } from "./common.js";
import { PROFILES, listModels, getModel, putModel, deleteModel, activeModel, importModelFiles, installFromServer, installNative, adoptNative, removeNative, installOnnx, removeOnnx, followNative, catalogueStatus, fmtMB, testModel, birdnetWeek } from "./models.js";
import { filters, computeGeoSet, nightTimes } from "./filters.js";
import { engine } from "./transport/index.js";
import { danishFor } from "./species.js";

initShell();

const msg = $("[data-import-msg]");
const MONTHS = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
let importProfile = "auto";
let models = [];

// ---------------------------------------------------------------- model cards
function renderProfiles() {
  const act = activeModel.get();
  $("[data-profiles]").innerHTML = Object.values(PROFILES).map((p) => {
    const mine = models.filter((m) => m.kind !== "geo" && (m.profile || "custom") === p.id);
    const geo = p.id === "birdnet" ? models.filter((m) => m.kind === "geo") : [];
    const isActive = mine.some((m) => m.name === act);
    const status = mine.length
      ? `<span class="ok-dot"></span>${mine.length === 1 ? esc(mine[0].name) : `${mine.length} modeller`}${p.id === "birdnet" ? ` · geomodel ${geo.length ? "✓" : "mangler"}` : ""}`
      : `<span class="off-dot"></span>Ikke indlæst endnu`;
    return `<article class="profile${isActive ? " is-active" : ""}" data-profile="${p.id}">
      <div class="profile-h"><h3>${esc(p.name)}</h3>${isActive ? '<span class="active-pill">i brug</span>' : ""}</div>
      <ul class="facts">${p.facts.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
      <p class="status">${status}</p>
      <div class="btn-line">
        ${mine.length ? (isActive ? "" : `<button class="btn btn-sm btn-primary" type="button" data-use-profile>Brug ${esc(p.name)}</button>`) : ""}
        <button class="btn btn-sm${mine.length ? "" : " btn-primary"}" type="button" data-load="dir">Indlæs mappe …</button>
        <button class="btn btn-sm" type="button" data-load="files">Filer …</button>
      </div>
      <details><summary>Hvilke filer?</summary><p>${esc(p.files)}</p>${p.source ? `<p class="muted">${esc(p.source)} Licens: ${esc(p.licence)}</p>` : ""}</details>
    </article>`;
  }).join("");
}

$("[data-profiles]").addEventListener("click", (e) => {
  const card = e.target.closest("[data-profile]");
  if (!card) return;
  const id = card.dataset.profile;
  if (e.target.closest("[data-use-profile]")) {
    const m = models.find((x) => x.kind !== "geo" && (x.profile || "custom") === id && x.supported) || models.find((x) => x.kind !== "geo" && (x.profile || "custom") === id);
    if (m) { activeModel.set(m.name); toast(`${PROFILES[id].name} er valgt: ${m.name}`); render(); }
  }
  const load = e.target.closest("[data-load]");
  if (load) { importProfile = id; $(load.dataset.load === "dir" ? "[data-pick-dir]" : "[data-pick-files]").click(); }
});

// ---------------------------------------------------------------- model list
const pickedVersion = {};   // family → chosen version id
async function renderCatalogue() {
  const host = $("[data-catalogue]");
  const fams = await catalogueStatus();
  if (!fams.length) { host.innerHTML = '<p class="muted">Serveren har ingen modeller liggende. Brug dine egne filer nedenfor.</p>'; return; }
  const act = activeModel.get();
  host.className = "catalogue profile-grid";
  host.innerHTML = fams.map((f) => {
    const sel = f.versions.find((v) => v.id === pickedVersion[f.family]) || f.versions.find((v) => v.default) || f.versions[0];
    const isAct = sel.rec && sel.rec.name === act;
    const comps = sel.companions || [];
    const compNote = comps.length ? comps.map((c) => `${esc(c.name)} ${c.installed ? "✓" : "(hentes med)"}`).join(", ") : "";
    const need = !sel.installed || comps.some((c) => !c.installed);
    const size = fmtMB(sel.bytes + comps.reduce((a, c) => a + c.bytes, 0));
    const state = !sel.installed && sel.browser ? `<span class="off-dot"></span>${sel.serverInstalled ? `Klar på serveren – hentes til browseren (${size})` : `Ikke hentet på serveren endnu (${size})`}`
      : !sel.installed ? `<span class="off-dot"></span>Ikke hentet (${size})`
      : sel.update ? `<span class="ok-dot"></span>Ny udgave ${esc(sel.version)} findes` : `<span class="ok-dot"></span>Klar til brug${isAct ? " · i brug" : ""}`;
    let btn = need || sel.update ? `<button class="btn btn-sm btn-primary" type="button" data-install="${esc(sel.id)}"${sel.native ? " data-native" : ""}${sel.browser ? " data-onnx" : ""}>${sel.installed ? "Opdatér" : "Hent og brug"}</button>`
      : isAct ? "" : sel.rec ? `<button class="btn btn-sm btn-primary" type="button" data-pick-cat="${esc(sel.rec.name)}">Brug</button>`
      : `<button class="btn btn-sm btn-primary" type="button" data-adopt="${esc(sel.id)}">Brug</button>`;
    if (sel.native && sel.installed) btn += ` <button class="btn btn-sm" type="button" data-remove-native="${esc(sel.id)}">Slet filerne</button>`;
    if (sel.native && !sel.installed) btn += ` <span class="small muted">Kører i ${engineKind()}</span>`;
    if (sel.browser && sel.installed) btn += ` <button class="btn btn-sm" type="button" data-remove-onnx="${esc(sel.id)}">Slet fra browseren</button>`;
    const versions = f.versions.length > 1
      ? `<label class="small muted">Version <select class="select" data-version="${esc(f.family)}" style="width:auto;display:inline-block;height:28px">${f.versions.map((v) => `<option value="${esc(v.id)}"${v.id === sel.id ? " selected" : ""}>${esc(v.version)}${v.installed ? " ✓" : ""}</option>`).join("")}</select></label>` : `<span class="small muted">Version ${esc(sel.version)}</span>`;
    return `<article class="profile${isAct ? " is-active" : ""}"><div class="profile-h"><h3>${esc(f.name)}</h3>${isAct ? '<span class="active-pill">i brug</span>' : ""}</div>
      ${versions}
      <p class="muted small" style="margin:0">${esc(sel.description || "")}</p>
      ${compNote ? `<p class="small muted" style="margin:0">Følger med: ${compNote}</p>` : ""}
      <p class="status">${state}</p><div class="btn-line">${btn}</div>
      <details><summary>Kilde og licens</summary><p>${esc(sel.source || "")}</p><p class="muted">Licens: ${esc(sel.licence || "ukendt")}</p></details></article>`;
  }).join("") + (engine() || fams.some((f) => f.versions.some((v) => v.browser)) ? ""
    : `<p class="small muted" style="grid-column:1/-1">BirdNET+ V3.0, Perch v2 og BirdNET+ Geomodel V4.1 hentes gennem en Nattræk-server eller i skrivebordsprogrammet: udgiverne tillader ikke, at en side henter filerne direkte.</p>`);
}
const engineKind = () => (engine() && engine().kind === "server" ? "serverens motor" : "programmets motor");
$("[data-catalogue]").addEventListener("change", (e) => {
  const v = e.target.closest("[data-version]");
  if (v) { pickedVersion[v.dataset.version] = v.value; renderCatalogue(); }
});
$("[data-catalogue]").addEventListener("click", (e) => {
  const pick = e.target.closest("[data-pick-cat]");
  if (pick) { activeModel.set(pick.dataset.pickCat); toast("Model valgt"); render(); return; }
  const adopt = e.target.closest("[data-adopt]");
  if (adopt) { adoptNative(adopt.dataset.adopt).then((r) => { toast(`${r ? r.name : "Modellen"} er valgt`); render(); refreshGeo(); }).catch((err) => { msg.textContent = "✗ " + err.message; }); return; }
  const rmo = e.target.closest("[data-remove-onnx]");
  if (rmo) {
    if (!confirm("Slet modellen fra denne browser? Serveren beholder den, så den kan hentes igen.")) return;
    removeOnnx(rmo.dataset.removeOnnx).then(() => { toast("Modellen er slettet fra browseren"); render(); refreshGeo(); }).catch((err) => { msg.textContent = "✗ " + err.message; });
    return;
  }
  const rm = e.target.closest("[data-remove-native]");
  if (rm) {
    if (!confirm("Slet modellens filer fra denne computer? Den kan hentes igen senere.")) return;
    removeNative(rm.dataset.removeNative).then(() => { toast("Modellen er slettet"); render(); refreshGeo(); }).catch((err) => { msg.textContent = "✗ " + err.message; });
    return;
  }
  const inst = e.target.closest("[data-install]");
  if (!inst) return;
  inst.disabled = true;
  (inst.hasAttribute("data-onnx") ? installOnnx : inst.hasAttribute("data-native") ? installNative : installFromServer)(inst.dataset.install, (t) => (msg.textContent = t))
    .then((r) => { msg.textContent = `✓ “${r.name}” er klar (${r.classes} arter, ${r.backend}) og valgt til analyse`; toast("Modellen er klar"); })
    .catch((err) => { msg.textContent = "✗ " + err.message; })
    .finally(async () => { await render(); refreshGeo(); });
});

async function render() {
  renderCatalogue();
  const host = $("[data-models]");
  try { models = await listModels(); } catch (err) { host.innerHTML = `<div class="card-b muted">Browseren tillader ikke lager her: ${esc(err.message)}</div>`; return; }
  const act = activeModel.get();
  $("[data-model-count]").textContent = models.length ? `${models.length} gemt` : "ingen endnu";
  renderProfiles();
  fillGeoModels();
  if (!models.length) {
    host.innerHTML = `<div class="card-b muted">Ingen modeller endnu. Vælg BirdNET, Perch eller din egen model ovenfor. Uden model kan du stadig se spektrogrammer og tælle manuelt.</div>`;
    return;
  }
  host.innerHTML = models.map((m) => {
    const geo = m.kind === "geo";
    const chips = [
      geo ? '<span class="chip">geomodel</span>' : `<span class="chip">${esc((PROFILES[m.profile] || PROFILES.custom).name)}</span>`,
      m.name === act ? '<span class="active-pill">i brug</span>' : "",
      m.supported === false ? '<span class="chip bad"><span class="dot"></span>input ikke understøttet</span>' : "",
    ].join(" ");
    const nat = m.format === "native" || m.format === "onnx";
    const meta = m.format === "onnx"
      ? `${m.labels.length} ${geo ? "arter" : "klasser"} · ${fmtMB(m.size || 0)} · kører i browseren (ONNX Runtime: grafikkort, ellers processor)${m.chunkSamples ? ` · ${(m.chunkSamples / m.sampleRate).toFixed(1)} s ved ${m.sampleRate / 1000} kHz` : ""}`
      : nat
      ? `${m.labels.length} ${geo ? "arter" : "klasser"} · kører i ${engineKind()}${m.chunkSamples ? ` · ${(m.chunkSamples / m.sampleRate).toFixed(1)} s ved ${m.sampleRate / 1000} kHz` : ""}`
      : geo
      ? `${m.labels.length} arter · ${fmtMB(m.size || 0)} · ${esc(m.format)} · input: breddegrad, længdegrad, uge`
      : `${m.labels.length || "?"} arter${m.classes && m.labels.length !== m.classes ? ` (modellen har ${m.classes})` : ""} · ${fmtMB(m.size || 0)} · ${m.chunkSamples ? `${(m.chunkSamples / m.sampleRate).toFixed(1)} s ved ${m.sampleRate / 1000} kHz` : esc(JSON.stringify(m.inputShape || []))} · ${esc(m.format)}`;
    return `<div class="model" data-name="${esc(m.name)}">
      <div>
        <h3>${esc(m.name)} ${chips}</h3>
        <div class="meta">${meta}${m.labelWarning ? ` · <span class="warn-t">${esc(m.labelWarning)}</span>` : ""}</div>
        ${geo || nat ? "" : `<div class="meta model-opts">
          <label>Type <select class="select" data-opt="profile">${Object.values(PROFILES).map((p) => `<option value="${p.id}"${(m.profile || "custom") === p.id ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
          <label>Samplerate <select class="select" data-opt="sampleRate">${[16000, 22050, 24000, 32000, 44100, 48000].map((r) => `<option value="${r}"${m.sampleRate === r ? " selected" : ""}>${r / 1000} kHz</option>`).join("")}</select></label>
        </div>`}
        <div class="meta" data-test-out></div>
      </div>
      <div class="acts">
        ${geo || m.name === act || m.supported === false ? "" : '<button class="btn btn-sm btn-primary" type="button" data-act="use">Brug</button>'}
        ${nat ? "" : '<button class="btn btn-sm" type="button" data-act="test">Test</button>'}
        <button class="btn btn-sm btn-danger" type="button" data-act="del">${nat ? "Fjern fra listen" : "Slet"}</button>
      </div>
    </div>`;
  }).join("");
}

$("[data-models]").addEventListener("change", async (e) => {
  const s = e.target.closest("[data-opt]");
  if (!s) return;
  const name = s.closest("[data-name]").dataset.name;
  const rec = await getModel(name);
  if (s.dataset.opt === "profile") {
    rec.profile = s.value;
    if (s.value === "birdnet") rec.sampleRate = 48000;
    if (s.value === "perch") rec.sampleRate = 32000;
  } else rec.sampleRate = +s.value;
  await putModel(rec);
  toast("Gemt");
  render();
});

$("[data-models]").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const row = b.closest("[data-name]"), name = row.dataset.name;
  if (b.dataset.act === "use") { activeModel.set(name); toast(`“${name}” er nu i brug`); render(); }
  if (b.dataset.act === "del") {
    if (!confirm(`Slet modellen “${name}” fra browseren?`)) return;
    await deleteModel(name);
    if (activeModel.get() === name) { const left = (await listModels()).filter((m) => m.kind !== "geo"); activeModel.set(left[0] ? left[0].name : null); }
    render(); refreshGeo();
  }
  if (b.dataset.act === "test") {
    const out = row.querySelector("[data-test-out]");
    b.disabled = true; out.textContent = "Tester …";
    try {
      const rec = await getModel(name);
      if (rec.supported === false) throw new Error("modellen tager ikke rå lyd som input");
      const r = await testModel(rec);
      out.innerHTML = r.secs
        ? `✓ Kører med <b>${esc(r.backend)}</b> · ${r.classes} klasser · ${r.ms.toFixed(0)} ms for ${r.secs.toFixed(0)} s lyd (${(r.secs / (r.ms / 1000)).toFixed(0)}× realtid, inkl. opstart)`
        : `✓ Geomodellen svarer (${esc(r.backend)}, ${r.classes} arter, ${r.ms.toFixed(0)} ms)`;
    } catch (err) { out.textContent = "✗ " + err.message; }
    finally { b.disabled = false; }
  }
});

// ---------------------------------------------------------------- import
async function doImport(files) {
  if (!files || !files.length) return;
  msg.textContent = `Læser ${files.length} filer …`;
  try {
    const recs = await importModelFiles(files, (s) => (msg.textContent = s), { profile: importProfile });
    msg.innerHTML = "✓ " + recs.map((r) => r.kind === "geo"
      ? `Geomodel “${esc(r.name)}” indlæst`
      : r.supported ? `“${esc(r.name)}” indlæst som ${esc(PROFILES[r.profile].name)} (${r.labels.length || r.classes} arter, ${esc(r.backend)})`
        : `“${esc(r.name)}” gemt, men dens input ${esc(JSON.stringify(r.inputShape))} er ikke rå lyd`).join(" · ");
  } catch (err) { msg.textContent = "✗ " + err.message; }
  importProfile = "auto";
  await render();
  refreshGeo();
}
$("[data-pick-dir]").addEventListener("change", (e) => { doImport(e.target.files); e.target.value = ""; });
$("[data-pick-files]").addEventListener("change", (e) => { doImport(e.target.files); e.target.value = ""; });

const drop = $("[data-drop]");
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("is-over"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("is-over")));
drop.addEventListener("drop", async (e) => {
  e.preventDefault();
  const entries = Array.from(e.dataTransfer.items || []).map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return doImport(e.dataTransfer.files);
  const files = [];
  const walk = (entry) => new Promise((resolve) => {
    if (entry.isFile) entry.file((f) => { files.push(f); resolve(); }, () => resolve());
    else if (entry.isDirectory) {
      const reader = entry.createReader(), all = [];
      const more = () => reader.readEntries(async (batch) => {
        if (!batch.length) { for (const c of all) await walk(c); resolve(); } else { all.push(...batch); more(); }
      }, () => resolve());
      more();
    } else resolve();
  });
  for (const en of entries) await walk(en);
  doImport(files);
});

// ---------------------------------------------------------------- filters form
const weekSel = $('[data-f="geo.week"]');
for (let w = 1; w <= 48; w++) weekSel.insertAdjacentHTML("beforeend", `<option value="${w}">Uge ${w} (${MONTHS[Math.floor((w - 1) / 4)]})</option>`);

const getPath = (o, p) => p.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
function setPath(o, p, v) { const ks = p.split("."); let x = o; for (const k of ks.slice(0, -1)) x = x[k]; x[ks[ks.length - 1]] = v; }

function fillGeoModels() {
  const sel = $("[data-geo-models]");
  const cur = filters.get().geo.model;
  sel.innerHTML = '<option value="">Automatisk (passer til modellen)</option>' + models.filter((m) => m.kind === "geo").map((m) => `<option${m.name === cur ? " selected" : ""}>${esc(m.name)}</option>`).join("");
}

function showValues(f) {
  $$("[data-val]").forEach((el) => {
    const v = getPath(f, el.dataset.val);
    const k = el.dataset.val;
    el.textContent = k === "threshold" ? `${Math.round(v * 100)} %` : k === "geo.thresh" ? `(${(v * 100).toFixed(1)} %)` : k === "highHz" && !+v ? "fra" : String(v);
  });
  $("[data-time-night]").hidden = f.time.mode !== "night";
  $("[data-time-hours]").hidden = f.time.mode !== "hours";
  $("[data-list-names]").hidden = !(f.list.mode === "include" || f.list.mode === "exclude");
}

function loadForm() {
  const f = filters.get();
  $$("[data-f]").forEach((el) => {
    const v = getPath(f, el.dataset.f);
    if (el.type === "checkbox") el.checked = !!v;
    else el.value = v == null ? "" : String(v);
  });
  showValues(f);
}

let saveTimer = 0;
let draft = null;   // edits waiting for the debounced save: the next field builds on these, not on the stored filters
$$("[data-f]").forEach((el) => {
  const ev = el.type === "range" || el.tagName === "TEXTAREA" || el.type === "number" || el.type === "text" || !el.type ? "input" : "change";
  el.addEventListener(ev === "input" && el.type === "range" ? "input" : ev, () => {
    const f = draft || filters.get();
    let v = el.type === "checkbox" ? el.checked : el.value;
    if (el.type === "range") v = +v;
    if (el.type === "number") v = el.value === "" ? null : +el.value;
    if (el.dataset.f === "time.twilight") v = +v;
    setPath(f, el.dataset.f, v);
    showValues(f);
    draft = f;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { draft = null; filters.set(f); $("[data-saved]").textContent = "Gemt ✓"; refreshGeo(); }, 250);
  });
});
const dropDraft = () => { clearTimeout(saveTimer); draft = null; };
$("[data-reset]").addEventListener("click", () => { dropDraft(); filters.reset(); loadForm(); refreshGeo(); toast("Filtrene er nulstillet"); });

$("[data-locate]").addEventListener("click", () => {
  if (!navigator.geolocation) return toast("Browseren kan ikke give din position");
  navigator.geolocation.getCurrentPosition((p) => {
    const f = draft || filters.get(); dropDraft();
    f.geo.lat = +p.coords.latitude.toFixed(4); f.geo.lon = +p.coords.longitude.toFixed(4);
    filters.set(f); loadForm(); refreshGeo(); toast("Position sat");
  }, (err) => toast("Ingen position: " + err.message, 4000), { timeout: 15000 });
});

// ---------------------------------------------------------------- geo status
const fmtHm = (d) => (d ? d.toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" }) : "–");
let lastGeo = null;
async function refreshGeo() {
  const f = filters.get();
  const status = $("[data-geo-status]");
  const sun = $("[data-sun]");
  const hasPos = f.geo.lat != null && f.geo.lat !== "" && f.geo.lon != null && f.geo.lon !== "";
  if (hasPos) {
    const now = new Date();
    const a = nightTimes(now, +f.geo.lat, +f.geo.lon), c = nightTimes(now, +f.geo.lat, +f.geo.lon, +f.time.twilight || -6);
    sun.innerHTML = `I nat ved ${esc(f.geo.place || `${(+f.geo.lat).toFixed(2)}, ${(+f.geo.lon).toFixed(2)}`)}: sol ned <b>${fmtHm(a.set)}</b> · op <b>${fmtHm(a.rise)}</b> · mørkt (${f.time.twilight}°) <b>${fmtHm(c.set)}–${fmtHm(c.rise)}</b>`;
  } else sun.textContent = "Angiv en placering for at se solnedgang og solopgang.";
  const geoModels = models.filter((m) => m.kind === "geo");
  if (!geoModels.length) {
    status.innerHTML = `<b>Ingen geomodel endnu.</b> Geofilteret bruger BirdNET's geomodel (filen med “MData” i navnet). Indlæs den sammen med BirdNET ovenfor.`;
    lastGeo = null;
    return;
  }
  try {
    const week = f.geo.week === "auto" ? birdnetWeek(new Date()) : f.geo.week;
    const g = await computeGeoSet({ ...f, geo: { ...f.geo, on: true, week } }, new Date(), models.find((m) => m.profile === "birdnet" && m.kind !== "geo"));
    lastGeo = g;
    status.innerHTML = g.set
      ? `<b>${g.set.size} arter</b> forventes ${g.fallback ? "i Danmark" : "her"} i ${g.week < 0 ? "løbet af året" : `uge ${g.week}`} (geomodel “${esc(g.model)}”).${f.geo.on ? "" : " <span class='warn-t'>Geofilteret er slået fra.</span>"}${g.fallback ? " <span class='warn-t'>Ingen placering angivet – midten af Danmark bruges. Skriv breddegrad og længdegrad, eller tryk “Brug min position”.</span>" : ""}`
      : esc(g.note);
  } catch (err) { status.textContent = "Geomodellen fejlede: " + err.message; lastGeo = null; }
}
$("[data-geo-list]").addEventListener("click", () => {
  const ol = $("[data-geo-species]");
  if (!lastGeo || !lastGeo.ranked) { toast("Ingen geoliste endnu – se teksten ovenfor"); return; }
  ol.hidden = !ol.hidden;
  ol.innerHTML = lastGeo.ranked.slice(0, 400).map(([l, p]) => { const [sci, com] = l.split("_"); return `<li><span>${esc(danishFor(sci) || com || sci)}</span> <i>${esc(com ? sci : "")}</i> <b>${Math.round(p * 100)} %</b></li>`; }).join("");
});

window.addEventListener("storage", (e) => { if (e.key === "nattraek.filters") { loadForm(); refreshGeo(); } });

loadForm();
render().then(refreshGeo).then(resumeDownload);

// a download started before a tab change goes on in the engine: show its progress here and finish it
async function resumeDownload() {
  let busyId = null;
  const lock = () => {
    if (!busyId) return;
    for (const b of document.querySelectorAll(`[data-install="${CSS.escape(busyId)}"]`)) if (!b.disabled) { b.disabled = true; b.textContent = "Henter …"; }
  };
  const obs = new MutationObserver(lock);
  try {
    const r = await followNative((id) => { busyId = id; lock(); obs.observe($("[data-catalogue]"), { childList: true, subtree: true }); }, (t) => (msg.textContent = t));
    if (!r) return;
    msg.textContent = r.rec ? `✓ “${r.rec.name}” er klar og valgt til analyse` : "✓ Modellen er hentet";
    toast("Modellen er klar");
  } catch (err) { msg.textContent = "✗ " + err.message; }
  finally { obs.disconnect(); if (busyId) { await render(); refreshGeo(); } }
}
if (location.hash) setTimeout(() => { const t = document.querySelector(location.hash); t && t.scrollIntoView(); }, 50);
