// Sync of the person's own data with a Nattræk server: projects, entries per night, analysed recordings
// (detections, start time, own entries) and trained classifiers. Audio never leaves the computer; the browser keeps
// working on its own copy (IndexedDB/localStorage) and this module mirrors changes both ways.
//
// Writes are queued (`queue`) and sent in batches; `startSync` pulls what changed on the server since the last pull
// (`seq`), on start, every minute while the page is visible and when it becomes visible again. The newest write wins
// (`updated`, set by the browser that made the change). Static hosting and the desktop app: nothing happens.
import { store } from "./common.js";
import { detect, transport, serverInfo } from "./transport/index.js";
import * as db from "./db.js";

const SYNC_KEY = "nattraek.sync";        // {user, seq} – whose data this browser holds and how far it has pulled
const pending = new Map();               // "kind|id" → {kind, id, body, updated}
let timer = 0, running = null, on = null, seq = 0;

const server = () => { const T = transport(); const s = serverInfo(); return T && T.kind === "server" && s && s.authenticated ? T : null; };

/** Remembers a change for the server. `body` null deletes; `updated` defaults to now. */
export function queue(kind, id, body, updated = Date.now()) {
  if (on === false) return;
  pending.set(kind + "|" + id, { kind, id, body: body === undefined ? null : body, updated });
  clearTimeout(timer);
  timer = setTimeout(() => flush().catch(() => {}), 1500);
}

/** Sends the queued changes (in batches of at most ~4 MB). */
export async function flush(keepalive = false) {
  await detect().catch(() => null);
  const T = server();
  if (!T) { on = false; pending.clear(); return; }
  while (pending.size) {
    const batch = []; let bytes = 0;
    for (const [k, d] of pending) {
      const n = JSON.stringify(d.body).length;
      if (batch.length && bytes + n > 4 << 20) break;
      batch.push(d); bytes += n; pending.delete(k);
      if (keepalive && bytes > 48 << 10) break;   // keepalive requests must stay below 64 KB
    }
    try { await T.dataPush(batch, keepalive); }
    catch (err) { for (const d of batch) if (!pending.has(d.kind + "|" + d.id)) pending.set(d.kind + "|" + d.id, d); throw err; }
    if (keepalive) break;
  }
}

async function apply(docs) {
  const recs = new Set(store.get("nattraek.recs", []));
  for (const d of docs) {
    if (d.kind === "rec") {
      if (d.body) { store.set("nattraek.rec." + d.id, d.body); recs.add(d.id); }
      else { localStorage.removeItem("nattraek.rec." + d.id); recs.delete(d.id); }
    } else {
      const st = { project: "projects", entry: "entries", classifier: "classifiers" }[d.kind];
      if (!st) continue;
      if (d.body) await db.putRaw(st, d.body); else await db.deleteRaw(st, d.id);
    }
  }
  store.set("nattraek.recs", [...recs]);
}

async function pull() {
  const T = server(); if (!T) return 0;
  let n = 0;
  for (;;) {
    const r = await T.dataPull(seq);
    if (r.docs.length) { await apply(r.docs); n += r.docs.length; }
    seq = r.seq;
    store.set(SYNC_KEY, { user: serverInfo().user.id, seq });
    if (!r.more) break;
  }
  if (n) window.dispatchEvent(new CustomEvent("nattraek:synced", { detail: { count: n } }));
  return n;
}

/** Everything this browser holds, for the first sync with an account: what the server already has (newer or equal)
 * is kept there, the rest is added. */
async function pushLocal() {
  for (const p of await db.listProjects()) queue("project", p.id, p, p.updated || 1);
  for (const e of await db.allEntries()) queue("entry", e.id, e, 1);
  for (const c of await db.listClassifiers()) queue("classifier", c.id, c, c.updated || 1);
  for (const k of store.get("nattraek.recs", [])) {
    const r = store.get("nattraek.rec." + k, null);
    if (r && k !== "demo") queue("rec", k, r, r.updated || 1);
  }
  await flush();
}

/** Starts syncing when the page is served by a Nattræk server and the person is logged in. Resolves when the
 * first pull is done (pages can then show synced data). */
export function startSync() {
  if (running) return running;
  running = (async () => {
    await detect().catch(() => null);
    const T = server();
    if (!T) { on = false; pending.clear(); return false; }
    on = true;
    const me = serverInfo().user.id;
    const saved = store.get(SYNC_KEY, null);
    if (saved && saved.user !== me) await db.clearSynced();   // another person's (already synced) data
    const first = !saved || saved.user !== me;
    seq = first ? 0 : saved.seq || 0;
    try {
      await flush();
      await pull();
      if (first) await pushLocal();
    } catch (err) { console.warn("Synkronisering:", err); }
    const again = () => { if (!document.hidden) flush().then(pull).catch(() => {}); };
    setInterval(again, 60_000);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) flush(true).catch(() => {}); else again();
    });
    return true;
  })();
  return running;
}
