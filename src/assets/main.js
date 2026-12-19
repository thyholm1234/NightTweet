/* Nattræk – site behaviour (menus, dialogs, sign-in, hardware check, review demo) */
(function () {
  "use strict";

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  var SESSION_KEY = "nattraek.session";

  /* ---------------- Session (header state) ---------------- */
  function applySession() {
    var s = store.get(SESSION_KEY, null);
    $$(".sh-guest").forEach(function (el) { el.hidden = !!s; });
    $$(".sh-user").forEach(function (el) { el.hidden = !s; });
    $$("[data-user-name]").forEach(function (el) { el.textContent = s ? s.name : ""; });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-signout]");
    if (b) { store.del(SESSION_KEY); applySession(); }
  });

  /* ---------------- Mega menus ---------------- */
  function closeMenus(except) {
    $$("[data-menu]").forEach(function (btn) {
      if (btn === except) return;
      btn.setAttribute("aria-expanded", "false");
      var p = document.getElementById(btn.getAttribute("data-menu"));
      if (p) p.hidden = true;
    });
  }
  $$("[data-menu]").forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var open = btn.getAttribute("aria-expanded") === "true";
      closeMenus(btn);
      btn.setAttribute("aria-expanded", open ? "false" : "true");
      var p = document.getElementById(btn.getAttribute("data-menu"));
      if (p) p.hidden = open;
    });
  });
  $$(".mega").forEach(function (m) { m.addEventListener("click", function (e) { e.stopPropagation(); }); });

  /* ---------------- Mobile navigation ---------------- */
  var burger = $("[data-mnav-toggle]");
  var mnav = $("[data-mnav]");
  if (burger && mnav) {
    burger.addEventListener("click", function () {
      var open = burger.getAttribute("aria-expanded") === "true";
      burger.setAttribute("aria-expanded", open ? "false" : "true");
      burger.setAttribute("aria-label", open ? "Åbn navigation" : "Luk navigation");
      mnav.hidden = open;
      document.body.style.overflow = open ? "" : "hidden";
    });
    $$(".mnav-btn", mnav).forEach(function (b) {
      if (b.tagName !== "BUTTON") return;
      b.addEventListener("click", function () {
        var open = b.getAttribute("aria-expanded") === "true";
        b.setAttribute("aria-expanded", open ? "false" : "true");
        var panel = b.nextElementSibling;
        if (panel) panel.hidden = open;
      });
    });
  }

  /* ---------------- Dropdowns ---------------- */
  function closeDropdowns(except) {
    $$("[data-dropdown]").forEach(function (b) {
      if (b === except) return;
      b.setAttribute("aria-expanded", "false");
      var d = document.getElementById(b.getAttribute("data-dropdown"));
      if (d) d.hidden = true;
    });
  }
  $$("[data-dropdown]").forEach(function (b) {
    b.addEventListener("click", function (e) {
      e.stopPropagation();
      var d = document.getElementById(b.getAttribute("data-dropdown"));
      var open = b.getAttribute("aria-expanded") === "true";
      closeDropdowns(b);
      b.setAttribute("aria-expanded", open ? "false" : "true");
      if (d) d.hidden = open;
    });
  });
  $$(".dropdown").forEach(function (d) {
    d.addEventListener("click", function (e) {
      e.stopPropagation();
      if (e.target.closest("a")) closeDropdowns();
    });
  });
  $$("[data-night]").forEach(function (o) {
    o.addEventListener("click", function () {
      $$("[data-night]").forEach(function (x) { x.classList.toggle("is-sel", x === o); });
      $$("[data-night-label]").forEach(function (l) { l.textContent = o.getAttribute("data-night"); });
      closeDropdowns();
    });
  });
  $$(".dd-tabs button").forEach(function (t) {
    t.addEventListener("click", function () {
      $$("button", t.parentNode).forEach(function (x) { x.classList.toggle("is-on", x === t); });
    });
  });

  /* ---------------- Dialogs ---------------- */
  var backdrop = $("[data-backdrop]");
  var lastFocus = null;
  function openDialog(id) {
    var d = document.getElementById(id);
    if (!d) return;
    closeMenus(); closeDropdowns();
    lastFocus = document.activeElement;
    $$('[data-dialog-open="' + id + '"]').forEach(function (b) { if (b.hasAttribute("aria-expanded")) b.setAttribute("aria-expanded", "true"); });
    if (backdrop) backdrop.hidden = false;
    d.hidden = false;
    var f = d.querySelector("input, select, button");
    if (f) f.focus();
  }
  function closeDialogs() {
    $$(".dialog").forEach(function (d) { d.hidden = true; });
    $$("[data-dialog-open][aria-expanded]").forEach(function (b) { b.setAttribute("aria-expanded", "false"); });
    if (backdrop) backdrop.hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  document.addEventListener("click", function (e) {
    var o = e.target.closest("[data-dialog-open]");
    if (o) { e.preventDefault(); openDialog(o.getAttribute("data-dialog-open")); return; }
    if (e.target.closest("[data-dialog-close]") || e.target === backdrop) { closeDialogs(); return; }
    var s = e.target.closest("[data-search-open]");
    if (s) { openDialog("d-search"); return; }
    if (!e.target.closest(".dialog")) { closeMenus(); closeDropdowns(); }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { closeMenus(); closeDropdowns(); closeDialogs(); }
    if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || "") && document.getElementById("d-search")) {
      e.preventDefault(); openDialog("d-search");
    }
  });

  /* Search (pages and features) */
  var PAGES = [
    ["Forside – gennemgang", "/"], ["Log ind", "/login/"], ["Opret konto", "/login/#opret"], ["Platform", "/platform/"],
    ["Automatisk genkendelse", "/features/copilot/"], ["Modeller – hent egne modeller", "/features/copilot/#modeller"],
    ["Priser og planer", "/features/copilot/#priser"], ["Optælling og timetal", "/features/actions/"],
    ["Eksport til Trektellen", "/features/actions/#eksport"], ["Grafikkort og hardware", "/#gpu"],
    ["Spektrogram-rækker", "/#demo"], ["Manuel indtastning", "/#demo"]
  ];
  var sIn = $("[data-search-input]"), sOut = $("[data-search-results]");
  function renderSearch() {
    if (!sIn || !sOut) return;
    var q = sIn.value.trim().toLowerCase();
    sOut.innerHTML = "";
    PAGES.filter(function (p) { return !q || p[0].toLowerCase().indexOf(q) >= 0; }).forEach(function (p) {
      var li = document.createElement("li"), a = document.createElement("a");
      a.href = p[1]; a.textContent = p[0]; li.appendChild(a); sOut.appendChild(li);
    });
  }
  if (sIn) { sIn.addEventListener("input", renderSearch); renderSearch(); }

  /* ---------------- Small widgets ---------------- */
  var viewAll = $("[data-view-all]");
  if (viewAll) viewAll.addEventListener("click", function (e) { e.preventDefault(); $(".files").classList.add("show-all"); });

  $$("[data-toggle-text]").forEach(function (b) {
    var span = b.querySelector("span"), orig = span ? span.textContent : "";
    b.addEventListener("click", function () {
      var on = b.classList.toggle("is-on");
      if (span) span.textContent = on ? b.getAttribute("data-toggle-text") : orig;
    });
  });

  $$("[data-copy]").forEach(function (b) {
    b.addEventListener("click", function () {
      var pre = b.parentNode.querySelector("pre");
      if (!pre || !navigator.clipboard) return;
      navigator.clipboard.writeText(pre.textContent).then(function () {
        b.style.color = "#1a7f37"; setTimeout(function () { b.style.color = ""; }, 1200);
      });
    });
  });

  $$("[data-pill-tabs]").forEach(function (wrap) {
    var cap = $("[data-pill-cap]", wrap);
    $$("[role=tab]", wrap).forEach(function (t) {
      t.addEventListener("click", function () {
        $$("[role=tab]", wrap).forEach(function (x) { x.classList.toggle("is-on", x === t); });
        if (cap) cap.textContent = t.getAttribute("data-cap");
      });
    });
  });
  $$("[data-seg]").forEach(function (seg) {
    $$("button", seg).forEach(function (b) {
      b.addEventListener("click", function () { $$("button", seg).forEach(function (x) { x.classList.toggle("is-on", x === b); }); });
    });
  });

  /* ---------------- Preferences ---------------- */
  var PREF_KEY = "nattraek.prefs";
  var prefs = store.get(PREF_KEY, { rows: 3, seconds: 20 });
  $$("[data-pref]").forEach(function (sel) {
    var k = sel.getAttribute("data-pref");
    sel.value = String(prefs[k]);
    sel.addEventListener("change", function () {
      prefs[k] = parseInt(sel.value, 10); store.set(PREF_KEY, prefs);
      document.dispatchEvent(new CustomEvent("nattraek:prefs"));
    });
  });

  /* ---------------- Hardware detection ---------------- */
  function detectHardware() {
    var info = { api: "CPU", vendor: "", name: "", cores: navigator.hardwareConcurrency || 0, mem: navigator.deviceMemory || 0 };
    function webglInfo() {
      try {
        var c = document.createElement("canvas");
        var gl = c.getContext("webgl2") || c.getContext("webgl");
        if (!gl) return;
        var ext = gl.getExtension("WEBGL_debug_renderer_info");
        info.name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        info.vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
        if (info.api === "CPU") info.api = "WebGL";
      } catch (e) { /* no gl */ }
    }
    var p;
    if (navigator.gpu && navigator.gpu.requestAdapter) {
      p = navigator.gpu.requestAdapter({ powerPreference: "high-performance" }).then(function (ad) {
        if (ad) {
          info.api = "WebGPU";
          var i = ad.info || {};
          info.vendor = i.vendor || "";
          info.arch = i.architecture || "";
          info.name = i.description || "";
        }
        if (!info.name) webglInfo();
      }).catch(webglInfo);
    } else {
      webglInfo();
      p = Promise.resolve();
    }
    return p.then(function () { return info; });
  }
  function vendorName(info) {
    var s = (info.vendor + " " + info.name).toLowerCase();
    if (s.indexOf("nvidia") >= 0) return "NVIDIA";
    if (s.indexOf("amd") >= 0 || s.indexOf("radeon") >= 0 || s.indexOf("ati ") >= 0) return "AMD";
    if (s.indexOf("intel") >= 0) return "Intel";
    if (s.indexOf("apple") >= 0) return "Apple";
    if (s.indexOf("qualcomm") >= 0 || s.indexOf("adreno") >= 0) return "Qualcomm";
    if (s.indexOf("arm") >= 0 || s.indexOf("mali") >= 0) return "ARM";
    if (s.indexOf("swiftshader") >= 0 || s.indexOf("llvmpipe") >= 0) return "Software";
    return info.vendor ? info.vendor.replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : "Ukendt";
  }
  if ($("[data-gpu-badge], [data-gpu-short], [data-gpu-vendor], [data-hw-report], [data-cpu-cores]")) {
    detectHardware().then(function (info) {
      var v = vendorName(info);
      var on = info.api === "WebGPU";
      $$("[data-gpu-badge]").forEach(function (b) {
        b.textContent = on ? "WebGPU · " + v : (info.api === "WebGL" ? "WebGL · " + v : "kun CPU");
        b.classList.add(on ? "on" : "off");
      });
      $$("[data-gpu-short]").forEach(function (b) { b.textContent = info.api + " · " + v; });
      $$("[data-gpu-vendor]").forEach(function (b) { b.textContent = v; });
      $$("[data-cpu-cores]").forEach(function (b) { b.textContent = info.cores || "?"; });
      $$("[data-mem]").forEach(function (b) { b.textContent = info.mem ? "≥ " + info.mem + " GB" : "ukendt"; });
      $$("[data-hw-report]").forEach(function (b) {
        b.textContent =
          "Grafik-API:      " + info.api + (on ? "  (fuld acceleration)" : "") + "\n" +
          "Producent:       " + v + "\n" +
          "Grafikkort:      " + (info.name || info.arch || "(browseren oplyser ikke navnet)") + "\n" +
          "Processorkerner: " + (info.cores || "ukendt") + "\n" +
          "Hukommelse:      " + (info.mem ? "mindst " + info.mem + " GB" : "ukendt");
      });
    });
  }

  /* ---------------- Synthetic spectrogram renderer ---------------- */
  function rand(seed) { var x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); }
  // magma-like colour map
  var CMAP = (function () {
    var stops = [[0, 10, 4, 28], [0.25, 59, 15, 112], [0.5, 140, 41, 129], [0.72, 222, 73, 104], [0.88, 254, 159, 109], [1, 252, 253, 191]];
    var lut = new Uint8ClampedArray(256 * 3);
    for (var i = 0; i < 256; i++) {
      var t = i / 255, j = 0;
      while (j < stops.length - 2 && t > stops[j + 1][0]) j++;
      var a = stops[j], b = stops[j + 1], f = (t - a[0]) / (b[0] - a[0]);
      lut[i * 3] = a[1] + (b[1] - a[1]) * f; lut[i * 3 + 1] = a[2] + (b[2] - a[2]) * f; lut[i * 3 + 2] = a[3] + (b[3] - a[3]) * f;
    }
    return lut;
  })();
  var SPECIES = ["Rødvingedrossel", "Sangdrossel", "Solsort", "Vandrikse", "Skovsneppe", "Rødhals", "Hjejle"];
  // Calls are generated deterministically for 2.5-second buckets of the recording.
  function callsBetween(t0, t1) {
    var out = [], b0 = Math.floor(t0 / 2.5) - 1, b1 = Math.ceil(t1 / 2.5);
    for (var b = b0; b <= b1; b++) {
      if (b < 0) continue;
      var r = rand(b * 1.7 + 3);
      var hourBoost = 0.25 + 0.2 * Math.sin(b / 900);
      if (r < hourBoost) {
        var type = Math.floor(rand(b * 3.1) * 4);
        out.push({ t: b * 2.5 + rand(b * 5.3) * 2.2, type: type, amp: 0.55 + rand(b * 7.7) * 0.45 });
      }
    }
    return out;
  }
  function drawSpec(canvas, t0, secs, seedBase) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = Math.max(50, Math.round(canvas.clientWidth * dpr)), h = Math.max(30, Math.round(canvas.clientHeight * dpr));
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext("2d");
    var img = ctx.createImageData(w, h), d = img.data;
    var field = new Float32Array(w * h);
    var x, y, i;
    for (y = 0; y < h; y++) {
      var fy = 1 - y / h; // 0 bottom .. 1 top
      var base = 0.18 + 0.35 * Math.pow(1 - fy, 4);
      for (x = 0; x < w; x++) {
        i = y * w + x;
        field[i] = base + (rand(i * 0.131 + seedBase + t0) - 0.5) * 0.16;
      }
    }
    // wind / rumble patches
    for (x = 0; x < w; x++) {
      var tt = t0 + (x / w) * secs;
      var rumble = 0.12 * (0.5 + 0.5 * Math.sin(tt * 0.7 + seedBase));
      for (y = Math.floor(h * 0.8); y < h; y++) field[y * w + x] += rumble;
    }
    var calls = callsBetween(t0, t0 + secs);
    calls.forEach(function (c) {
      var dur = [0.35, 0.18, 0.5, 0.25][c.type];
      var f0 = [0.78, 0.86, 0.42, 0.32][c.type], f1 = [0.66, 0.7, 0.38, 0.28][c.type];
      var xs = Math.floor(((c.t - t0) / secs) * w), xe = Math.ceil(((c.t + dur - t0) / secs) * w);
      for (x = Math.max(0, xs); x < Math.min(w, xe); x++) {
        var p = (x - xs) / Math.max(1, xe - xs);
        var f = f0 + (f1 - f0) * p + (c.type === 2 ? 0.05 * Math.sin(p * 18) : 0);
        var env = Math.sin(Math.PI * p) * c.amp;
        var cy = (1 - f) * h, sig = h * 0.012 + 1;
        for (var k = -4; k <= 4; k++) {
          // harmonics for some types
          var harm = c.type >= 2 ? [1, 2] : [1];
          harm.forEach(function (hm) {
            var yy = Math.round((1 - f * hm * (hm === 2 ? 0.55 : 1)) * h + k);
            if (hm === 1) yy = Math.round(cy + k);
            if (yy >= 0 && yy < h) field[yy * w + x] += env * Math.exp(-(k * k) / (2 * sig * sig)) * (hm === 1 ? 1 : 0.45);
          });
        }
      }
    });
    for (i = 0; i < w * h; i++) {
      var v = Math.max(0, Math.min(255, Math.round(field[i] * 255)));
      d[i * 4] = CMAP[v * 3]; d[i * 4 + 1] = CMAP[v * 3 + 1]; d[i * 4 + 2] = CMAP[v * 3 + 2]; d[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  // Static mini spectrograms (platform / detection pages)
  $$("[data-mini-spec]").forEach(function (host, n) {
    var rows = parseInt(host.getAttribute("data-rows") || "2", 10);
    var cs = [];
    for (var r = 0; r < rows; r++) { var c = document.createElement("canvas"); host.appendChild(c); cs.push(c); }
    function paint() { cs.forEach(function (c, r) { drawSpec(c, 4120 + n * 300 + r * 20, 20, n * 11 + r); }); }
    paint();
    var to; window.addEventListener("resize", function () { clearTimeout(to); to = setTimeout(paint, 150); });
  });

  /* ---------------- Review demo (home) ---------------- */
  var rowsHost = $("[data-demo-rows-host]");
  if (rowsHost) {
    var ENTRY_KEY = "nattraek.demo.entries", START_KEY = "nattraek.demo.start";
    var REC_LEN = 13.6 * 3600; // tusmørke til tusmørke
    var state = {
      rows: prefs.rows || 3, secs: prefs.seconds || 20, page: 0, cursor: null,
      start: store.get(START_KEY, "18:21:00"),
      entries: store.get(ENTRY_KEY, null)
    };
    if (!state.entries) {
      state.entries = [
        { t: 4927, sp: "Rødvingedrossel", calls: 12, birds: 8 },
        { t: 6771, sp: "Sangdrossel", calls: 5, birds: 4 },
        { t: 24931, sp: "Skovsneppe", calls: 1, birds: 1 }
      ];
      store.set(ENTRY_KEY, state.entries);
    }
    var selRows = $("[data-demo-rows]"), selSec = $("[data-demo-sec]");
    var startIn = $("[data-demo-start]"), cursorOut = $("[data-demo-cursor]"), timeOut = $("[data-demo-time]");
    var rangeOut = $("[data-demo-range]"), listEl = $("[data-demo-list]"), totalsEl = $("[data-demo-totals]");
    selRows.value = String(state.rows); selSec.value = String(state.secs);
    if (!selRows.value) { selRows.value = "3"; state.rows = 3; }
    if (!selSec.value) { selSec.value = "20"; state.secs = 20; }
    startIn.value = state.start;

    function startSec() {
      var p = (state.start || "00:00:00").split(":").map(function (n) { return parseInt(n, 10) || 0; });
      return p[0] * 3600 + p[1] * 60 + (p[2] || 0);
    }
    function clock(off) {
      var s = Math.floor(startSec() + off) % 86400;
      var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
      return [h, m, x].map(function (n) { return n < 10 ? "0" + n : "" + n; }).join(":");
    }
    function pageLen() { return state.rows * state.secs; }
    function pageStart() { return state.page * pageLen(); }

    var canvases = [];
    function buildRows() {
      rowsHost.innerHTML = ""; canvases = [];
      for (var r = 0; r < state.rows; r++) {
        var wrap = document.createElement("div"); wrap.className = "as-row";
        var lab = document.createElement("span"); lab.className = "as-row-lab";
        var c = document.createElement("canvas");
        c.setAttribute("role", "img");
        wrap.appendChild(c); wrap.appendChild(lab); rowsHost.appendChild(wrap);
        canvases.push({ wrap: wrap, canvas: c, lab: lab, r: r });
        (function (row) {
          c.addEventListener("click", function (e) {
            var rect = c.getBoundingClientRect();
            state.cursor = pageStart() + row * state.secs + ((e.clientX - rect.left) / rect.width) * state.secs;
            drawOverlays(); updateTimes();
          });
        })(r);
      }
      paintRows();
    }
    function paintRows() {
      canvases.forEach(function (o) {
        var t0 = pageStart() + o.r * state.secs;
        drawSpec(o.canvas, t0, state.secs, 1);
        o.lab.textContent = clock(t0) + " – " + clock(t0 + state.secs);
        o.canvas.setAttribute("aria-label", "Spektrogram " + clock(t0) + " til " + clock(t0 + state.secs));
      });
      rangeOut.textContent = clock(pageStart()) + "–" + clock(pageStart() + pageLen());
      drawOverlays();
    }
    function drawOverlays() {
      canvases.forEach(function (o) {
        $$(".as-mark, .as-pin", o.wrap).forEach(function (m) { m.remove(); });
        var t0 = pageStart() + o.r * state.secs, t1 = t0 + state.secs;
        state.entries.forEach(function (en) {
          if (en.t >= t0 && en.t < t1) {
            var pin = document.createElement("span"); pin.className = "as-pin";
            pin.style.left = ((en.t - t0) / state.secs) * 100 + "%";
            pin.textContent = en.sp + " ×" + en.calls;
            o.wrap.appendChild(pin);
          }
        });
        if (state.cursor != null && state.cursor >= t0 && state.cursor < t1) {
          var m = document.createElement("span"); m.className = "as-mark";
          m.style.left = ((state.cursor - t0) / state.secs) * 100 + "%";
          o.wrap.appendChild(m);
        }
      });
    }
    function updateTimes() {
      var t = state.cursor == null ? pageStart() : state.cursor;
      cursorOut.textContent = state.cursor == null ? "klik i et spektrogram" : clock(state.cursor);
      timeOut.textContent = clock(t);
    }
    function renderList() {
      listEl.innerHTML = "";
      state.entries.slice().sort(function (a, b) { return a.t - b.t; }).forEach(function (en) {
        var li = document.createElement("li");
        var t = document.createElement("span"); t.className = "t"; t.textContent = clock(en.t);
        var sp = document.createElement("span"); sp.textContent = en.sp;
        var n = document.createElement("span"); n.className = "n"; n.textContent = en.calls + " k" + (en.birds ? " · " + en.birds + " f" : "");
        var del = document.createElement("button"); del.type = "button"; del.textContent = "×"; del.setAttribute("aria-label", "Slet " + en.sp + " kl. " + clock(en.t));
        del.addEventListener("click", function () {
          state.entries = state.entries.filter(function (x) { return x !== en; });
          store.set(ENTRY_KEY, state.entries); renderList(); drawOverlays(); if (!totalsEl.hidden) renderTotals();
        });
        li.appendChild(t); li.appendChild(sp); li.appendChild(n); li.appendChild(del);
        listEl.appendChild(li);
      });
    }
    function renderTotals() {
      var hours = {}, before = { c: 0, b: 0 }, after = { c: 0, b: 0 };
      var s0 = startSec(), midnight = 86400;
      state.entries.forEach(function (en) {
        var abs = s0 + en.t;
        var hourAbs = Math.floor(abs / 3600);
        var key = hourAbs;
        if (!hours[key]) hours[key] = { c: 0, b: 0, sp: {} };
        hours[key].c += en.calls; hours[key].b += en.birds || 0;
        hours[key].sp[en.sp] = (hours[key].sp[en.sp] || 0) + (en.birds || 0);
        var bucket = abs < midnight ? before : after;
        bucket.c += en.calls; bucket.b += en.birds || 0;
      });
      function hh(n) { n = n % 24; return (n < 10 ? "0" : "") + n + ":00"; }
      var rows = Object.keys(hours).map(Number).sort(function (a, b) { return a - b; }).map(function (k) {
        var h = hours[k];
        var sps = Object.keys(h.sp).join(", ");
        return "<tr><td>" + hh(k) + "–" + hh(k + 1) + "</td><td class='sp'>" + sps + "</td><td>" + h.c + "</td><td>" + h.b + "</td></tr>";
      }).join("");
      totalsEl.innerHTML =
        "<p class='tot-h'><b>Nattens total · timetal til Trektellen</b><button type='button' data-close-totals>Luk</button></p>" +
        "<table><thead><tr><th>Time</th><th>Arter</th><th>Kald</th><th>Fugle</th></tr></thead><tbody>" + (rows || "<tr><td colspan='4'>Ingen indtastninger endnu</td></tr>") +
        "<tr class='sum'><td>Før midnat</td><td></td><td>" + before.c + "</td><td>" + before.b + "</td></tr>" +
        "<tr class='sum'><td>Efter midnat</td><td></td><td>" + after.c + "</td><td>" + after.b + "</td></tr>" +
        "<tr class='sum'><td>Hele natten</td><td></td><td>" + (before.c + after.c) + "</td><td>" + (before.b + after.b) + "</td></tr></tbody></table>";
      totalsEl.hidden = false;
      var cl = $("[data-close-totals]", totalsEl);
      if (cl) cl.addEventListener("click", function () { totalsEl.hidden = true; });
    }

    selRows.addEventListener("change", function () { var a = pageStart(); state.rows = parseInt(selRows.value, 10); state.page = Math.floor(a / pageLen()); buildRows(); });
    selSec.addEventListener("change", function () { var a = pageStart(); state.secs = parseInt(selSec.value, 10); state.page = Math.floor(a / pageLen()); paintRows(); });
    document.addEventListener("nattraek:prefs", function () { selRows.value = String(prefs.rows); selSec.value = String(prefs.seconds); state.rows = prefs.rows; state.secs = prefs.seconds; buildRows(); });
    startIn.addEventListener("change", function () { state.start = startIn.value || "00:00:00"; store.set(START_KEY, state.start); paintRows(); renderList(); updateTimes(); if (!totalsEl.hidden) renderTotals(); });
    $("[data-demo-prev]").addEventListener("click", function () { if (state.page > 0) { state.page--; paintRows(); updateTimes(); } });
    $("[data-demo-next]").addEventListener("click", function () { if (pageStart() + pageLen() < REC_LEN) { state.page++; paintRows(); updateTimes(); } });
    $("[data-demo-add]").addEventListener("click", function () {
      var spIn = $("[data-demo-sp]"), sp = spIn.value.trim();
      if (!sp) { spIn.focus(); spIn.style.borderColor = "#f47067"; return; }
      spIn.style.borderColor = "";
      var calls = Math.max(1, parseInt($("[data-demo-calls]").value, 10) || 1);
      var birds = Math.max(0, parseInt($("[data-demo-birds]").value, 10) || 0);
      var t = state.cursor == null ? pageStart() : state.cursor;
      state.entries.push({ t: Math.round(t * 10) / 10, sp: sp, calls: calls, birds: birds });
      store.set(ENTRY_KEY, state.entries);
      renderList(); drawOverlays(); if (!totalsEl.hidden) renderTotals();
    });
    $("[data-demo-sum]").addEventListener("click", renderTotals);

    buildRows(); renderList(); updateTimes();
    var rt; window.addEventListener("resize", function () { clearTimeout(rt); rt = setTimeout(paintRows, 150); });
  }

  /* ---------------- Sign-in page ---------------- */
  var authForm = $("[data-auth-form]");
  if (authForm) {
    var flash = $("[data-auth-flash]");
    var title = $("[data-auth-title]"), submit = $("[data-auth-submit]");
    var signupOnly = $$("[data-signup-only]"), newLine = $("[data-new-line]"), oldLine = $("[data-old-line]");
    var loginLabel = $("[data-login-label]"), forgot = $("[data-forgot]");
    var mode = "signin";
    function say(msg, err) { flash.textContent = msg; flash.classList.toggle("is-err", !!err); flash.hidden = false; }
    function setMode(m) {
      mode = m;
      var up = m === "signup";
      title.textContent = up ? "Opret en konto på Nattræk" : "Log ind på Nattræk";
      submit.value = up ? "Opret konto" : "Log ind";
      signupOnly.forEach(function (el) { el.hidden = !up; });
      newLine.hidden = up; oldLine.hidden = !up; forgot.hidden = up;
      loginLabel.textContent = up ? "E-mailadresse" : "Brugernavn eller e-mailadresse";
      $("#password").setAttribute("autocomplete", up ? "new-password" : "current-password");
      document.title = (up ? "Opret konto" : "Log ind på Nattræk") + " · Nattræk";
      flash.hidden = true;
    }
    function fromHash() { setMode(location.hash === "#opret" ? "signup" : "signin"); }
    window.addEventListener("hashchange", fromHash); fromHash();
    $("[data-to-signup]").addEventListener("click", function (e) { e.preventDefault(); history.replaceState(null, "", "#opret"); setMode("signup"); });
    $("[data-to-signin]").addEventListener("click", function (e) { e.preventDefault(); history.replaceState(null, "", location.pathname); setMode("signin"); });

    function finish(name, kind) {
      store.set(SESSION_KEY, { name: name, kind: kind, at: Date.now() });
      say("Velkommen, " + name + "! Du sendes videre …");
      setTimeout(function () { location.href = "/"; }, 700);
    }
    authForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var login = $("#login_field").value.trim(), pw = $("#password").value;
      var name = ($("#name_field") || {}).value || "";
      if (mode === "signup" && !name.trim()) { say("Skriv dit navn.", true); $("#name_field").focus(); return; }
      if (!login) { say("Skriv dit brugernavn eller din e-mailadresse.", true); $("#login_field").focus(); return; }
      if (mode === "signup" && login.indexOf("@") < 1) { say("Skriv en gyldig e-mailadresse.", true); $("#login_field").focus(); return; }
      if (!pw || (mode === "signup" && pw.length < 8)) { say(mode === "signup" ? "Adgangskoden skal være mindst 8 tegn." : "Skriv din adgangskode.", true); $("#password").focus(); return; }
      finish(mode === "signup" ? name.trim() : login.split("@")[0], mode === "signup" ? "account-new" : "account");
    });
    $("[data-guest]").addEventListener("submit", function (e) { e.preventDefault(); finish("Gæst", "guest"); });
    $("[data-local]").addEventListener("submit", function (e) { e.preventDefault(); finish("Lokal profil", "local"); });
    forgot.addEventListener("click", function (e) {
      e.preventDefault();
      var v = $("#login_field").value.trim();
      say(v ? "Hvis " + v + " har en konto, får du en e-mail med et link til at vælge en ny adgangskode." : "Skriv din e-mailadresse ovenfor, og tryk igen på “Glemt adgangskode?”.", !v);
    });
    $("[data-passkey]").addEventListener("click", function () {
      if (window.PublicKeyCredential) say("Din browser understøtter adgangsnøgler. Log ind med adgangskode første gang, så kan du tilføje en adgangsnøgle bagefter.");
      else say("Din browser understøtter ikke adgangsnøgler. Brug adgangskode i stedet.", true);
    });
  }

  applySession();
})();
