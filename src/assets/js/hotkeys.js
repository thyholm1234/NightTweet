// User-configurable keyboard shortcuts: a table of actions, a key per action (saved in this browser),
// a settings panel to change them, and one dispatcher for keydown.
import { store, esc, toast } from "./common.js";

const KEY = "nattraek.keys";
export const ACTIONS = [
  { id: "play", label: "Afspil / stop fra markøren", key: " " },
  { id: "next", label: "Næste side", key: "ArrowRight" },
  { id: "prev", label: "Forrige side", key: "ArrowLeft" },
  { id: "first", label: "Første side", key: "Home" },
  { id: "last", label: "Sidste side", key: "End" },
  { id: "mark", label: "Markér 2 s fra markøren", key: "m" },
  { id: "analyse", label: "Åbn analysevindue for markeringen", key: "a" },
  { id: "similar", label: "Find lignende lyde (vektorsøgning)", key: "s" },
  { id: "train", label: "Føj markeringen til træningssættet", key: "t" },
  { id: "clear", label: "Fjern markeringen", key: "Escape" },
  { id: "species", label: "Skriv art", key: "n" },
  { id: "note", label: "Skriv kommentar", key: "c" },
  { id: "callsUp", label: "Flere kald", key: "+" },
  { id: "callsDown", label: "Færre kald", key: "-" },
  { id: "save", label: "Gem indtastning ved markøren", key: "Enter" },
];
const NAMES = { " ": "Mellemrum", ArrowRight: "→", ArrowLeft: "←", ArrowUp: "↑", ArrowDown: "↓", Escape: "Esc", PageDown: "PgDn", PageUp: "PgUp" };
export const keyName = (k) => (k ? k.replace(/^Shift\+/, "Shift+").split("+").map((p) => NAMES[p] || (p.length === 1 ? p.toUpperCase() : p)).join("+") : "ingen");
/** Event → key string ("m", "Shift+ArrowRight", " "). Plain letters ignore Shift so Caps Lock does not matter. */
export function eventKey(e) {
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return e.shiftKey && e.key.length > 1 ? "Shift+" + k : k;
}
const load = () => ({ ...Object.fromEntries(ACTIONS.map((a) => [a.id, a.key])), ...store.get(KEY, {}) });

/** handlers: { actionId: () => void }. Returns { render(host) }. */
export function setupHotkeys(handlers) {
  let map = load(), capturing = null;
  const byKey = () => new Map(Object.entries(map).filter(([, k]) => k).map(([id, k]) => [k, id]));
  document.addEventListener("keydown", (e) => {
    if (capturing) return;
    const tag = (e.target.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable;
    if (typing) { if (e.key === "Escape") e.target.blur(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // fixed extras
    if (e.key === "PageDown") { e.preventDefault(); handlers.next && handlers.next(); return; }
    if (e.key === "PageUp") { e.preventDefault(); handlers.prev && handlers.prev(); return; }
    const id = byKey().get(eventKey(e));
    if (id && handlers[id]) { e.preventDefault(); handlers[id](); }
  });
  function render(host) {
    host.innerHTML = `<table class="tbl" style="max-width:680px"><caption class="sr-only">Genveje</caption>
      <thead><tr><th>Handling</th><th>Tast</th><th></th></tr></thead>
      <tbody>${ACTIONS.map((a) => `<tr><td>${esc(a.label)}</td><td><kbd data-key-of="${a.id}">${esc(keyName(map[a.id]))}</kbd></td><td><button class="btn btn-sm" type="button" data-rebind="${a.id}" aria-label="Skift tast til: ${esc(a.label)}">Skift</button></td></tr>`).join("")}
      <tr><td colspan="3" class="muted small">Faste: <kbd>PgDn</kbd>/<kbd>PgUp</kbd> skifter side · klik i spektrogrammet sætter markøren · træk markerer et område · dobbeltklik afspiller herfra · pil i spektrogrammet flytter markøren (<kbd>Shift</kbd> = 5 s).</td></tr></tbody></table>
      <p><button class="btn btn-sm" type="button" data-keys-reset>Nulstil alle genveje</button></p>`;
    host.querySelectorAll("[data-rebind]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.rebind;
      capturing = id; b.textContent = "Tryk en tast … (Esc afbryder, Backspace fjerner)";
      const onKey = (e) => {
        e.preventDefault(); e.stopPropagation();
        document.removeEventListener("keydown", onKey, true); capturing = null;
        if (e.key === "Escape") { render(host); return; }
        if (e.key === "Backspace" || e.key === "Delete") map[id] = "";
        else {
          if (["Shift", "Control", "Alt", "Meta", "Tab"].includes(e.key)) { toast("Den tast kan ikke bruges"); render(host); return; }
          const k = eventKey(e), clash = Object.entries(map).find(([o, v]) => o !== id && v === k);
          if (clash) { toast(`${keyName(k)} bruges allerede til “${ACTIONS.find((a) => a.id === clash[0]).label}”`, 4500); render(host); return; }
          map[id] = k;
        }
        store.set(KEY, map); render(host); host.querySelector(`[data-rebind="${id}"]`).focus();
      };
      document.addEventListener("keydown", onKey, true);
    }));
    host.querySelector("[data-keys-reset]").addEventListener("click", () => { map = Object.fromEntries(ACTIONS.map((a) => [a.id, a.key])); store.set(KEY, map); render(host); toast("Genvejene er nulstillet"); });
  }
  return { render, keyName: (id) => keyName(map[id]) };
}
