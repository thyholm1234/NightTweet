// Server mode: the page is served by `nattraek serve`, login with a token, upload and analysis on the server.
import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const bin = process.env.NATTRAEK_BIN || path.join(root, "target/debug/nattraek");
const PORT = 8798;
let proc, data, token = "";

test.describe.configure({ mode: "serial" });
// The CI web job has no Rust build; the e2e-server job sets NATTRAEK_E2E_SERVER=1 so a missing binary fails there.
test.skip(!existsSync(bin) && process.env.NATTRAEK_E2E_SERVER !== "1", `no server binary at ${bin}`);

test.beforeAll(async () => {
  data = mkdtempSync(path.join(tmpdir(), "nattraek-e2e-"));
  proc = spawn(bin, ["serve", "--bind", `127.0.0.1:${PORT}`, "--data", data, "--web", path.join(root, "dist"), "--provider", "cpu"], {
    cwd: root, env: { ...process.env, CUDA_VISIBLE_DEVICES: "" },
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

test("the app sends you to the login, the token logs you in, the page is cross-origin isolated", async ({ page }) => {
  const problems = [];
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) problems.push("csp: " + m.text()); });
  await page.goto(url("/app/"));
  await page.waitForURL(/\/login\/?$/);
  await expect(page.locator("[data-auth-title]").first()).toHaveText("Log ind på serveren");
  await page.locator("[data-auth-login]").fill("1.wrong");
  await page.locator("[data-auth-submit]").click();
  await expect(page.locator("[data-auth-msg]")).toContainText("ikke gyldigt");
  await page.locator("[data-auth-login]").fill(token);
  await page.locator("[data-auth-submit]").click();
  await page.waitForURL(/\/app\/?$/);
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  await page.waitForLoadState("networkidle");
  expect(problems).toEqual([]);
});

test("a recording is uploaded and analysed on the server", async ({ page }) => {
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  await page.goto(url("/login/"));
  await page.locator("[data-auth-login]").fill(token);
  await page.locator("[data-auth-submit]").click();
  await page.waitForURL(/\/app\/?$/);
  await expect(page.locator("[data-fname]")).toContainText("demo", { timeout: 20_000 });   // the page has started (the demo night is open)
  await page.locator("[data-file-in]").setInputFiles(path.join(root, "tests/golden/clips/bird01_iliacus.wav"));
  await expect(page.locator("[data-fname]")).toHaveText("bird01_iliacus.wav", { timeout: 20_000 });   // opened (not the demo night)
  await page.locator(".start-dlg button[value=ok]").click();   // approve the start time read from the file
  await page.locator("[data-analyse]").click();
  await expect(page.locator("[data-prog-text]")).toContainText(/Færdig: \d+ fund/, { timeout: 60_000 });
  await expect(page.locator("[data-prog-text]")).toContainText("server:");
  const done = await page.locator("[data-prog-text]").innerText();
  expect(+done.match(/Færdig: (\d+) fund/)[1]).toBeGreaterThan(0);   // raw hits; the toolbar threshold decides what is listed
  expect(problems).toEqual([]);
});

test("the System page shows the server's engine", async ({ page }) => {
  await page.goto(url("/login/"));
  await page.locator("[data-auth-login]").fill(token);
  await page.locator("[data-auth-submit]").click();
  await page.waitForURL(/\/app\/?$/);
  await page.goto(url("/platform/"));
  await expect(page.locator("[data-native-msg]")).toContainText("Native motor: CPU", { timeout: 30_000 });
});
