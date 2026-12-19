// Statistics from the person's own database: per species and in total, per night, for the chosen project.
import { esc, download, toast } from "./common.js";
import { projectEntries, listProjects, activeProject, deleteNight, exportAll, importAll } from "./db.js";

const num = (e) => (Number(e.birds) > 0 ? Number(e.birds) : Number(e.calls) || 0);   // birds when estimated, else calls

export function summarise(entries) {
  const nights = new Map(), species = new Map();
  const tot = { entries: 0, calls: 0, birds: 0, count: 0 };
  for (const e of entries) {
    const c = num(e);
    tot.entries++; tot.calls += e.calls || 0; tot.birds += e.birds || 0; tot.count += c;
    const n = nights.get(e.night) || { night: e.night, entries: 0, count: 0, calls: 0, birds: 0, species: new Set(), by: new Map() };
    n.entries++; n.count += c; n.calls += e.calls || 0; n.birds += e.birds || 0; n.species.add(e.sp); n.by.set(e.sp, (n.by.get(e.sp) || 0) + c);
    nights.set(e.night, n);
    const s = species.get(e.sp) || { sp: e.sp, entries: 0, count: 0, calls: 0, birds: 0, nights: new Set(), first: Infinity, last: 0, best: { n: 0, night: "" } };
    s.entries++; s.count += c; s.calls += e.calls || 0; s.birds += e.birds || 0; s.nights.add(e.night);
    s.first = Math.min(s.first, e.at); s.last = Math.max(s.last, e.at);
    species.set(e.sp, s);
  }
  for (const n of nights.values()) for (const [sp, v] of n.by) { const s = species.get(sp); if (v > s.best.n) s.best = { n: v, night: n.night }; }
  return {
    tot, nights: [...nights.values()].sort((a, b) => a.night.localeCompare(b.night)),
    species: [...species.values()].sort((a, b) => b.count - a.count || a.sp.localeCompare(b.sp, "da")),
  };
}
const fmtNight = (n) => { const [y, m, d] = n.split("-"); return `${d}/${m}/${y}`; };

/** Bars per night through the season (gaps are nights without entries) for one species or all. */
export function seasonChart(nights, sp) {
  if (!nights.length) return "";
  const day = (n) => Date.UTC(+n.slice(0, 4), +n.slice(5, 7) - 1, +n.slice(8, 10)) / 864e5;
  const first = day(nights[0].night), last = day(nights[nights.length - 1].night);
  const span = Math.max(1, last - first + 1);
  const val = (n) => (sp ? n.by.get(sp) || 0 : n.count);
  const max = Math.max(1, ...nights.map(val));
  const W = 720, H = 160, padL = 34, padB = 22, padT = 10, bw = Math.max(1, Math.min(18, (W - padL) / span - 1));
  const x = (n) => padL + ((day(n.night) - first) / span) * (W - padL);
  const y = (v) => padT + (H - padB - padT) * (1 - v / max);
  const ticks = [0, Math.round(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const months = [];
  for (let d = first; d <= last; d++) { const dt = new Date(d * 864e5); if (dt.getUTCDate() === 1 || d === first) months.push([d, dt]); }
  const MON = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];
  return `<svg class="st-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(sp || "Alle arter")} pr. nat gennem sæsonen">
    ${ticks.map((t) => `<line x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}" class="st-grid"/><text x="${padL - 4}" y="${y(t) + 4}" text-anchor="end">${t}</text>`).join("")}
    ${nights.map((n) => { const v = val(n); return v ? `<rect x="${x(n)}" y="${y(v)}" width="${bw}" height="${H - padB - y(v)}" rx="1"><title>${fmtNight(n.night)}: ${v}</title></rect>` : ""; }).join("")}
    ${months.map(([d, dt]) => `<text x="${padL + ((d - first) / span) * (W - padL)}" y="${H - 6}">${dt.getUTCDate()}. ${MON[dt.getUTCMonth()]}</text>`).join("")}
  </svg>`;
}

export function mountStats(host) {
  let data = null, sel = "", chartSp = "";
  async function load() {
    const project = activeProject();
    const entries = await projectEntries(project);
    const p = (await listProjects()).find((x) => x.id === project);
    data = { project: p ? p.name : "Standard", entries, sum: summarise(entries) };
    draw();
  }
  function draw() {
    const { sum, project, entries } = data;
    if (!entries.length) { host.innerHTML = `<p class="muted">Ingen indtastninger i projektet <b>${esc(project)}</b> endnu. Når du gemmer indtastninger, lægges de automatisk i din egen database, samlet pr. nat.</p>${tools()}`; wire(); return; }
    const shown = sel ? sum.nights.filter((n) => n.night === sel) : sum.nights;
    const sub = sel ? summarise(entries.filter((e) => e.night === sel)) : sum;
    host.innerHTML = `
      <div class="st-head"><b>${esc(project)}</b>
        <label>Nat <select class="select" data-st-night><option value="">Alle nætter (${sum.nights.length})</option>${sum.nights.map((n) => `<option value="${n.night}"${n.night === sel ? " selected" : ""}>${fmtNight(n.night)}</option>`).join("")}</select></label>
      </div>
      <div class="st-cards">
        <div><b>${sub.species.length}</b><span>arter</span></div><div><b>${sub.tot.count}</b><span>individer/kald i alt</span></div>
        <div><b>${sub.tot.calls}</b><span>kald</span></div><div><b>${sub.tot.birds}</b><span>fugle (estimat)</span></div>
        <div><b>${sub.tot.entries}</b><span>indtastninger</span></div><div><b>${shown.length}</b><span>nætter</span></div>
      </div>
      <h3>Gennem sæsonen</h3>
      <label class="small">Art <select class="select" data-st-sp style="width:auto;display:inline-block"><option value="">Alle arter</option>${sum.species.map((x) => `<option${x.sp === chartSp ? " selected" : ""}>${esc(x.sp)}</option>`).join("")}</select></label>
      ${seasonChart(sum.nights, chartSp)}
      <h3>Pr. art</h3>
      <table class="tbl st-tbl"><caption class="sr-only">Statistik pr. art</caption>
        <thead><tr><th>Art</th><th class="r">Antal</th><th class="r">Kald</th><th class="r">Fugle</th><th class="r">Nætter</th><th class="r">Bedste nat</th><th>Første</th><th>Sidste</th></tr></thead>
        <tbody>${sub.species.map((s) => `<tr><td>${esc(s.sp)}</td><td class="r">${s.count}</td><td class="r">${s.calls}</td><td class="r">${s.birds}</td><td class="r">${s.nights.size}</td><td class="r">${s.best.n} (${fmtNight(s.best.night)})</td><td>${new Date(s.first).toLocaleString("da-DK", { dateStyle: "short", timeStyle: "short" })}</td><td>${new Date(s.last).toLocaleString("da-DK", { dateStyle: "short", timeStyle: "short" })}</td></tr>`).join("")}</tbody>
        <tfoot><tr><th>I alt</th><th class="r">${sub.tot.count}</th><th class="r">${sub.tot.calls}</th><th class="r">${sub.tot.birds}</th><th></th><th></th><th></th><th></th></tr></tfoot></table>
      <h3>Pr. nat</h3>
      <table class="tbl st-tbl"><caption class="sr-only">Statistik pr. nat</caption>
        <thead><tr><th>Nat</th><th class="r">Arter</th><th class="r">Antal</th><th class="r">Kald</th><th class="r">Fugle</th><th>Flest</th><th></th></tr></thead>
        <tbody>${shown.map((n) => { const top = [...n.by].sort((a, b) => b[1] - a[1])[0]; return `<tr><td>${fmtNight(n.night)}</td><td class="r">${n.species.size}</td><td class="r">${n.count}</td><td class="r">${n.calls}</td><td class="r">${n.birds}</td><td>${top ? esc(top[0]) + " (" + top[1] + ")" : ""}</td><td><button class="btn btn-sm" type="button" data-st-del="${n.night}" aria-label="Slet natten ${fmtNight(n.night)} fra databasen">Slet</button></td></tr>`; }).join("")}</tbody></table>
      ${tools()}`;
    wire();
  }
  const tools = () => `<div class="st-tools"><button class="btn btn-sm" type="button" data-st-csv>Eksportér statistik (CSV)</button> <button class="btn btn-sm" type="button" data-st-export>Eksportér min database (JSON)</button> <label class="btn btn-sm" for="st-import">Importér database …</label><input id="st-import" type="file" accept=".json,application/json" hidden data-st-import></div>`;
  function wire() {
    host.querySelector("[data-st-night]")?.addEventListener("change", (e) => { sel = e.target.value; draw(); });
    host.querySelector("[data-st-sp]")?.addEventListener("change", (e) => { chartSp = e.target.value; draw(); });
    host.querySelectorAll("[data-st-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm(`Slet alle indtastninger fra natten ${fmtNight(b.dataset.stDel)} i databasen? Optagelsens egne indtastninger påvirkes ikke, før du gemmer igen.`)) return;
      await deleteNight(activeProject(), b.dataset.stDel); toast("Natten er slettet fra databasen"); load();
    }));
    host.querySelector("[data-st-csv]")?.addEventListener("click", () => {
      const rows = ["nat;art;antal;kald;fugle"];
      for (const n of data.sum.nights) for (const [sp, v] of n.by) { const es = data.entries.filter((e) => e.night === n.night && e.sp === sp); rows.push([n.night, sp, v, es.reduce((a, e) => a + (e.calls || 0), 0), es.reduce((a, e) => a + (e.birds || 0), 0)].join(";")); }
      download(`statistik_${data.project}.csv`, "﻿" + rows.join("\n"), "text/csv");
    });
    host.querySelector("[data-st-export]")?.addEventListener("click", async () => download("nattraek-database.json", JSON.stringify(await exportAll()), "application/json"));
    host.querySelector("[data-st-import]")?.addEventListener("change", async (e) => {
      try { const r = await importAll(JSON.parse(await e.target.files[0].text())); toast(`Importeret: ${r.projects} projekter, ${r.entries} indtastninger`); load(); } catch (err) { toast("Kunne ikke importere: " + err.message, 6000); }
      e.target.value = "";
    });
  }
  window.addEventListener("nattraek:project", load);
  load();
  return { refresh: load };
}
