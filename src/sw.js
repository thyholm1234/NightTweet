// Nattræk service worker (generated into dist/sw.js by build.py).
//  - the app shell is cached when the worker installs, under a name that contains the build hash
//  - pages: network first, cache when offline; other shell files: cache first (their URLs carry ?v=<hash>)
//  - third-party runtimes (/assets/vendor/) are not pre-cached: the one variant this browser uses is cached the first
//    time it is fetched, so a first visit downloads only the app itself
//  - models (/assets/models/) are left alone: the page stores them in IndexedDB itself, a second copy here only
//    doubled the space they take
//  - /api/ and anything that is not a GET to this origin is never touched
const VERSION = "__VERSION__";
const SHELL = __SHELL__;
const SHELL_CACHE = "nattraek-shell-" + VERSION;
const MODEL_CACHE = "nattraek-models";   // from earlier versions: removed on activate

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then(async (c) => {
    // one file failing must not stop the worker from installing
    await Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => {})));
  }).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith("nattraek-shell-") && k !== SHELL_CACHE) || k === MODEL_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (req.headers.has("range")) return;   // audio and model streaming go straight to the network
  if (req.mode === "navigate") { e.respondWith(networkFirst(req)); return; }
  if (url.pathname.startsWith("/assets/models/")) return;
  e.respondWith(cacheFirst(req, SHELL_CACHE));
});

async function networkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (err) {
    const hit = (await cache.match(req)) || (await cache.match(new URL(req.url).pathname, { ignoreSearch: true }));
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  // shell URLs carry ?v=<build hash>; the cache is replaced by every build, so the query can be ignored
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.status === 200) cache.put(req, res.clone()).catch(() => {});
  return res;
}
