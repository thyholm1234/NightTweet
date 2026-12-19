// Night totals: whole recording, before/after midnight and per clock hour (as entered on Trektellen).
import { esc, fmtIsoDate, download, toast } from "./common.js";

const pad = (n) => String(n).padStart(2, "0");

/** Number counted for an entry: estimated birds, or calls when no estimate was given (optional). */
export function countOf(e, callsFallback) {
  const b = Number(e.birds) || 0;
  return b > 0 ? b : callsFallback ? Number(e.calls) || 0 : 0;
}

/**
 * @param recs  [{ start: Date, entries: [{ t, sp, calls, birds }] , name }]
 * @returns aggregated hours, species and sums
 */
export function computeTotals(recs, { callsFallback = true } = {}) {
  const hours = new Map();      // key → { key, start: Date, label }
  const cells = new Map();      // sp → Map(hourKey → {calls, birds, count})
  const perSp = new Map();      // sp → {calls, birds, count, before, after}
  const sum = { calls: 0, birds: 0, count: 0, entries: 0 };
  const before = { calls: 0, birds: 0, count: 0 }, after = { calls: 0, birds: 0, count: 0 };
  let firstMidnight = null;
  for (const rec of recs) {
    const start = new Date(rec.start);
    const midnight = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1, 0, 0, 0);
    if (!firstMidnight || midnight < firstMidnight) firstMidnight = midnight;
    for (const e of rec.entries || []) {
      const at = new Date(start.getTime() + e.t * 1000);
      const hs = new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours());
      const key = hs.getTime();
      if (!hours.has(key)) {
        const he = new Date(key + 3600e3);
        hours.set(key, { key, start: hs, label: `${pad(hs.getHours())}–${pad(he.getHours())}`, date: fmtIsoDate(hs), afterMidnight: at >= midnight });
      }
      const calls = Number(e.calls) || 0, birds = Number(e.birds) || 0, count = countOf(e, callsFallback);
      if (!cells.has(e.sp)) cells.set(e.sp, new Map());
      const row = cells.get(e.sp);
      const c = row.get(key) || { calls: 0, birds: 0, count: 0 };
      c.calls += calls; c.birds += birds; c.count += count; row.set(key, c);
      const s = perSp.get(e.sp) || { calls: 0, birds: 0, count: 0, before: 0, after: 0 };
      s.calls += calls; s.birds += birds; s.count += count;
      const side = at < midnight ? before : after;
      side.calls += calls; side.birds += birds; side.count += count;
      if (at < midnight) s.before += count; else s.after += count;
      perSp.set(e.sp, s);
      sum.calls += calls; sum.birds += birds; sum.count += count; sum.entries++;
    }
  }
  const hourList = Array.from(hours.values()).sort((a, b) => a.key - b.key);
  const species = Array.from(perSp.keys()).sort((a, b) => perSp.get(b).count - perSp.get(a).count || a.localeCompare(b, "da"));
  return { hours: hourList, species, cells, perSp, sum, before, after, firstMidnight };
}

/** CSV with one line per species per hour (date;from;to;species;count;calls;estimated birds). */
export function totalsCsv(t) {
  const lines = ["dato;fra;til;art;antal;kald;estimerede_fugle"];
  for (const h of t.hours) {
    const he = new Date(h.key + 3600e3);
    for (const sp of t.species) {
      const c = t.cells.get(sp).get(h.key);
      if (!c) continue;
      lines.push([h.date, `${pad(h.start.getHours())}:00`, `${pad(he.getHours())}:00`, sp, c.count, c.calls, c.birds].join(";"));
    }
  }
  lines.push("");
  lines.push(`total;;;;${t.sum.count};${t.sum.calls};${t.sum.birds}`);
  lines.push(`før midnat;;;;${t.before.count};${t.before.calls};${t.before.birds}`);
  lines.push(`efter midnat;;;;${t.after.count};${t.after.calls};${t.after.birds}`);
  return lines.join("\n");
}

/** Plain text grouped by hour – handy to type into Trektellen. */
export function totalsText(t) {
  const out = [];
  for (const h of t.hours) {
    const items = t.species.map((sp) => [sp, t.cells.get(sp).get(h.key)]).filter(([, c]) => c && c.count > 0);
    if (!items.length) continue;
    out.push(`${h.date} ${h.label}:00`);
    for (const [sp, c] of items) out.push(`  ${sp}: ${c.count}`);
  }
  out.push("", `Før midnat: ${t.before.count}`, `Efter midnat: ${t.after.count}`, `Hele natten: ${t.sum.count}`);
  return out.join("\n");
}

/** Render the totals view into `host`. `getRecs` returns the recordings to sum. */
export function mountTotals(host, getRecs, opts = {}) {
  let metric = "count";
  let callsFallback = opts.callsFallback ?? true;
  const draw = () => {
    const recs = getRecs();
    const t = computeTotals(recs, { callsFallback });
    const val = (c) => (c ? c[metric] : 0);
    const label = { count: "Antal (fugle, ellers kald)", calls: "Kald" }[metric];
    // several nights (the count page): species × night instead of species × hour
    const perNight = opts.byNight && recs.length > 1 ? recs.map((r) => ({ r, t: computeTotals([r], { callsFallback }) })) : null;
    let firstAfter = t.hours.findIndex((h) => h.afterMidnight);
    const head = t.hours.map((h, i) => `<th class="num${i === firstAfter ? " mid-line" : ""}" title="${esc(h.date)}">${esc(h.label)}</th>`).join("");
    const body = t.species.map((sp) => {
      const row = t.cells.get(sp);
      const tds = t.hours.map((h, i) => {
        const v = val(row.get(h.key));
        return `<td class="num${v ? (v >= 10 ? " hot" : "") : " zero"}${i === firstAfter ? " mid-line" : ""}">${v || "·"}</td>`;
      }).join("");
      const ps = t.perSp.get(sp);
      return `<tr><td>${esc(sp)}</td>${tds}<td class="num"><b>${ps[metric]}</b></td></tr>`;
    }).join("");
    const sums = t.hours.map((h, i) => {
      let v = 0; for (const sp of t.species) v += val(t.cells.get(sp).get(h.key));
      return `<td class="num${i === firstAfter ? " mid-line" : ""}">${v}</td>`;
    }).join("");
    host.innerHTML = `
      <div class="totals-top">
        <div class="stat"><b>${t.sum[metric]}</b><span>Hele natten</span><small>${t.sum.entries} indtastninger</small></div>
        <div class="stat"><b>${t.before[metric]}</b><span>Før midnat</span></div>
        <div class="stat"><b>${t.after[metric]}</b><span>Efter midnat</span></div>
        <div class="stat"><b>${t.species.length}</b><span>Arter</span><small>${t.hours.length} timer med fugle</small></div>
      </div>
      <div class="totals-tools">
        <div class="seg" role="group" aria-label="Vis">
          <button type="button" data-m="count" aria-pressed="${metric === "count"}">Antal</button>
          <button type="button" data-m="calls" aria-pressed="${metric === "calls"}">Kald</button>
        </div>
        <label class="small muted"><input type="checkbox" data-fallback ${callsFallback ? "checked" : ""}> Brug antal kald, hvor der ikke er estimeret fugle</label>
        <span style="flex:1"></span>
        <button class="btn btn-sm" type="button" data-copy>${perNight ? "Kopiér tal" : "Kopiér timetal"}</button>
        <button class="btn btn-sm btn-primary" type="button" data-csv>Hent CSV</button>
      </div>
      ${t.species.length && perNight ? nightMatrix() : t.species.length ? `<div class="tbl-wrap"><table class="tbl hour-matrix">
        <caption class="sr-only">${esc(label)} pr. art og time</caption>
        <thead><tr><th>Art</th>${head}<th class="num">I alt</th></tr></thead>
        <tbody>${body}<tr class="sum"><td>I alt</td>${sums}<td class="num">${t.sum[metric]}</td></tr></tbody>
      </table></div>
      <p class="small muted">Timer er hele klokketimer i lokal tid (fx 22–23 = 22:00–23:00), som på Trektellen. Den lilla streg markerer midnat.</p>`
        : `<p class="muted">Ingen indtastninger endnu. Gem fugle i panelet til højre, så kommer tallene her.</p>`}`;
    function nightMatrix() {
      const nl = opts.nightLabel || ((x) => x);
      const head = perNight.map(({ r }) => `<th class="num" title="${esc(nl(r.night || r.name))}">${esc((r.night || r.name).slice(5).split("-").reverse().join("/"))}</th>`).join("");
      const rows = t.species.map((sp) => `<tr><td>${esc(sp)}</td>${perNight.map(({ t: nt }) => { const v = nt.perSp.get(sp) ? nt.perSp.get(sp)[metric] : 0; return `<td class="num${v ? (v >= 10 ? " hot" : "") : " zero"}">${v || "·"}</td>`; }).join("")}<td class="num"><b>${t.perSp.get(sp)[metric]}</b></td></tr>`).join("");
      const sums = perNight.map(({ t: nt }) => `<td class="num">${nt.sum[metric]}</td>`).join("");
      return `<div class="tbl-wrap"><table class="tbl hour-matrix">
        <caption class="sr-only">${esc(label)} pr. art og nat</caption>
        <thead><tr><th>Art</th>${head}<th class="num">I alt</th></tr></thead>
        <tbody>${rows}<tr class="sum"><td>I alt</td>${sums}<td class="num">${t.sum[metric]}</td></tr></tbody>
      </table></div>
      <p class="small muted">Én kolonne pr. nat (dato for aftenen). Vælg én nat for at se timetallene til Trektellen.</p>`;
    }
    host.querySelectorAll("[data-m]").forEach((b) => b.addEventListener("click", () => { metric = b.dataset.m; draw(); }));
    host.querySelector("[data-fallback]").addEventListener("change", (e) => { callsFallback = e.target.checked; draw(); });
    host.querySelector("[data-csv]").addEventListener("click", () => {
      const first = recs[0];
      const d = first ? fmtIsoDate(new Date(first.start)) : "nat";
      if (perNight) download(`nattraek_naetter_${d}.csv`, ["nat;art;antal;kald", ...perNight.flatMap(({ r, t: nt }) => nt.species.map((sp) => [r.night || r.name, sp, nt.perSp.get(sp).count, nt.perSp.get(sp).calls].join(";")))].join("\n"));
      else download(`nattraek_timetal_${d}.csv`, totalsCsv(t));
    });
    host.querySelector("[data-copy]").addEventListener("click", async () => {
      const text = perNight ? perNight.map(({ r, t: nt }) => [`${r.night || r.name}:`, ...nt.species.map((sp) => `  ${sp}: ${nt.perSp.get(sp)[metric]}`)].join("\n")).join("\n") : totalsText(t);
      try { await navigator.clipboard.writeText(text); toast(perNight ? "Tal kopieret" : "Timetal kopieret"); } catch { toast("Kunne ikke kopiere – brug CSV i stedet"); }
    });
  };
  draw();
  return { refresh: draw };
}
