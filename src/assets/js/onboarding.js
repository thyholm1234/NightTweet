// Start guide for the desktop app: shown once on first start (and again from the System page). Three steps:
// welcome, the graphics card (offers the NVIDIA GPU pack when a driver is found), and how to begin.
import { esc, store } from "./common.js";
import { isNative, gpuPackStatus, gpuPackInstall, gpuPackCancel, openUrl } from "./transport/tauri.js";

const DONE_KEY = "nattraek.onboarded.v1";
const fmtBytes = (b) => (b >= 2 ** 30 ? (b / 2 ** 30).toFixed(1).replace(".", ",") + " GB" : Math.round(b / 2 ** 20) + " MB");

/** Opens the guide on the first start of the desktop app. */
export function maybeShowOnboarding() {
  if (!isNative() || store.get(DONE_KEY, false)) return;
  showOnboarding();
}

/** Opens the guide (desktop app only). Resolves when it is closed. */
export function showOnboarding() {
  if (!isNative()) return Promise.resolve();
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "mode-dlg onb";
    dlg.setAttribute("aria-labelledby", "onb-h");
    document.body.appendChild(dlg);
    let step = 0;
    let pack = null; // GPU pack status, fetched on the way to step 2
    let busy = false; // a download is running: the guide cannot be closed

    const dots = () => `<ol class="onb-steps" aria-label="Trin">${[0, 1, 2]
      .map((i) => `<li class="${i === step ? "on" : i < step ? "done" : ""}"${i === step ? ' aria-current="step"' : ""}><span class="sr-only">Trin ${i + 1}</span></li>`).join("")}</ol>`;

    const finish = () => {
      if (busy) return;
      store.set(DONE_KEY, true);
      dlg.close();
    };

    const render = () => {
      if (step === 0) {
        dlg.innerHTML = `${dots()}
          <h2 id="onb-h">Velkommen til Nattræk</h2>
          <p>Nattræk finder fuglekald i dine natoptagelser med BirdNET og Chirpity, viser dem i et spektrogram og laver nattens totaler, klar til Trektellen.</p>
          <ul class="onb-list">
            <li><b>Alt sker på din computer.</b> Lydfilerne sendes ingen steder hen.</li>
            <li><b>Modellerne hentes, når du skal bruge dem.</b> Ved første analyse henter programmet BirdNET V2.4 (67 MB). Bagefter virker det uden internet.</li>
            <li>Guiden tager under et minut. Du kan altid finde indstillingerne igen under <b>System</b>.</li>
          </ul>
          <div class="onb-foot"><button class="btn btn-sm" data-skip>Spring guiden over</button><button class="btn btn-primary" data-next autofocus>Kom i gang</button></div>`;
      } else if (step === 1) {
        dlg.innerHTML = `${dots()}<h2 id="onb-h">Grafikkort</h2><div data-gpu><p class="muted">Undersøger computeren …</p></div>
          <div class="onb-foot"><button class="btn btn-sm" data-back>Tilbage</button><button class="btn btn-primary" data-next>Videre</button></div>`;
        renderGpu();
      } else {
        const gpu = pack && pack.installed;
        dlg.innerHTML = `${dots()}
          <h2 id="onb-h">Klar</h2>
          <p>${gpu ? "Analyserne kører på dit NVIDIA-grafikkort." : "Analyserne kører på processoren."} Sådan kommer du i gang:</p>
          <ol class="onb-list">
            <li><b>Åbn lydfiler</b> med knappen øverst, eller træk filer eller en hel mappe ind i vinduet.</li>
            <li>Vælg <b>Analysér …</b>. Fundene dukker op i spektrogrammet, mens analysen kører.</li>
            <li>Under <b>Nattens total</b> får du tallene pr. time, klar til at taste ind på Trektellen.</li>
          </ol>
          <p class="small muted">Under System kan du måle hastigheden, hente eller fjerne GPU-understøttelse og vise denne guide igen.</p>
          <div class="onb-foot"><button class="btn btn-sm" data-back>Tilbage</button><button class="btn btn-primary" data-done autofocus>Start Nattræk</button></div>`;
      }
    };

    // step 2: what the computer has, and the GPU pack offer
    const renderGpu = async () => {
      const box = dlg.querySelector("[data-gpu]");
      if (!pack) {
        try { pack = await gpuPackStatus(); } catch { pack = { supported: false, driver: false }; }
      }
      if (step !== 1 || !box.isConnected) return;
      const dev = esc(pack.device || "NVIDIA-grafikkort");
      if (!pack.supported || !pack.driver) {
        box.innerHTML = `<p>Der er ikke fundet et NVIDIA-grafikkort med driver, så Nattræk bruger <b>processoren</b>. Den klarer en hel nat på få minutter.</p>
          <p class="small muted">Har du et NVIDIA-kort, så installér NVIDIA's driver og åbn guiden igen fra System-siden.</p>`;
        return;
      }
      if (!pack.driver_ok) {
        box.innerHTML = `<p>Fundet: <b>${dev}</b>.</p><p>${esc(pack.message)}. Indtil driveren er opdateret, bruger Nattræk processoren.</p>`;
        return;
      }
      if (pack.installed) {
        box.innerHTML = `<p class="onb-ok">✓ <b>${dev}</b> er klar. GPU-understøttelsen er installeret${pack.loaded ? " og i brug" : ". Genstart programmet for at tage den i brug"}.</p>`;
        return;
      }
      box.innerHTML = `<p>Fundet: <b>${dev}</b>.</p>
        <p>Nattræk kan analysere på grafikkortet, men skal bruge NVIDIA's CUDA- og cuDNN-biblioteker og ONNX Runtime til CUDA. De følger ikke med installeren. Programmet kan hente dem direkte fra NVIDIA og Microsoft (ca. ${fmtBytes(pack.download_bytes)}) og kontrollerer hver fil. Bagefter skal programmet genstartes én gang.</p>
        <p class="small muted">På mindre grafikkort kan processoren være lige så hurtig. Under System → Automatisk optimering kan du sammenligne bagefter. Uden pakken virker alt stadig, bare på processoren.</p>
        <div class="mode-choices">
          <button class="mode-choice" data-install><b>Hent GPU-understøttelse</b><span>Ca. ${fmtBytes(pack.download_bytes)} fra developer.download.nvidia.com. Du kan arbejde videre, når den er hentet.</span></button>
          <button class="mode-choice" data-later><b>Ikke nu</b><span>Brug processoren. Du kan hente pakken senere under System.</span></button>
        </div>
        <p class="small muted">Ved at hente accepterer du NVIDIA's licensvilkår for <a href="https://docs.nvidia.com/cuda/eula/" data-ext>CUDA Toolkit</a> og <a href="https://docs.nvidia.com/deeplearning/cudnn/latest/reference/eula.html" data-ext>cuDNN</a>.</p>`;
    };

    const install = async () => {
      const box = dlg.querySelector("[data-gpu]");
      busy = true;
      dlg.querySelector("[data-next]").disabled = true;
      dlg.querySelector("[data-back]").disabled = true;
      box.innerHTML = `<p data-msg aria-live="polite">Starter hentningen …</p>
        <div class="progress" role="progressbar" aria-label="Hentning af GPU-understøttelse" aria-valuemin="0" aria-valuemax="100"><i></i></div>
        <p><button class="btn btn-sm" data-cancel>Annullér</button></p>`;
      const msg = box.querySelector("[data-msg]"), bar = box.querySelector(".progress"), fill = bar.firstElementChild;
      try {
        pack = await gpuPackInstall((p) => {
          const share = p.total ? p.done / p.total : 0;
          const pct = Math.round(((p.index + (p.phase === "extract" ? 1 : share * 0.9)) / p.count) * 100);
          fill.style.width = pct + "%";
          bar.setAttribute("aria-valuenow", String(pct));
          msg.textContent = p.phase === "download"
            ? `Henter ${p.archive} (${p.index + 1} af ${p.count}): ${fmtBytes(p.done)} af ${fmtBytes(p.total)}`
            : p.phase === "extract" ? `Pakker ${p.archive} ud …` : "Færdig";
        });
        busy = false;
        box.innerHTML = `<p class="onb-ok">✓ GPU-understøttelsen er installeret${pack.loaded ? ", og grafikkortet bruges fra nu af" : ". Genstart programmet for at tage den i brug"}.</p>`;
      } catch (e) {
        busy = false;
        box.innerHTML = `<p>${e && e.code === "cancelled" ? "Hentningen blev annulleret. Det hentede gemmes, så næste forsøg fortsætter, hvor det slap." : "Hentningen mislykkedes: " + esc((e && e.message) || String(e))}</p>
          <p class="small muted">Du kan prøve igen under System. Indtil da bruges processoren.</p>`;
      }
      dlg.querySelector("[data-next]").disabled = false;
      dlg.querySelector("[data-back]").disabled = false;
    };

    dlg.addEventListener("click", (e) => {
      const t = e.target.closest("button, a");
      if (!t) return;
      if (t.matches("a[data-ext]")) { e.preventDefault(); openUrl(t.href).catch(() => {}); return; }
      if (t.matches("[data-next]")) { step++; render(); }
      else if (t.matches("[data-back]")) { step--; render(); }
      else if (t.matches("[data-skip], [data-done]")) finish();
      else if (t.matches("[data-later]")) { step = 2; render(); }
      else if (t.matches("[data-install]")) install();
      else if (t.matches("[data-cancel]")) { gpuPackCancel().catch(() => {}); t.disabled = true; t.textContent = "Annullerer …"; }
    });
    // Escape closes the guide, but never during a download
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(); });
    dlg.addEventListener("close", () => { dlg.remove(); resolve(); });
    render();
    dlg.showModal();
  });
}
