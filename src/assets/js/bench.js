// Measures one backend in a page of its own (started by benchmarkBackends on the System page).
import { benchBackend, getModel, releaseGpu } from "/assets/js/models.js";
const q = new URLSearchParams(location.search), b = q.get("b");
const say = (m) => parent.postMessage({ nattraekBench: b, ...m }, location.origin);
let msg;
try {
  const rec = await getModel(q.get("model"));
  if (!rec) throw new Error("modellen findes ikke");
  msg = { row: await benchBackend(rec, b, q.get("quick") === "1", (status) => say({ status })) };
} catch (e) { msg = { error: String((e && e.message) || e) }; }
await releaseGpu();   // free the graphics memory now: the next measurement starts as soon as this frame reports
say(msg);
