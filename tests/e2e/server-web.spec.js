// The Docker setup: `nattraek serve` without ONNX Runtime and models hosts the web app, accounts and each person's
// synced data. Analysis runs in the browser; the analysed night reaches the account and shows up in another browser.
import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const bin = process.env.NATTRAEK_BIN || path.join(root, "target/debug/nattraek");
const PORT = 8797;
let proc, data, token = "";

test.describe.configure({ mode: "serial" });
test.skip(!existsSync(bin) && process.env.NATTRAEK_E2E_SERVER !== "1", `no server binary at ${bin}`);

test.beforeAll(async () => {
  data = mkdtempSync(path.join(tmpdir(), "nattraek-e2e-web-"));
  const noModels = path.join(data, "no-models");
  // no models and no ONNX Runtime: like the Docker image
  proc = spawn(bin, ["serve", "--bind", `127.0.0.1:${PORT}`, "--data", path.join(data, "d"), "--web", path.join(root, "dist")], {
    cwd: data, env: { ...process.env, NATTRAEK_MODELS: noModels, NATTRAEK_ORT_DYLIB: path.join(data, "none.so") },
  });
  await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("server did not start: " + buf)), 30_000);
    proc.stderr.on("data", (d) => {
      buf += d;
      const m = buf.match(/Token \(vises kun denne ene gang\): (\S+)/);
      if (m && /lytter på/.test(buf)) { token = m[1]; clearTimeout(t); resolve(); }
    });
    proc.on("exit", () => reject(new Error("server exited: " + buf)));
  });
});
test.afterAll(() => { proc && proc.kill(); if (data) rmSync(data, { recursive: true, force: true }); });

const url = (p) => `http://127.0.0.1:${PORT}${p}`;
async function login(page) {
  await page.goto(url("/login/"));
  await page.locator("[data-auth-login]").fill(token);
  await page.locator("[data-auth-submit]").click();
  await page.waitForURL(/\/app\/?$/);
}

test("a night analysed in the browser is stored in the account and shown in another browser", async ({ browser }) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const problems = [];
  a.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  await login(a);
  const session = await a.evaluate(async () => (await fetch("/api/session")).json());
  expect(session.engine).toBe(false);
  // the browser's own model (no engine on the server)
  const name = await a.evaluate(async () => {
    const M = await import(document.querySelector('script[src*="/assets/js/app.js"]').src.replace("/app.js", "/models.js"));
    const rec = await M.installFromServer("birdnet-v2.4", () => {});
    M.activeModel.set(rec.name); localStorage.setItem("nattraek.models.sel", JSON.stringify([rec.name]));
    return { name: rec.name, native: M.nativeIdFor(rec) };
  });
  expect(name.native).toBeNull();
  await a.locator("#file-in").setInputFiles(path.join(root, "tests/golden/clips/bird09_cinerea.wav"));
  await expect(a.locator("[data-fname]")).toHaveText("bird09_cinerea.wav");
  await a.locator(".start-dlg button[value=ok]").click();   // approve the start time read from the file
  await a.locator("[data-analyse]").click();
  await expect(a.locator("[data-prog-text]")).toContainText("Færdig", { timeout: 150_000 });
  // analysed by the browser, not by a server engine
  expect(await a.locator("[data-prog-text]").textContent()).not.toMatch(/server|native/i);
  // one entry typed in for the recording: the count page lists nights built from entries (not sound files)
  await a.locator("[data-sp]").fill("Vindrossel");
  await a.locator("[data-save]").click();
  // the recording and the entry reach the account (queued writes are sent within a few seconds)
  await expect.poll(async () => a.evaluate(async () => {
    const r = await (await fetch("/api/data?since=0")).json();
    const recs = r.docs.filter((d) => d.kind === "rec" && d.body && d.body.name === "bird09_cinerea.wav" && d.body.dets.length > 0).length;
    const entries = r.docs.filter((d) => d.kind === "entry" && d.body && d.body.recName === "bird09_cinerea.wav" && d.body.sp === "Vindrossel").length;
    return [recs, entries];
  }), { timeout: 20_000 }).toEqual([1, 1]);
  expect(problems).toEqual([]);

  // another browser (empty storage) logs in to the same account: it gets the analysed recording, and the count
  // page shows the night with its entry
  const ctxB = await browser.newContext();
  const b = await ctxB.newPage();
  await login(b);
  await b.goto(url("/features/actions/"));
  const night = b.locator("[data-nights] tbody tr[data-night]");
  await expect(night).toHaveCount(1, { timeout: 20_000 });
  await expect(night.locator("td").nth(3)).toHaveText("1");   // Indtastninger
  expect(await b.evaluate(() => (JSON.parse(localStorage.getItem("nattraek.recs") || "[]"))
    .map((k) => JSON.parse(localStorage.getItem("nattraek.rec." + k) || "null"))
    .filter((r) => r && r.name === "bird09_cinerea.wav" && r.dets.length > 0).length)).toBe(1);
  await ctxA.close(); await ctxB.close();
});
