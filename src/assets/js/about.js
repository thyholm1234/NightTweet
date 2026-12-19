import { initShell, esc } from "./common.js";
import { ACTIONS, keyName } from "./hotkeys.js";
import { engine, detect } from "./transport/index.js";

initShell();
document.querySelector("[data-about-keys] tbody").innerHTML = ACTIONS.map((a) => `<tr><td>${esc(a.label)}</td><td><kbd>${esc(keyName(a.key))}</kbd></td></tr>`).join("");

(async () => {
  const mode = await detect();
  const T = engine();
  const set = (s, v) => (document.querySelector(s).textContent = v);
  set("[data-about-mode]", T ? (T.kind === "desktop" ? "Desktop-app (native motor)" : "Server (native motor)") : "Browser (TensorFlow.js)");
  if (!T) { set("[data-about-version]", "–"); set("[data-about-engine-name]", "Browserens egen motor"); return; }
  try {
    const st = await T.status();
    set("[data-about-version]", st.version || "–");
    set("[data-about-engine-name]", [st.device, st.runtime].filter(Boolean).join(" · ") || "ukendt");
  } catch { set("[data-about-version]", "–"); set("[data-about-engine-name]", "ikke tilgængelig"); }
})();
