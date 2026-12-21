// System page: hardware report, engine self-test and benchmark.
import { $, esc, initShell, gpuInfo } from "./common.js";
import { loadEngine, WorkerPool, simdSupported } from "./engine.js";
import { loadTf, benchmarkFft, benchmarkBackends, resetPerf, ensureModel } from "./models.js";
import { store } from "./common.js";
import { engine, detect } from "./transport/index.js";
import { updateCheck, updateInstall, shareStart, shareStop, shareStatus, shareResetToken, gpuPackStatus, gpuPackInstall, gpuPackCancel, gpuPackRemove, openUrl } from "./transport/tauri.js";

initShell();

const kv = (pairs) => pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("");
const fmtBytes = (b) => (b >= 2 ** 30 ? (b / 2 ** 30).toFixed(1) + " GB" : b >= 2 ** 20 ? (b / 2 ** 20).toFixed(0) + " MB" : b + " B");

(async () => {
  const info = await gpuInfo();
  const good = info.api === "WebGPU" && !info.software;
  $("[data-status-ring]").textContent = good ? "✓" : info.api === "CPU" ? "!" : "~";
  $("[data-status]").classList.add(good ? "ok" : info.api === "CPU" ? "bad" : "warn");
  $("[data-status-title]").textContent = good
    ? `Fuld acceleration: ${info.brand}-grafikkort via WebGPU`
    : info.api === "WebGL" ? `Delvis acceleration: ${info.brand} via WebGL` : info.software ? "Grafikkortet bruges ikke (software-tegning)" : "Ingen grafikkort-adgang – processoren bruges";
  $("[data-status-text]").textContent = good
    ? ` · lydmotor på ${info.cores} kerner`
    : " · se tipsene nederst for at få grafikkortet i brug";
  $("[data-gpu-kv]").innerHTML = kv([
    ["Grafik-API", esc(info.api)],
    ["Producent", esc(info.brand)],
    ["Grafikkort", esc(info.description || "(browseren oplyser ikke navnet)")],
    ["Arkitektur", esc(info.arch || "–")],
    ["Største buffer", info.limits.maxBufferSize ? fmtBytes(info.limits.maxBufferSize) : "–"],
    ["Største tekstur", info.limits.maxTextureDimension2D ? `${info.limits.maxTextureDimension2D} px` : "–"],
    ["Funktioner", info.features.length ? `<details><summary>${info.features.length} funktioner</summary>${esc(info.features.join(", "))}</details>` : "–"],
  ]);
  let storage = "–";
  try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); storage = `${fmtBytes(e.usage || 0)} brugt af ${fmtBytes(e.quota || 0)} til rådighed`; } } catch { /* ignore */ }
  let persisted = false;
  try { persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false; } catch { /* ignore */ }
  $("[data-sys-kv]").innerHTML = kv([
    ["Processorkerner", String(info.cores)],
    ["Lydmotor-tråde", String(Math.max(1, Math.min(info.cores - 1, 12)))],
    ["Hukommelse", info.memory ? `mindst ${info.memory} GB` : "ukendt"],
    ["WebAssembly SIMD", simdSupported() ? "ja" : "nej"],
    ["Lager i browseren", storage],
    ["Fast lagerplads", persisted ? "ja" : "nej"],
  ]);
  $("[data-persist-msg]").textContent = persisted ? "Allerede givet." : "";
})();

$("[data-persist]").addEventListener("click", async () => {
  try {
    const ok = navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false;
    $("[data-persist-msg]").textContent = ok ? "Givet – data ryddes ikke automatisk." : "Browseren sagde nej (prøv igen efter at have brugt siden lidt).";
  } catch { $("[data-persist-msg]").textContent = "Ikke understøttet i denne browser."; }
});

// ---------------------------------------------------------------- self-test
(async () => {
  const body = $("[data-tests] tbody");
  const chip = $("[data-test-chip]");
  const rows = [];
  const add = (name, ok, detail) => { rows.push(ok); body.insertAdjacentHTML("beforeend", `<tr><td><span aria-hidden="true">${ok ? "✓" : "✗"}</span><span class="sr-only">${ok ? "Bestået" : "Fejlet"}</span></td><td>${esc(name)}</td><td class="muted">${esc(detail)}</td></tr>`); };
  try {
    const t0 = performance.now();
    const e = await loadEngine();
    add("Motor indlæst", true, `version ${e.version} på ${(performance.now() - t0).toFixed(0)} ms`);
    const sr = 24000, n = sr * 2, tone = new Float32Array(n);
    for (let i = 0; i < n; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    const rowsN = 48, cols = 64;
    const img = e.spectrogram(tone, { sampleRate: sr, fft: 1024, cols, rows: rowsN, fmin: 0, fmax: 12000, denoise: 0 });
    let best = 0, br = 0;
    for (let r = 0; r < rowsN; r++) { const v = img[r * cols + 32]; if (v > best) { best = v; br = r; } }
    const expect = Math.floor(((12000 - 1000) / 12000) * rowsN);
    add("Spektrogram: 1 kHz-tone på rette højde", Math.abs(br - expect) <= 1 && best > 200, `række ${br} (forventet ${expect}), styrke ${best}/255`);
    const pcm = new Uint8Array(8);
    const dv = new DataView(pcm.buffer);
    dv.setInt16(0, 16384, true); dv.setInt16(2, -16384, true); dv.setInt16(4, 32767, true); dv.setInt16(6, 32767, true);
    const mono = e.pcmToMono(pcm, 16, false, 2);
    add("16-bit stereo → mono", mono.length === 2 && Math.abs(mono[0]) < 1e-6 && Math.abs(mono[1] - 0.99997) < 1e-3, `${mono.length} prøver: ${Array.from(mono).map((x) => x.toFixed(3)).join(", ")}`);
    const up = e.resample(tone, 24000, 48000);
    add("Omsampling 24 → 48 kHz", Math.abs(up.length - n * 2) <= 2, `${n} → ${up.length} prøver`);
    const pk = e.peak(tone);
    add("Spidsværdi", Math.abs(pk - 0.5) < 1e-3, pk.toFixed(4));
    const pool = new WorkerPool(2);
    const r = await pool.run({ samples: tone.slice(), opts: { sampleRate: sr, fft: 512, cols: 32, rows: 16, fmin: 0, fmax: 12000, denoise: 0 } });
    add("Baggrundstråde (Web Workers)", r.img && r.img.length === 32 * 16, `${pool.size} tråde testet, ${r.ms.toFixed(1)} ms`);
    pool.workers.forEach((w) => w.terminate());
  } catch (err) {
    add("Motor", false, err.message);
  }
  const ok = rows.every(Boolean);
  chip.classList.add(ok ? "ok" : "bad");
  chip.lastElementChild.innerHTML = ok ? "<b>Alle test bestået</b>" : "<b>Fejl</b> – se listen";
})();

// ---------------------------------------------------------------- benchmark
$("[data-bench]").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  const note = $("[data-bench-note]");
  const setBar = (k, x, max, text) => { $(`[data-b="${k}"]`).style.width = `${Math.min(100, (x / max) * 100)}%`; $(`[data-v="${k}"]`).textContent = text; };
  try {
    const e = await loadEngine();
    const sr = 48000, secs = 60, n = sr * secs;
    const audio = new Float32Array(n);
    for (let i = 0; i < n; i++) audio[i] = Math.sin(i * 0.37) * 0.1 + (Math.random() - 0.5) * 0.01;
    const opts = { sampleRate: sr, fft: 1024, cols: 1600, rows: 256, fmin: 0, fmax: 24000, denoise: 0.5 };
    note.textContent = "Måler 1 kerne …";
    let t0 = performance.now();
    e.spectrogram(audio, opts);
    const one = secs / ((performance.now() - t0) / 1000);
    setBar("one", one, Math.max(one * 8, 1), `${one.toFixed(0)}× realtid`);
    note.textContent = "Måler alle kerner …";
    const pool = new WorkerPool();
    await Promise.all(pool.workers.map(() => pool.run({ samples: audio.slice(0, 4800), opts: { ...opts, cols: 16, rows: 16 } })));
    const jobs = pool.size * 3;
    t0 = performance.now();
    await Promise.all(Array.from({ length: jobs }, () => pool.run({ samples: audio.slice(), opts })));
    const all = (secs * jobs) / ((performance.now() - t0) / 1000);
    pool.workers.forEach((w) => w.terminate());
    const max = Math.max(all, one) * 1.1;
    setBar("one", one, max, `${one.toFixed(0)}× realtid`);
    setBar("all", all, max, `${all.toFixed(0)}× realtid`);
    note.textContent = "Måler grafikkort (henter TensorFlow.js) …";
    const { tf, backend } = await loadTf();
    const a = tf.randomNormal([1024, 1024]), b = tf.randomNormal([1024, 1024]);
    (await tf.matMul(a, b).data());
    t0 = performance.now();
    let c;
    for (let i = 0; i < 10; i++) { c && c.dispose(); c = tf.matMul(a, b); }
    await c.data();
    const gflops = (10 * 2 * 1024 ** 3) / ((performance.now() - t0) / 1000) / 1e9;
    a.dispose(); b.dispose(); c.dispose();
    setBar("gpu", gflops, Math.max(gflops * 1.2, 50), `${gflops.toFixed(0)} GFLOPS`);
    note.textContent = `Færdig · modeller kører med “${backend}”`;
  } catch (err) {
    note.textContent = "Testen stoppede: " + err.message;
  } finally { btn.disabled = false; }
});

// ---------------------------------------------------------------- automatic optimisation
{
  const out = $("[data-opt-out]"), note = $("[data-opt-note]"), run = $("[data-opt-run]");
  const saved = () => store.get("nattraek.perf", null);
  const NAMES = { native: "Native motor (ONNX Runtime)", "onnx-webgpu": "Grafikkort (ONNX Runtime, WebGPU)", "onnx-wasm": "Processor (ONNX Runtime, WebAssembly)", webgpu: "Grafikkort (WebGPU)", webgl: "Grafikkort (WebGL)", pool: "CPU-tråde (WebAssembly)", wasm: "Processor, én tråd (WebAssembly)" };
  const showSaved = () => {
    const p = saved();
    const how = p && (p.backend === "pool" ? (p.workers ? `, ${p.workers} tråde` : "") : p.batch ? `, ${p.batch} ad gangen` : "");
    note.textContent = !p ? "Ikke optimeret endnu"
      : p.manual ? `Valgt i Avanceret: ${p.backend ? NAMES[p.backend] || p.backend : "automatisk motor"}${how}`
        : `Valgt: ${NAMES[p.backend] || p.backend}${how} (≈ ${p.x}× realtid)`;
  };
  // the last measurement stays on the page (also after a reload) until a new one is made
  const showResults = (r) => {
    if (!r) return;
    const when = new Date(r.at).toLocaleString("da-DK");
    out.innerHTML = `<div class="tbl-wrap"><table class="tbl opt-tbl"><caption>Seneste måling · ${esc(r.model || "")} · ${esc(when)}</caption><thead><tr><th>Måde at køre på</th><th>Indstilling</th><th class="r">Hastighed</th></tr></thead><tbody>${r.results.map((x) => `<tr><td>${esc(NAMES[x.backend] || x.backend)}${r.winner && r.winner.backend === x.backend ? " <b>✓</b>" : ""}${x.error ? ` <span class="muted">(${esc(x.error)})</span>` : ""}${x.detail ? `<div class="muted small opt-detail">${esc(x.detail)}</div>` : ""}</td><td>${esc(x.setting || "–")}</td><td class="r">${x.x ? x.x + "× realtid" : "–"}</td></tr>`).join("")}</tbody></table></div>
      <p>${r.winner ? `<b>Hurtigst: ${esc(NAMES[r.winner.backend] || r.winner.backend)}, ca. ${r.winner.x}× realtid.</b> Den bruges fra nu af.` : "Ingen måde kunne køre modellen."} <span class="muted small">(×realtid: 600× betyder, at 10 minutters lyd beregnes på 1 sekund.)</span></p>`;
  };
  showSaved();
  showResults(store.get("nattraek.perf.results", null));
  loadTf().then(({ tf }) => {
    let be = "ukendt"; try { be = tf.getBackend(); } catch { /* not started */ }
    const v = be === "webgl" ? ` (WebGL ${tf.env().getNumber("WEBGL_VERSION")})` : "";
    const gpuNote = be === "webgpu" ? "Grafikkortet bruges via WebGPU." : be === "webgl" ? `Grafikkortet bruges via WebGL${navigator.gpu ? " (WebGPU kan vælges med Optimér eller under Avanceret)" : ""}.` : "Grafikkortet kan ikke bruges her – processoren (WebAssembly) bruges som reserve.";
    $("[data-be-info]").textContent = `Browserens vej: ${be}${v}. ${gpuNote}${engine() ? " Modellerne kører helst i den native motor." : ""}`;
  }).catch(() => {});
  // desktop app only: which provider the native engine runs on, and the settings
  await detect();
  if (engine()) {
    const T = engine();
    const box = $("[data-native]"), msg = $("[data-native-msg]"), form = $("[data-native-settings]");
    const refresh = async () => {
      const st = await T.engineStatus(); box.hidden = false;
      msg.textContent = st.available
        ? `Native motor: ${st.device} (${st.provider.replace("ExecutionProvider", "")}) · ${st.runtime} · ${st.physical_cores} kerner${st.message ? " · " + st.message : ""}`
        : `Den native motor er ikke tilgængelig: ${st.message}. Browserens vej bruges i stedet.`;
    };
    refresh().catch((e) => { box.hidden = false; msg.textContent = "Native motor: " + (e.message || e); });
    const ob = $("[data-onboarding]");
    ob.hidden = false;
    ob.addEventListener("click", async () => {
      const { showOnboarding } = await import("./onboarding.js");
      await showOnboarding();
      document.dispatchEvent(new Event("nattraek:onboarding-closed"));
      refresh().catch(() => {});
    });
    T.settingsGet().then((s) => {
      form.hidden = false;
      form.addEventListener("submit", (e) => e.preventDefault());
      for (const el of form.querySelectorAll("[data-set-key]")) el.value = s[el.dataset.setKey];
      form.querySelector("[data-fp16]").checked = s.fp16_on_gpu;
      form.addEventListener("change", async () => {
        const next = { ...s };
        for (const el of form.querySelectorAll("[data-set-key]")) next[el.dataset.setKey] = el.type === "number" ? +el.value : el.value;
        next.fp16_on_gpu = form.querySelector("[data-fp16]").checked;
        try { Object.assign(s, await T.settingsSet(next)); msg.textContent = "Gemmer …"; await refresh(); } catch (e) { msg.textContent = "Kunne ikke gemme: " + (e.message || e); }
      });
    }).catch(() => {});
  }
  run.addEventListener("click", async () => {
    run.disabled = true; out.textContent = "Henter modellen …";
    try {
      const rec = await ensureModel((t) => (out.textContent = t));
      if (!rec) throw new Error("Ingen model at teste med – hent en under Modeller");
      if (rec.format === "tflite") throw new Error("Den aktive model er en TFLite-fil og kører på processoren – vælg en TF.js-model");
      const r = await benchmarkBackends(rec, (t) => (out.textContent = t));
      showResults(r);
      showSaved();
    } catch (err) { out.textContent = "Fejl: " + err.message; }
    run.disabled = false;
  });
  $("[data-opt-reset]").addEventListener("click", () => { resetPerf(); store.del("nattraek.perf.results"); store.del("nattraek.badbackends"); showSaved(); fillAdv(); out.textContent = "Nulstillet – appen vælger selv igen ved næste analyse."; });

  // "Avanceret": the user picks the exact setup (stored like a measurement, marked manual)
  const adv = $("[data-adv-form]"), advMsg = $("[data-adv-msg]");
  const selB = $("[data-adv-backend]"), selN = $("[data-adv-batch]"), selW = $("[data-adv-workers]"), fft = $("[data-adv-fft]");
  const cores = navigator.hardwareConcurrency || 4;
  for (let w = 1; w <= Math.min(32, cores); w++) selW.insertAdjacentHTML("beforeend", `<option>${w}</option>`);
  const canGl = (() => { try { return !!document.createElement("canvas").getContext("webgl2") || !!document.createElement("canvas").getContext("webgl"); } catch { return false; } })();
  selB.querySelector('[value="webgpu"]').disabled = !navigator.gpu;
  selB.querySelector('[value="webgl"]').disabled = !canGl;
  if (engine()) selB.querySelector("[data-adv-native]").hidden = false;
  function fillAdv() {
    const p = saved() || {};
    selB.value = p.manual ? p.backend || "" : "";
    selN.value = String(p.manual && p.batch ? p.batch : 0);
    selW.value = String(p.manual && p.workers ? p.workers : 0);
    fft.checked = localStorage.getItem("nattraek.fft.enable") === "1";
  }
  fillAdv();
  adv.addEventListener("submit", (e) => {
    e.preventDefault();
    const backend = selB.value, batch = +selN.value, workers = +selW.value;
    try { if (fft.checked) localStorage.setItem("nattraek.fft.enable", "1"); else localStorage.removeItem("nattraek.fft.enable"); } catch { /* ignore */ }
    store.del("nattraek.badbackends");   // a backend the user asks for gets a new chance
    if (!backend && !batch && !workers) {
      if (saved() && saved().manual) store.set("nattraek.perf", null);
      advMsg.textContent = "Automatisk – appen bruger det målte (eller WebGL). Genindlæser …";
    } else {
      const prev = saved() || {};
      store.set("nattraek.perf", {
        manual: true, backend: backend || prev.backend || "webgl", batch: batch || null, workers: workers || null, x: null, at: Date.now(),
        browser: backend && backend !== "native" ? backend : prev.browser || "webgl",
      });
      advMsg.textContent = "Gemt. Genindlæser, så motoren skifter …";
    }
    showSaved();
    setTimeout(() => location.reload(), 700);
  });
}

{
  const out = $("[data-fft-out]"), btn = $("[data-fft-run]");
  btn.addEventListener("click", async () => {
    btn.disabled = true; out.textContent = "Henter modellen …";
    try {
      const rec = await ensureModel((t) => (out.textContent = t));
      if (!rec || rec.format !== "layers-model") throw new Error("Brug BirdNET (TF.js) – det er den model, GPU-FFT'en er til");
      const r = await benchmarkFft(rec, 16, (t) => (out.textContent = t));
      const f = (v) => v.toFixed(2).replace(".", ",");
      out.innerHTML = `<div class="tbl-wrap"><table class="tbl"><caption class="sr-only">Tid pr. 3 sekunders lyd, med og uden GPU-FFT</caption>
        <thead><tr><th>ms pr. 3 s lyd</th><th class="r">Foldning (før)</th><th class="r">GPU-FFT</th><th class="r">Hurtigere</th></tr></thead>
        <tbody><tr><td>Spektrogram (2 lag)</td><td class="r">${f(r.conv.spec)}</td><td class="r">${f(r.fft.spec)}</td><td class="r">${f(r.specSpeedup)}×</td></tr>
        <tr><td>Hele modellen</td><td class="r">${f(r.conv.full)}</td><td class="r">${f(r.fft.full)}</td><td class="r"><b>${f(r.fullSpeedup)}×</b></td></tr></tbody></table></div>
        <p>Spektrogrammet udgjorde ${Math.round(r.share * 100)} % af tiden før. <b>${r.fullSpeedup > 1.15 ? "GPU-FFT'en gør en målbar forskel på denne computer." : r.fullSpeedup < 0.95 ? "GPU-FFT'en er langsommere her – tryk Nulstil og lad os slå den fra." : "GPU-FFT'en gør kun lidt forskel her – resten af netværket bestemmer farten."}</b>
        <span class="muted small">(Backend ${r.backend}, batch ${r.B}. Modellen bruger nu ${r.chosen}. Hele modellen svarer til ${Math.round(3000 / r.fft.full)}× realtid med GPU-FFT.)</span></p>`;
    } catch (err) { out.textContent = "Fejl: " + err.message; }
    btn.disabled = false;
  });
}

// desktop app only: the NVIDIA GPU pack (CUDA + cuDNN downloaded from NVIDIA), shown when there is an NVIDIA driver
(async () => {
  await detect();
  const T = engine();
  if (!T || T.kind !== "desktop") return;
  const card = $("[data-gpu-pack]");
  const q = (s) => $(s, card);
  const chip = q("[data-gpu-pack-chip]"), text = q("[data-gpu-pack-text]"), bar = q("[data-gpu-pack-bar]");
  const bInstall = q("[data-gpu-pack-install]"), bCancel = q("[data-gpu-pack-cancel]"), bRemove = q("[data-gpu-pack-remove]");
  for (const a of card.querySelectorAll("a[data-ext]")) a.addEventListener("click", (e) => { e.preventDefault(); openUrl(a.href).catch(() => {}); });
  let st;
  const show = (s, note) => {
    st = s;
    const ready = s.installed && s.loaded && !s.restart;
    chip.className = "chip " + (ready ? "ok" : s.installed ? "warn" : "");
    chip.lastElementChild.textContent = ready ? "i brug" : s.installed ? "installeret" : "ikke installeret";
    const dev = esc(s.device || "NVIDIA-grafikkort");
    text.innerHTML = note || (!s.driver_ok
      ? esc(s.message)
      : ready ? `<b>${dev}</b> kan bruges. GPU-pakken (${esc(s.version)}) fylder ${fmtBytes(s.disk_bytes)}.`
      : s.installed ? `GPU-pakken er installeret. <b>Genstart Nattræk</b>, så bruges ${dev} fra næste start.`
      : `Fundet: <b>${dev}</b> (driver til CUDA ${esc(s.driver_cuda)}). Hentningen er ca. ${fmtBytes(s.download_bytes)}: NVIDIA's CUDA- og cuDNN-biblioteker og ONNX Runtime til CUDA. Indtil da analyserer programmet på processoren.`);
    const reused = q("[data-gpu-pack-reused]");
    reused.hidden = !(s.reused && s.reused.length);
    reused.textContent = reused.hidden ? "" : (s.installed ? "Bruger disse dele, der allerede lå på computeren: " : "Findes allerede på computeren og bruges derfra (hentes ikke): ") + s.reused.join(" · ");
    q("[data-gpu-pack-own]").hidden = !(s.installed && s.reused && s.reused.length);
    bInstall.hidden = s.installed || !s.driver_ok;
    q("[data-gpu-pack-licence]").hidden = bInstall.hidden;
    bRemove.hidden = !s.installed;
    bCancel.hidden = true; bar.hidden = true;
  };
  try {
    const s = await gpuPackStatus();
    // only for builds with CUDA on a computer with an NVIDIA driver
    if (!s.supported || !s.driver) return;
    card.hidden = false;
    show(s);
  } catch { return; }
  document.addEventListener("nattraek:onboarding-closed", async () => show(await gpuPackStatus()));
  const bOwn = q("[data-gpu-pack-own]");
  bInstall.addEventListener("click", () => run(false));
  // the reused CUDA/cuDNN do not work with this card: fetch NVIDIA's own copies instead
  bOwn.addEventListener("click", () => run(true));
  const busyUi = () => {
    bInstall.hidden = true; bOwn.hidden = true; bRemove.hidden = true; bCancel.hidden = false; bar.hidden = false;
    q("[data-gpu-pack-licence]").hidden = true;
  };
  let cancelling = false;
  const onProg = (p) => {
    if (cancelling) return;
    if (!p || p.count == null) { text.textContent = "Henter GPU-pakken …"; return; }
    const fill = bar.firstElementChild;
    const share = p.total ? p.done / p.total : 0;
    const pct = Math.round(((p.index + (p.phase === "extract" ? 1 : share * 0.9)) / p.count) * 100);
    fill.style.width = pct + "%"; bar.setAttribute("aria-valuenow", String(pct));
    text.textContent = p.phase === "download"
      ? `Henter ${p.archive} (${p.index + 1} af ${p.count}): ${fmtBytes(p.done)} af ${fmtBytes(p.total)}`
      : p.phase === "extract" ? `Pakker ${p.archive} ud …` : "Færdig";
  };
  async function run(own) {
    busyUi(); cancelling = false;
    try {
      const s = await gpuPackInstall(onProg, own);
      show(s);
      if (s.restart) return;   // ONNX Runtime for CUDA is used from the next start
      const es = await T.engineStatus().catch(() => null);
      if (es && es.available) {
        const gpu = /CUDA|Tensorrt/i.test(es.provider);
        show(s, gpu
          ? `<b>Grafikkortet er i brug</b>: ${esc(es.device)}. Analyserne kører nu på ${esc(s.device || "NVIDIA-grafikkortet")}.`
          : `GPU-pakken er installeret, men motoren bruger stadig processoren: ${esc(es.message || "ukendt årsag")}. Prøv at genstarte programmet.`);
      }
    } catch (e) {
      show(st, e.code === "cancelled" ? "Hentningen blev annulleret. Allerede hentede dele genbruges næste gang." : "Hentningen mislykkedes: " + esc(e.message || String(e)));
    }
  }
  bCancel.addEventListener("click", () => { cancelling = true; gpuPackCancel().catch(() => {}); text.textContent = "Annullerer …"; });
  bRemove.addEventListener("click", async () => {
    try { await gpuPackRemove(); show(await gpuPackStatus(), "GPU-pakken er fjernet. Grafikkortet bruges ikke længere fra næste start."); }
    catch (e) { text.textContent = "Kunne ikke fjerne: " + (e.message || e); }
  });
  // an install started earlier (on this or another page) keeps running in the engine: follow it here
  if (T.gpuPackProgress) {
    const cur = await T.gpuPackProgress().catch(() => null);
    if (cur && cur.running) {
      busyUi(); onProg(cur.progress);
      let c;
      for (;;) {
        await new Promise((r) => setTimeout(r, 700));
        c = await T.gpuPackProgress().catch(() => null);
        if (!c || !c.running) break;
        onProg(c.progress);
      }
      const s = await gpuPackStatus();
      const err = c && c.progress && c.progress.error;
      show(s, err && c.progress.code !== "cancelled" ? "Hentningen mislykkedes: " + esc(err)
        : (cancelling || err) && !s.installed ? "Hentningen blev annulleret. Allerede hentede dele genbruges næste gang." : undefined);
    }
  }
})();

// desktop app only: share the engine on the network
(async () => {
  await detect();
  const T = engine();
  if (!T || T.kind !== "desktop") return;
  const card = $("[data-share]"); card.hidden = false;
  const q = (s) => $(s, card);
  const chip = q("[data-share-chip]"), btn = q("[data-share-toggle]"), info = q("[data-share-info]");
  const show = (st) => {
    chip.className = "chip " + (st.running ? "ok" : "");
    chip.lastElementChild.textContent = st.running ? "deler på port " + st.port : "slået fra";
    btn.textContent = st.running ? "Slå deling fra" : "Slå deling til";
    q("[data-share-reset]").hidden = !st.running;
    q("[data-share-port]").disabled = st.running;
    info.hidden = !st.running;
    if (!st.running) return;
    q("[data-share-url]").textContent = st.urls[0];
    // the QR code is SVG made by Rust from a fixed URL, so it is safe to use as markup
    q("[data-share-qr]").innerHTML = st.qr_svg || "";
    q("[data-share-token-box]").hidden = !st.token;
    q("[data-share-token]").textContent = st.token || "";
    q("[data-share-users]").textContent = `${st.user_count} bruger(e). Flere brugere oprettes på serverens side, når du er logget ind som admin.`;
  };
  shareStatus().then(show).catch(() => {});
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try { show(btn.textContent.includes("fra") ? await shareStop() : await shareStart(+q("[data-share-port]").value || 8765)); }
    catch (e) { q("[data-share-url]").textContent = ""; info.hidden = false; q("[data-share-users]").textContent = "Fejl: " + (e.message || e); }
    btn.disabled = false;
  });
  q("[data-share-reset]").addEventListener("click", async () => { try { show(await shareResetToken()); } catch (e) { q("[data-share-users]").textContent = "Fejl: " + (e.message || e); } });
})();

// desktop app only: updates (release builds)
(async () => {
  await detect();
  const T = engine();
  if (!T || T.kind !== "desktop") return;
  const card = $("[data-update]"), text = $("[data-update-text]", card), chk = $("[data-update-check]", card), inst = $("[data-update-install]", card);
  card.hidden = false;
  chk.addEventListener("click", async () => {
    chk.disabled = true; text.textContent = "Søger …";
    try {
      const u = await updateCheck();
      if (!u.available) text.textContent = `Version ${u.current}. Denne udgave opdateres ikke i programmet (hent en ny udgave fra siden, du installerede den fra).`;
      else if (!u.version) text.textContent = `Du har den nyeste version (${u.current}).`;
      else { text.textContent = `Version ${u.version} er klar (du har ${u.current}).${u.notes ? " " + u.notes : ""}`; inst.hidden = false; }
    } catch (e) { text.textContent = "Fejl: " + (e.message || e); }
    chk.disabled = false;
  });
  inst.addEventListener("click", async () => {
    inst.disabled = true; text.textContent = "Henter og installerer …";
    try { await updateInstall(); text.textContent = "Opdateringen er installeret. Luk og start Nattræk igen for at bruge den nye version."; inst.hidden = true; }
    catch (e) { text.textContent = "Fejl: " + (e.message || e); inst.disabled = false; }
  });
})();
