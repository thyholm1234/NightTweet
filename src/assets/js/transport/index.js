// Picks the transport: the Tauri app (desktop), a Nattræk server (the page is served by it), or none (static hosting:
// everything runs in the browser). `engine()` is the active transport module or null.

import * as tauri from "./tauri.js";
import * as server from "./server.js";

let active = tauri.isNative() ? tauri : null;
let detected = active ? Promise.resolve(active) : null;
let serverState = null;

/** Looks once for a server; resolves with the active transport (or null). */
export function detect() {
  if (!detected) {
    detected = server.probe().then((s) => { serverState = s; active = s ? server : null; return active; });
  }
  return detected;
}
/** The transport whose native engine analyses, or null: a server without ONNX Runtime and models (the Docker image)
 * only hosts the page and keeps the person's data, so the browser analyses (WebGL). */
export const engine = () => (active === server && serverState && serverState.engine === false ? null : active);
/** The transport itself, also when it has no engine (login, synced data). */
export const transport = () => active;
export const serverInfo = () => serverState;

/** Server mode needs a login: sends the page to /login/ when there is no session. Resolves with the transport. */
export async function requireLogin() {
  const t = await detect();
  if (t === server && !serverState.authenticated) {
    location.href = "/login/";
    await new Promise(() => {});
  }
  return t;
}
