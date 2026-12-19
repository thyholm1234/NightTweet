// The person's own database (IndexedDB, stays in this browser): projects, every entry grouped per night,
// per-recording embeddings and trained classifiers. Export/import as one JSON file for backup or sharing.
// On a Nattræk server every change is also queued for the person's account (sync.js); embeddings are not synced.
import { queue } from "./sync.js";
const NAME = "nattraek-user", VER = 1;
let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore("projects", { keyPath: "id" });
      const e = db.createObjectStore("entries", { keyPath: "id" });
      e.createIndex("project", "project"); e.createIndex("rec", "rec");
      db.createObjectStore("embeddings", { keyPath: "key" });
      db.createObjectStore("classifiers", { keyPath: "id" });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
async function tx(stores, mode, fn) {
  const db = await open();
  const t = db.transaction(stores, mode);
  const out = await fn(...[].concat(stores).map((s) => t.objectStore(s)));
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
  return out;
}

// ---------------------------------------------------------------- projects
const PKEY = "nattraek.project";
export const activeProject = () => localStorage.getItem(PKEY) || "default";
export function setActiveProject(id) { localStorage.setItem(PKEY, id); window.dispatchEvent(new CustomEvent("nattraek:project")); }
export async function listProjects() {
  let list = await tx("projects", "readonly", (s) => wrap(s.getAll()));
  if (!list.some((p) => p.id === "default")) {
    const p = { id: "default", name: "Standard", created: Date.now() };
    await tx("projects", "readwrite", (s) => wrap(s.put(p)));
    queue("project", p.id, p, 1);   // never wins over the account's own (renamed) default project
    list = await tx("projects", "readonly", (s) => wrap(s.getAll()));
  }
  return list.sort((a, b) => a.created - b.created);
}
export async function createProject(name) {
  const p = { id: "p" + Date.now().toString(36), name: name.trim().slice(0, 60) || "Projekt", created: Date.now(), updated: Date.now() };
  await tx("projects", "readwrite", (s) => wrap(s.put(p)));
  queue("project", p.id, p, p.updated);
  return p;
}
export async function renameProject(id, name) {
  await tx("projects", "readwrite", async (s) => {
    const p = await wrap(s.get(id));
    if (p) { p.name = name.trim().slice(0, 60) || p.name; p.updated = Date.now(); await wrap(s.put(p)); queue("project", p.id, p, p.updated); }
  });
}

// ---------------------------------------------------------------- entries per night
/** A night is named after the evening it starts: before noon counts for the day before. */
export function nightOf(ms) {
  const d = new Date(ms);
  if (d.getHours() < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** Replace everything stored for one recording with its current entries. */
export async function syncEntries(project, recKey, recName, start, entries) {
  const t0 = new Date(start).getTime();
  await tx("entries", "readwrite", async (s) => {
    const old = new Set(await wrap(s.index("rec").getAllKeys(recKey)));
    const now = new Set();
    for (const e of entries) {
      const at = t0 + e.t * 1000;
      const row = { id: `${recKey}|${e.id}`, project, rec: recKey, recName, at, night: nightOf(at), sp: e.sp, calls: e.calls || 0, birds: e.birds || 0, note: e.note || "" };
      now.add(row.id);
      const before = old.has(row.id) ? await wrap(s.get(row.id)) : null;
      s.put(row);
      if (!before || JSON.stringify(before) !== JSON.stringify(row)) queue("entry", row.id, row);
    }
    for (const k of old) if (!now.has(k)) { s.delete(k); queue("entry", k, null); }
  });
}
export const projectEntries = (project) => tx("entries", "readonly", (s) => wrap(s.index("project").getAll(project)));
export async function deleteNight(project, night) {
  await tx("entries", "readwrite", async (s) => {
    for (const e of await wrap(s.index("project").getAll(project))) if (e.night === night) { s.delete(e.id); queue("entry", e.id, null); }
  });
}

// ---------------------------------------------------------------- embeddings and classifiers
export const putEmbeddings = (rec) => tx("embeddings", "readwrite", (s) => wrap(s.put(rec)));
export const getEmbeddings = (key) => tx("embeddings", "readonly", (s) => wrap(s.get(key)));
export async function putClassifier(c) {
  c.updated = Date.now();
  await tx("classifiers", "readwrite", (s) => wrap(s.put(c)));
  queue("classifier", c.id, c, c.updated);
}
export const listClassifiers = () => tx("classifiers", "readonly", (s) => wrap(s.getAll()));
export async function deleteClassifier(id) {
  await tx("classifiers", "readwrite", (s) => wrap(s.delete(id)));
  queue("classifier", id, null);
}

// ---------------------------------------------------------------- for sync.js (no queueing)
export const putRaw = (store, obj) => tx(store, "readwrite", (s) => wrap(s.put(obj)));
export const deleteRaw = (store, id) => tx(store, "readwrite", (s) => wrap(s.delete(id)));
export const allEntries = () => tx("entries", "readonly", (s) => wrap(s.getAll()));
/** Another account logs in on this browser: drop the previous person's synced data (it is on the server). */
export async function clearSynced() {
  await tx(["projects", "entries", "classifiers", "embeddings"], "readwrite", (p, e, c, m) => { p.clear(); e.clear(); c.clear(); m.clear(); });
  for (const k of Object.keys(localStorage)) if (k.startsWith("nattraek.rec.")) localStorage.removeItem(k);
  localStorage.removeItem("nattraek.recs");
}

// ---------------------------------------------------------------- backup
export async function exportAll() {
  const out = { format: "nattraek-db", version: 1, exported: new Date().toISOString() };
  out.projects = await listProjects();
  out.entries = await tx("entries", "readonly", (s) => wrap(s.getAll()));
  out.classifiers = await listClassifiers();
  return out;
}
export async function importAll(obj) {
  if (!obj || obj.format !== "nattraek-db") throw new Error("Det er ikke en Nattræk-database");
  await tx(["projects", "entries", "classifiers"], "readwrite", async (p, e, c) => {
    for (const x of obj.projects || []) { p.put(x); queue("project", x.id, x, x.updated || 1); }
    for (const x of obj.entries || []) { e.put(x); queue("entry", x.id, x, 1); }
    for (const x of obj.classifiers || []) { c.put(x); queue("classifier", x.id, x, x.updated || 1); }
  });
  return { projects: (obj.projects || []).length, entries: (obj.entries || []).length };
}
