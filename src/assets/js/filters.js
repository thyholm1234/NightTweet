// Filtering of model detections: thresholds, birds only, geo filter (BirdNET's location/week model),
// species lists, night only (sun position), hits in a row, minimum hits per species and merging
// of windows into call events. Detections are stored raw, so filters apply instantly afterwards.
import { store } from "./common.js";
import { DK_SPECIES, speciesKey } from "./species.js";
import { listModels, geoScores, birdnetWeek } from "./models.js";

export const FILTER_KEY = "nattraek.filters";
export const DEFAULTS = {
  threshold: 0.5,
  sensitivity: 1,
  perSpecies: "",              // lines "Rødvingedrossel = 0.3"
  onlyBirds: true,
  classes: ["bird"],             // bird | amphibian | insect | mammal | other
  topOnly: false,
  geo: { on: true, lat: null, lon: null, place: "", week: "auto", thresh: 0.03, model: "" },   // no position: DK_CENTER
  list: { mode: "off", names: "" },   // off | include | exclude | dk
  time: { mode: "all", from: "18:00", to: "08:00", twilight: -6 },  // all | night | hours
  consecutive: 1,
  minHits: 1,
  merge: true,
  mergeGap: 1,
  lowHz: 0,
  highHz: 0,
  overlap: 0,
};

const clone = (o) => JSON.parse(JSON.stringify(o));
function deepMerge(base, over) {
  const out = clone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object") out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}
export const filters = {
  get: () => deepMerge(DEFAULTS, store.get(FILTER_KEY, {})),
  set: (v) => { store.set(FILTER_KEY, v); window.dispatchEvent(new CustomEvent("nattraek:filters")); },
  update(patch) { const v = deepMerge(this.get(), patch); this.set(v); return v; },
  reset() { this.set(clone(DEFAULTS)); },
};

// ---------------------------------------------------------------- sun
/** Sun altitude in degrees at a moment and place (accurate to a fraction of a degree). */
export function sunAltitude(date, lat, lon) {
  const rad = Math.PI / 180;
  const d = date.getTime() / 86400000 - 10957.5;            // days since 2000-01-01 12:00 UTC
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const H = (gmst * 15 + lon) * rad - ra;
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(H)) / rad;
}
/** Sunset and the following sunrise (or twilight times) around the evening of `date`. */
export function nightTimes(date, lat, lon, alt = -0.833) {
  const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0);
  if (date.getHours() < 12) noon.setDate(noon.getDate() - 1);
  let set = null, rise = null, prev = sunAltitude(noon, lat, lon);
  for (let m = 2; m <= 24 * 60; m += 2) {
    const t = new Date(noon.getTime() + m * 60000);
    const a = sunAltitude(t, lat, lon);
    if (!set && prev >= alt && a < alt) set = t;
    else if (set && prev < alt && a >= alt) { rise = t; break; }
    prev = a;
  }
  return { set, rise };
}

// ---------------------------------------------------------------- geo
/** Used by the geo filter until the user gives a position: the middle of Denmark (the app is made for Danish nocmig). */
export const DK_CENTER = { lat: 56.0, lon: 10.5 };
export const hasPosition = (g) => g.lat != null && g.lat !== "" && g.lon != null && g.lon !== "";

/** Species expected at the chosen place and week according to the geo model. */
export async function computeGeoSet(f, start, classifier) {
  let g = f.geo;
  if (!g.on) return { set: null, note: "" };
  const fallback = !hasPosition(g);
  if (fallback) g = { ...g, lat: DK_CENTER.lat, lon: DK_CENTER.lon };
  const models = await listModels();
  const geos = models.filter((m) => m.kind === "geo");
  const id = (m) => m.nativeId || m.catalogId || (m.meta && m.meta.catalogId) || "";
  const cid = classifier ? id(classifier) : "";
  // automatic: BirdNET V2.4 keeps its own geomodel; everything else uses the newest (most species) when it is there
  const geo = geos.find((m) => m.name === g.model)
    || ((cid === "birdnet-v2.4" || cid === "frognet-v1.0.2") && geos.find((m) => id(m) === "birdnet-geo-v2.4"))
    || geos.find((m) => id(m) === "birdnet-geo-v4.1")
    || geos[0];
  if (!geo) return { set: null, note: "Geofilter: indlæs BirdNET's geomodel under Modeller og filtre" };
  const week = g.week === "auto" ? birdnetWeek(start || new Date()) : g.week === "year" ? -1 : +g.week;
  const scores = await geoScores(geo, +g.lat, +g.lon, week);
  const labels = geo.labels && geo.labels.length ? geo.labels : classifier && classifier.profile === "birdnet" ? classifier.labels : [];
  if (!labels.length) return { set: null, note: "Geofilter: geomodellen mangler en artsliste" };
  // `known`: the species the geomodel has an opinion on. Others (frogs in FrogNET and Perch, background classes,
  // a species missing from its list) are not removed by the geo filter
  const set = new Set(), known = new Set(), ranked = [];
  labels.forEach((l, i) => { if (i < scores.length) known.add(speciesKey(l)); if (scores[i] >= g.thresh) { set.add(speciesKey(l)); ranked.push([l, scores[i]]); } });
  set.known = known;
  ranked.sort((a, b) => b[1] - a[1]);
  return { set, week, model: geo.name, ranked, fallback,
    note: `Geofilter: ${set.size} arter forventet (uge ${week < 0 ? "hele året" : week})${fallback ? " i Danmark – angiv dit eget sted under Modeller og filtre" : ""}` };
}

// ---------------------------------------------------------------- filtering
/**
 * Per-species rules, one per line: "Rødvingedrossel = 0.3", "Hjejle = 40 % ; 15/8-31/10", "Natravn ; 1/5-31/8"
 * (threshold optional, date range optional, day/month). Returns Map(key → { thr, range:[m1,d1,m2,d2] | null }).
 */
export function speciesRules(text) {
  const out = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*([^=;:\d][^=;:]*?)\s*(?:[=:]\s*([0-9]*[.,]?[0-9]+)\s*%?)?\s*(?:[;,]?\s*(\d{1,2})[\/.](\d{1,2})\s*[-–]\s*(\d{1,2})[\/.](\d{1,2}))?\s*$/);
    if (!m || (m[2] === undefined && m[3] === undefined)) continue;
    let thr = null;
    if (m[2] !== undefined) { thr = parseFloat(m[2].replace(",", ".")); if (thr > 1) thr /= 100; }
    out.set(speciesKey(m[1]), { thr, range: m[3] ? [+m[3], +m[4], +m[5], +m[6]] : null });
  }
  return out;
}
/** Is a date inside a day/month range (the range may wrap over New Year)? range = [d1, m1, d2, m2] */
export function inRange(date, range) {
  if (!range) return true;
  const v = (date.getMonth() + 1) * 100 + date.getDate();
  const a = range[1] * 100 + range[0], b = range[3] * 100 + range[2];
  return a <= b ? v >= a && v <= b : v >= a || v <= b;
}
function parsePerSpecies(text) {
  const m = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const mm = line.match(/^\s*(.+?)\s*[=:;]\s*([0-9]*[.,]?[0-9]+)\s*%?\s*$/);
    if (!mm) continue;
    let v = parseFloat(mm[2].replace(",", "."));
    if (v > 1) v /= 100;
    m.set(speciesKey(mm[1]), v);
  }
  return m;
}
function listSet(f) {
  if (f.list.mode === "dk") return new Set(DK_SPECIES.map(([s]) => s.toLowerCase()));
  if (f.list.mode === "include" || f.list.mode === "exclude") {
    const s = new Set();
    for (const line of String(f.list.names || "").split(/[\r\n,;]+/)) { const t = line.trim(); if (t) s.add(speciesKey(t)); }
    return s;
  }
  return null;
}
const minutesOf = (hhmm) => { const [h, m] = String(hhmm || "0:0").split(":").map(Number); return (h || 0) * 60 + (m || 0); };

/**
 * Filter raw detections. ctx: { settings, start: Date, geoSet: Set|null, step }.
 * Returns { kept, removed: {reason: count}, total, perSpecies: [[label, n, maxConf]] }.
 */
export function applyFilters(dets, ctx = {}) {
  const f = ctx.settings || filters.get();
  const removed = { threshold: 0, nonBird: 0, geo: 0, list: 0, time: 0, top: 0, run: 0, hits: 0 };
  const sens = +f.sensitivity || 1;
  const per = parsePerSpecies(f.perSpecies);
  const lst = listSet(f);
  const startMs = ctx.start ? ctx.start.getTime() : null;
  const lat = f.geo.lat !== null && f.geo.lat !== "" ? +f.geo.lat : null;
  const lon = f.geo.lon !== null && f.geo.lon !== "" ? +f.geo.lon : null;
  const night = f.time.mode === "night" && lat != null && lon != null;
  const hours = f.time.mode === "hours" || (f.time.mode === "night" && !night);
  const hFrom = minutesOf(f.time.from), hTo = minutesOf(f.time.to);

  let out = [];
  for (const d of dets) {
    let conf = d.conf;
    if (sens !== 1) { const c = Math.min(Math.max(conf, 1e-6), 1 - 1e-6); conf = 1 / (1 + Math.exp(-sens * Math.log(c / (1 - c)))); }
    const key = d.sci ? d.sci.toLowerCase() : speciesKey(d.label);
    const thr = per.has(key) ? per.get(key) : f.threshold;
    // a hit the person confirmed or corrected (d.ok) is always shown
    if (conf < thr && !d.ok) { removed.threshold++; continue; }
    if (f.onlyBirds && d.nb) { removed.nonBird++; continue; }
    if (ctx.geoSet && d.sci && !d.ok && !ctx.geoSet.has(key) && (!ctx.geoSet.known || ctx.geoSet.known.has(key))) { removed.geo++; continue; }
    if (lst) {
      const inList = lst.has(key);
      if (f.list.mode === "exclude" ? inList : !inList) { removed.list++; continue; }
    }
    if (startMs != null && (night || hours)) {
      const at = new Date(startMs + (d.t + d.dur / 2) * 1000);
      let ok;
      if (night) ok = sunAltitude(at, lat, lon) < +f.time.twilight;
      else { const m = at.getHours() * 60 + at.getMinutes(); ok = hFrom <= hTo ? m >= hFrom && m < hTo : m >= hFrom || m < hTo; }
      if (!ok) { removed.time++; continue; }
    }
    out.push({ ...d, conf, key });
  }

  if (f.topOnly) {
    const best = new Map();
    for (const d of out) { const b = best.get(d.t); if (!b || d.conf > b.conf) best.set(d.t, d); }
    removed.top = out.length - best.size;
    out = [...best.values()];
  }

  // runs: same species in windows that touch (gap ≤ mergeGap s)
  const gap = Math.max(0, +f.mergeGap || 0) + 1e-3;
  const bySp = new Map();
  // per species and model: hits of two models are never merged into one event
  for (const d of out) { const k = d.key + "|" + (d.m || ""); if (!bySp.has(k)) bySp.set(k, []); bySp.get(k).push(d); }
  let runs = [];
  for (const list of bySp.values()) {
    list.sort((a, b) => a.t - b.t);
    let run = [list[0]];
    for (let i = 1; i < list.length; i++) {
      const p = run[run.length - 1];
      if (list[i].t - p.t <= p.dur + gap) run.push(list[i]);
      else { runs.push(run); run = [list[i]]; }
    }
    runs.push(run);
  }
  const need = Math.max(1, +f.consecutive || 1);
  if (need > 1) runs = runs.filter((r) => { if (r.length >= need) return true; removed.run += r.length; return false; });
  const minHits = Math.max(1, +f.minHits || 1);
  if (minHits > 1) {
    const count = new Map();
    for (const r of runs) count.set(r[0].key, (count.get(r[0].key) || 0) + r.length);
    runs = runs.filter((r) => { if (count.get(r[0].key) >= minHits) return true; removed.hits += r.length; return false; });
  }

  let kept;
  if (f.merge) {
    kept = runs.map((r) => {
      const best = r.reduce((a, b) => (b.conf > a.conf ? b : a));
      const last = r[r.length - 1];
      return { ...best, t: r[0].t, dur: +(last.t + last.dur - r[0].t).toFixed(3), n: r.length };
    });
  } else kept = runs.flat().map((d) => ({ ...d, n: 1 }));
  kept.sort((a, b) => a.t - b.t || b.conf - a.conf);

  const ps = new Map();
  for (const d of kept) { const p = ps.get(d.key) || [d.label, 0, 0]; p[1]++; p[2] = Math.max(p[2], d.conf); ps.set(d.key, p); }
  const perSpecies = [...ps.values()].sort((a, b) => b[1] - a[1]);
  return { kept, removed, total: dets.length, perSpecies };
}

export const REMOVED_TEXT = {
  threshold: "under tærskel", nonBird: "ikke fugle", geo: "uden for område/sæson", list: "artsliste",
  time: "uden for tidsrum", top: "ikke bedste art", run: "for få i træk", hits: "for få pr. art",
};
export function removedSummary(removed) {
  return Object.entries(removed).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${REMOVED_TEXT[k]}`).join(" · ");
}
