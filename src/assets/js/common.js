// Shared helpers for every Nattræk page.

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

export const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------- session
const SESSION_KEY = "nattraek.session";
export const session = {
  get: () => store.get(SESSION_KEY, null),
  set: (name, kind) => store.set(SESSION_KEY, { name, kind, at: Date.now() }),
  clear: () => store.del(SESSION_KEY),
};

export function applySession() {
  const s = session.get();
  const name = s ? s.name : "Gæst";
  $$("[data-user-name]").forEach((el) => (el.textContent = name));
  $$("[data-user-initial]").forEach((el) => (el.textContent = (name.trim()[0] || "G").toUpperCase()));
  $$("[data-user-kind]").forEach((el) => (el.textContent = s ? (s.kind === "guest" ? "Gæst – gemmes kun i denne browser" : s.kind === "local" ? "Lokal profil" : "Logget ind") : "Ikke logget ind"));
  $$("[data-when-in]").forEach((el) => (el.hidden = !s));
  $$("[data-when-out]").forEach((el) => (el.hidden = !!s));
}

// ---------------------------------------------------------------- page shell
/** Offline use: register the service worker (not in the desktop app, which already has everything). */
function registerWorker() {
  if (!("serviceWorker" in navigator) || !/^https?:$/.test(location.protocol) || window.__TAURI__) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

export function initShell() {
  registerWorker();
  const path = location.pathname.replace(/index\.html$/, "");
  $$("[data-nav] a").forEach((a) => {
    const href = a.getAttribute("href");
    if (href === path || (href !== "/" && path.startsWith(href))) a.setAttribute("aria-current", "page");
  });
  const mt = $("[data-menu-toggle]");
  const nav = $("[data-nav]");
  if (mt && nav) {
    mt.addEventListener("click", () => {
      const open = mt.getAttribute("aria-expanded") === "true";
      mt.setAttribute("aria-expanded", String(!open));
      nav.classList.toggle("is-open", !open);
    });
  }
  const ub = $("[data-user-btn]");
  const up = $("[data-user-pop]");
  if (ub && up) {
    ub.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = ub.getAttribute("aria-expanded") === "true";
      ub.setAttribute("aria-expanded", String(!open));
      up.hidden = open;
    });
    document.addEventListener("click", (e) => {
      if (!up.hidden && !up.contains(e.target)) { up.hidden = true; ub.setAttribute("aria-expanded", "false"); }
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { up.hidden = true; ub.setAttribute("aria-expanded", "false"); } });
  }
  $$("[data-signout]").forEach((b) => b.addEventListener("click", async () => {
    try {
      const m = await import("./transport/index.js"); const T = await m.detect();
      if (T && T.kind === "server") { await (await import("./sync.js")).flush().catch(() => {}); await T.logout(); }
    } catch { /* sign out locally anyway */ }
    session.clear(); location.href = "/";
  }));
  applySession();
  gpuInfo().then(updateGpuChips);
}

// ---------------------------------------------------------------- hardware
let gpuPromise = null;
/** Look for a graphics card through WebGPU (preferred) or WebGL. Never throws. */
export function gpuInfo() {
  if (gpuPromise) return gpuPromise;
  gpuPromise = (async () => {
    const info = {
      api: "CPU", vendor: "", arch: "", description: "", features: [], limits: {},
      cores: navigator.hardwareConcurrency || 1, memory: navigator.deviceMemory || 0,
    };
    try {
      if (navigator.gpu) {
        const ad = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
        if (ad) {
          info.api = "WebGPU";
          const i = ad.info || (ad.requestAdapterInfo ? await ad.requestAdapterInfo() : {});
          info.vendor = i.vendor || ""; info.arch = i.architecture || ""; info.description = i.description || "";
          info.fallback = !!(ad.isFallbackAdapter || i.isFallbackAdapter);
          info.features = Array.from(ad.features || []);
          for (const k of ["maxBufferSize", "maxStorageBufferBindingSize", "maxTextureDimension2D", "maxComputeWorkgroupSizeX", "maxComputeInvocationsPerWorkgroup"]) {
            if (ad.limits && k in ad.limits) info.limits[k] = ad.limits[k];
          }
        }
      }
    } catch { /* no WebGPU */ }
    if (!info.description) {
      try {
        const c = document.createElement("canvas");
        const gl = c.getContext("webgl2") || c.getContext("webgl");
        if (gl) {
          const ext = gl.getExtension("WEBGL_debug_renderer_info");
          info.description = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          if (!info.vendor) info.vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
          if (info.api === "CPU") info.api = "WebGL";
        }
      } catch { /* no WebGL */ }
    }
    info.brand = gpuBrand(info);
    info.software = /swiftshader|llvmpipe|software|basic render/i.test(info.description + " " + info.vendor) || info.fallback;
    return info;
  })();
  return gpuPromise;
}

export function gpuBrand(info) {
  const s = `${info.vendor} ${info.description} ${info.arch}`.toLowerCase();
  if (s.includes("nvidia") || s.includes("geforce") || s.includes("rtx")) return "NVIDIA";
  if (s.includes("amd") || s.includes("radeon") || s.includes("ati ")) return "AMD";
  if (s.includes("intel")) return "Intel";
  if (s.includes("apple")) return "Apple";
  if (s.includes("qualcomm") || s.includes("adreno")) return "Qualcomm";
  if (s.includes("arm") || s.includes("mali")) return "ARM";
  if (s.includes("swiftshader") || s.includes("llvmpipe")) return "Software";
  return info.vendor ? info.vendor.replace(/\b\w/g, (c) => c.toUpperCase()) : "Ukendt";
}

export function updateGpuChips(info) {
  $$("[data-gpu-chip]").forEach((chip) => {
    chip.classList.remove("ok", "warn", "bad");
    const good = info.api === "WebGPU" && !info.software;
    chip.classList.add(good ? "ok" : info.api === "CPU" ? "bad" : "warn");
    chip.lastElementChild.innerHTML = `<b>${esc(info.api)}</b> · ${esc(info.brand)}`;
    chip.title = info.description || "";
  });
}

// ---------------------------------------------------------------- time
const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, "0");
export function fmtClock(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
export function fmtDate(d) { return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`; }
export function fmtIsoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
export function fmtOffset(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${pad(m)}:${s < 10 ? "0" : ""}${s.toFixed(1)}`;
}
export function fmtDuration(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h} t ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
}
export function toLocalInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
export function fromLocalInput(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(v || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
}

// ---------------------------------------------------------------- UI bits
let toastTimer = 0;
export function toast(msg, ms = 2600) {
  let el = $(".toast");
  if (!el) { el = document.createElement("div"); el.className = "toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

export function download(name, text, type = "text/csv;charset=utf-8") {
  const blob = new Blob([/csv/.test(type) ? "\ufeff" + text : text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// Danish names of species commonly heard at night (nocmig). Model labels are added on top.
export const SPECIES = [
  "Rødvingedrossel", "Sangdrossel", "Solsort", "Misteldrossel", "Sjagger", "Ringdrossel", "Rødhals", "Vandrikse",
  "Plettet rørvagtel", "Engsnarre", "Skovsneppe", "Dobbeltbekkasin", "Enkeltbekkasin", "Storspove", "Regnspove", "Hjejle",
  "Strandhjejle", "Stor præstekrave", "Vibe", "Rødben", "Sortklire", "Svaleklire", "Tinksmed", "Hvidklire", "Mudderklire",
  "Dværgryle", "Almindelig ryle", "Islandsk ryle", "Kærløber", "Stenvender", "Strandskade", "Lille kobbersneppe",
  "Gråand", "Krikand", "Pibeand", "Knortegås", "Grågås", "Bramgås", "Blisgås", "Sædgås", "Sortand", "Ederfugl",
  "Blishøne", "Grønbenet rørhøne", "Fiskehejre", "Rørdrum", "Nathejre", "Lille lappedykker", "Trane",
  "Sanglærke", "Hedelærke", "Engpiber", "Skovpiber", "Bogfinke", "Kvækerfinke", "Gulspurv", "Rørspurv", "Dompap",
  "Kernebider", "Stær", "Natugle", "Skovhornugle", "Mosehornugle", "Slørugle", "Hættemåge", "Stormmåge", "Fjordterne",
  "Ukendt drossel", "Ukendt vadefugl", "Ukendt and", "Ukendt",
];

export const RECENT_KEY = "nattraek.recent";
