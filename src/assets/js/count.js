// Count page: the person's entries as a database of nights (dates), per project – not per sound file. One night gives
// the hourly table for Trektellen; several nights give species × night.
import { $, $$, esc, store, initShell } from "./common.js";
import { mountTotals, countOf } from "./totals.js";
import { listProjects, activeProject, setActiveProject, projectEntries, deleteNight, allEntries, syncEntries } from "./db.js";
import { startSync } from "./sync.js";

initShell();

const SEL_KEY = "nattraek.countNights";
const RANGE_KEY = "nattraek.countRange";
const WD = ["søn", "man", "tir", "ons", "tor", "fre", "lør"];
const MON = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
const pad = (n) => String(n).padStart(2, "0");
const hm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
/** "fre 17. okt 2026" for night "2026-10-17". */
function nightLabel(night) {
  const [y, m, d] = night.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return `${WD[dt.getDay()]} ${d}. ${MON[m - 1]} ${y}`;
}

let entries = [];          // every entry of the project: {at, night, sp, calls, birds, rec, recName}
let nights = [];           // [{night, entries, first, last, recs:Set}] newest first
let selected = new Set(store.get(SEL_KEY, []));
const range = store.get(RANGE_KEY, { from: "", to: "" });
const projSel = $("[data-project]");

/** Entries saved before projects existed live only per recording in localStorage: put them in "Standard" once. */
async function adoptOldRecordings() {
  const keys = store.get("nattraek.recs", []);
  if (!keys.length) return;
  const known = new Set((await allEntries().catch(() => [])).map((e) => e.rec));
  for (const key of keys) {
    if (known.has(key)) continue;
    const r = store.get("nattraek.rec." + key, null);
    if (r && r.start && r.entries && r.entries.length) await syncEntries("default", key, r.name || key, r.start, r.entries).catch(() => {});
  }
}

async function load() {
  const projects = await listProjects();
  const cur = activeProject();
  projSel.innerHTML = projects.map((p) => `<option value="${esc(p.id)}"${p.id === cur ? " selected" : ""}>${esc(p.name)}</option>`).join("");
  entries = await projectEntries(cur);
  const by = new Map();
  for (const e of entries) {
    const n = by.get(e.night) || { night: e.night, entries: [], first: Infinity, last: -Infinity, recs: new Set() };
    n.entries.push(e); n.first = Math.min(n.first, e.at); n.last = Math.max(n.last, e.at); n.recs.add(e.rec);
    by.set(e.night, n);
  }
  nights = [...by.values()].sort((a, b) => b.night.localeCompare(a.night));
  // first visit: the latest night
  if (!store.get(SEL_KEY, null) && nights.length) selected = new Set([nights[0].night]);
  render();
}

const inRange = (n) => (!range.from || n.night >= range.from) && (!range.to || n.night <= range.to);
const shown = () => nights.filter(inRange);
const chosen = () => shown().filter((n) => selected.has(n.night));

function render() {
  store.set(SEL_KEY, [...selected]);
  $("[data-from]").value = range.from; $("[data-to]").value = range.to;
  const list = shown();
  const body = $("[data-nights] tbody");
  body.innerHTML = list.length ? list.map((n) => {
    const sp = new Set(n.entries.map((e) => e.sp)).size;
    let count = 0, calls = 0;
    for (const e of n.entries) { count += countOf(e, true); calls += Number(e.calls) || 0; }
    return `<tr data-night="${n.night}">
      <td><input type="checkbox" ${selected.has(n.night) ? "checked" : ""} aria-label="Medtag natten ${esc(nightLabel(n.night))}"></td>
      <td><b>${esc(nightLabel(n.night))}</b>${n.recs.size > 1 ? ` <span class="small muted">${n.recs.size} lydfiler</span>` : ""}</td>
      <td class="mono">${hm(n.first)}–${hm(n.last)}</td>
      <td class="num">${n.entries.length}</td><td class="num">${sp}</td><td class="num">${count}</td><td class="num">${calls}</td>
      <td class="num"><button class="btn btn-sm btn-danger" type="button" data-del>Slet</button></td>
    </tr>`;
  }).join("") : `<tr><td colspan="8" class="muted">${nights.length ? "Ingen nætter i den valgte periode." : "Ingen indtastninger i projektet endnu. Åbn en optagelse i analysen og tast fugle ind – så kommer natten her."}</td></tr>`;
  const ch = chosen();
  $("[data-nights-note]").textContent = nights.length ? `${ch.length} af ${list.length} viste nætter valgt (${nights.length} i alt i projektet).` : "";
  $("[data-range]").textContent = ch.length ? (ch.length === 1 ? nightLabel(ch[0].night) : `${nightLabel(ch[ch.length - 1].night)} – ${nightLabel(ch[0].night)}`) : "";
  totals.refresh();
}

// the totals component sums "recordings": one per night, starting at noon of its date, with the entries' offsets
function asRecs() {
  return chosen().slice().reverse().map((n) => {
    const [y, m, d] = n.night.split("-").map(Number);
    const start = new Date(y, m - 1, d, 12, 0, 0);
    return { start, name: n.night, night: n.night, entries: n.entries.map((e) => ({ t: (e.at - start.getTime()) / 1000, sp: e.sp, calls: e.calls, birds: e.birds })) };
  });
}
const totals = mountTotals($("[data-totals]"), asRecs, { byNight: true, nightLabel });

projSel.addEventListener("change", () => { setActiveProject(projSel.value); selected = new Set(); store.set(SEL_KEY, null); load(); });
$("[data-from]").addEventListener("change", (e) => { range.from = e.target.value; store.set(RANGE_KEY, range); render(); });
$("[data-to]").addEventListener("change", (e) => { range.to = e.target.value; store.set(RANGE_KEY, range); render(); });
$("[data-nights]").addEventListener("change", (e) => {
  const tr = e.target.closest("[data-night]");
  if (!tr) return;
  if (e.target.checked) selected.add(tr.dataset.night); else selected.delete(tr.dataset.night);
  render();
});
$("[data-nights]").addEventListener("click", async (e) => {
  if (!e.target.closest("[data-del]")) return;
  const night = e.target.closest("[data-night]").dataset.night;
  if (!confirm(`Slet alle indtastninger fra natten ${nightLabel(night)} i dette projekt? Lydfilerne røres ikke.`)) return;
  await deleteNight(activeProject(), night);
  selected.delete(night);
  load();
});
$$("[data-sel]").forEach((b) => b.addEventListener("click", () => {
  const list = shown();
  if (b.dataset.sel === "all") selected = new Set(list.map((n) => n.night));
  if (b.dataset.sel === "none") selected = new Set();
  if (b.dataset.sel === "last" && list.length) selected = new Set([list[0].night]);
  render();
}));

window.addEventListener("nattraek:synced", load);
window.addEventListener("nattraek:project", load);
startSync().catch(() => {});
adoptOldRecordings().finally(load);
