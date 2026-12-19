// The desktop app's Tauri security settings must not break the web app:
// * "freezePrototype": true froze Object.prototype, and TF.js failed while loading;
// * the CSP has no 'unsafe-eval', and TF.js fell back to Function("r", "regeneratorRuntime = r") when that global
//   did not exist ("TensorFlow.js kunne ikke starte" in the app). loadTf defines it first.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const security = JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8")).app.security;
const csp = Object.entries(security.csp).map(([k, v]) => `${k} ${v}`).join("; ");

test("TF.js starts under the desktop app's CSP and prototype setting", async ({ page }) => {
  if (security.freezePrototype) await page.addInitScript(() => Object.freeze(Object.prototype));
  // every response gets the desktop app's CSP and isolation headers
  await page.route("**/*", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), "content-security-policy": csp, ...security.headers } });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/platform/");
  const backend = await page.evaluate(async () => {
    const m = await import("/assets/js/models.js");
    try { return (await m.loadTf()).backend; } catch (e) { return "failed: " + e.message; }
  });
  expect(backend).not.toMatch(/^failed/);
  expect(errors.filter((m) => /EvalError|unsafe-eval|read only property/.test(m))).toEqual([]);
  // requests still in flight (the page keeps polling) must not reach the route handler after the test
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
