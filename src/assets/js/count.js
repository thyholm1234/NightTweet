// Count page: pick saved recordings and show night / midnight / hourly totals.
import { $, $$, esc, store, initShell, fmtClock, fmtDate } from "./common.js";
import { mountTotals } from "./totals.js";
import { startSync, queue as syncQueue } from "./sync.js";

initShell();

const SEL_KEY = "nattraek.countSel";

function loadRecs() {
  const idx = store.get("nattraek.recs", []);
  return idx.map((key) => ({ key, ...(store.get("nattraek.rec." + key, null) || {}) }))
    .filter((r) => r.start)
    .sort((a, b) => new Date(a.start) - new Date(b.start));
}

let recs = loadRecs();
let selected = new Set(store.get(SEL_KEY, null) || recs.map((r) => r.key));

function sums(r) {
  let calls = 0, birds = 0;
  for (const e of r.entries || []) { calls += Number(e.calls) || 0; birds += Number(e.birds) || 0; }
  return { calls, birds, n: (r.entries || []).length };
}

function renderList() {
  const body = $("[data-recs] tbody");
  if (!recs.length) {
    body.innerHTML = `<tr><td colspan="8" class="muted">Ingen optagelser endnu. Åbn en lydfil (eller demo-natten) i analysen og tast fugle ind – så dukker den op her.</td></tr>`;
  } else {
    body.innerHTML = recs.map((r) => {
      const s = new Date(r.start), e = new Date(s.getTime() + (r.duration || 0) * 1000), t = sums(r);
      return `<tr data-key="${esc(r.key)}">
        <td><input type="checkbox" ${selected.has(r.key) ? "checked" : ""} aria-label="Medtag ${esc(r.name)}"></td>
        <td><b>${esc(r.name || r.key)}</b>${r.manualStart ? ' <span class="small muted">(starttid rettet)</span>' : ""}</td>
        <td>${esc(fmtDate(s))} ${esc(fmtClock(s))}</td>
        <td>${esc(fmtClock(e))}</td>
        <td class="num">${t.n}</td><td class="num">${t.calls}</td><td class="num">${t.birds}</td>
        <td class="num"><button class="btn btn-sm btn-danger" type="button" data-del>Slet</button></td>
      </tr>`;
    }).join("");
  }
  const chosen = recs.filter((r) => selected.has(r.key));
  $("[data-recs-note]").textContent = recs.length ? `${chosen.length} af ${recs.length} optagelser valgt. Optællingerne gemmes kun i denne browser.` : "";
  if (chosen.length) {
    const a = new Date(chosen[0].start);
    const last = chosen[chosen.length - 1];
    const b = new Date(new Date(last.start).getTime() + (last.duration || 0) * 1000);
    $("[data-range]").textContent = `${fmtDate(a)} ${fmtClock(a)} – ${fmtDate(b)} ${fmtClock(b)}`;
  } else $("[data-range]").textContent = "";
}

const totals = mountTotals($("[data-totals]"), () => recs.filter((r) => selected.has(r.key)));

function refresh() {
  store.set(SEL_KEY, [...selected]);
  renderList();
  totals.refresh();
}

$("[data-recs]").addEventListener("change", (e) => {
  const tr = e.target.closest("[data-key]");
  if (!tr) return;
  if (e.target.checked) selected.add(tr.dataset.key); else selected.delete(tr.dataset.key);
  refresh();
});
$("[data-recs]").addEventListener("click", (e) => {
  if (!e.target.closest("[data-del]")) return;
  const key = e.target.closest("[data-key]").dataset.key;
  const r = recs.find((x) => x.key === key);
  if (!confirm(`Slet optællingen for “${r ? r.name : key}”? Selve lydfilen røres ikke.`)) return;
  localStorage.removeItem("nattraek.rec." + key);
  syncQueue("rec", key, null);
  store.set("nattraek.recs", store.get("nattraek.recs", []).filter((k) => k !== key));
  selected.delete(key);
  recs = loadRecs();
  refresh();
});
$$("[data-sel]").forEach((b) => b.addEventListener("click", () => {
  const how = b.dataset.sel;
  if (how === "all") selected = new Set(recs.map((r) => r.key));
  if (how === "none") selected = new Set();
  if (how === "night" && recs.length) {
    // the latest recording plus every recording that starts within 18 h before it ends (same night)
    const last = recs[recs.length - 1];
    const lastStart = new Date(last.start).getTime();
    selected = new Set(recs.filter((r) => lastStart - new Date(r.start).getTime() < 18 * 3600e3).map((r) => r.key));
  }
  refresh();
}));

window.addEventListener("storage", (e) => { if (e.key && e.key.startsWith("nattraek.rec")) { recs = loadRecs(); refresh(); } });
window.addEventListener("nattraek:synced", () => { recs = loadRecs(); refresh(); });
startSync().catch(() => {});

refresh();
