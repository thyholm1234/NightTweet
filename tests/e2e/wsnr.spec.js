// Weighted SNR (dB(ISO/ITU)) in the analysis window: the numbers of wsnr.js, and the section in the window itself.
import { test, expect } from "@playwright/test";
import { weightedSnr, weightBoth, weightDb, gradeOf, ISO226_80, ITU468 } from "../../src/assets/js/wsnr.js";

const SR = 48000;
/** Repeatable white noise, uniform in ±amp. */
function noise(n, amp) {
  let s = 1;
  return Float32Array.from({ length: n }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 2 ** 31 - 1) * amp;
  });
}
const addTone = (x, sr, hz, amp, t0, t1) => {
  for (let i = Math.round(t0 * sr); i < t1 * sr; i++) x[i] += amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return x;
};
const rmsDb = (x, a, b) => {
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return 10 * Math.log10(s / (b - a));
};

test("the filters follow the published curves at several sample rates", async () => {
  for (const sr of [24000, 44100, 48000, 96000]) {
    for (const hz of [200, 1000, 3150, 6300, 10000]) {
      const x = addTone(new Float32Array(sr), sr, hz, 0.5, 0, 1);
      const w = await weightBoth(x, sr);
      const a = Math.round(0.3 * sr), b = Math.round(0.7 * sr), ref = rmsDb(x, a, b);
      expect(rmsDb(w.iso, a, b) - ref).toBeCloseTo(weightDb(ISO226_80, hz), 0);
      expect(rmsDb(w.itu, a, b) - ref).toBeCloseTo(weightDb(ITU468, hz), 0);
    }
  }
});

test("SNR follows the call's level, and grades follow the article's table", async () => {
  const at = async (amp) => weightedSnr(addTone(noise(12 * SR, 0.001), SR, 3420, amp, 5.5, 6), SR, 5 * SR, 7 * SR);
  const loud = await at(0.5), weak = await at(0.05);
  expect(loud.signalDb).toBeCloseTo(20 * Math.log10(0.5) + 4.27 - 3, 0);
  expect(loud.snr - weak.snr).toBeGreaterThanOrEqual(19);
  expect(loud.snr - weak.snr).toBeLessThanOrEqual(21);
  expect(loud).toMatchObject({ dense: false, clipped: false, lowRate: false });
  expect([50, 49, 35, 34, 20, 19, 6, 5, -3].map(gradeOf).join("")).toBe("ABBCCDDEE");
});

test("a sound outside the marking is not the signal; silence, density and clipping are reported", async () => {
  const x = addTone(addTone(noise(12 * SR, 0.001), SR, 3420, 0.05, 5.5, 6), SR, 3420, 0.9, 1, 2);
  const alone = await weightedSnr(addTone(noise(12 * SR, 0.001), SR, 3420, 0.05, 5.5, 6), SR, 5 * SR, 7 * SR);
  expect((await weightedSnr(x, SR, 5 * SR, 7 * SR)).snr).toBe(alone.snr);
  expect(await weightedSnr(x.slice().fill(0, 3 * SR, 4 * SR), SR, 5 * SR, 7 * SR)).toEqual({ silent: true });
  const busy = addTone(addTone(noise(12 * SR, 0.001), SR, 3000, 0.2, 0, 5.8), SR, 3000, 0.2, 6, 12);
  expect((await weightedSnr(busy, SR)).dense).toBe(true);
  expect((await weightedSnr(addTone(noise(12 * SR, 0.001), SR, 3420, 1, 5.5, 6), SR)).clipped).toBe(true);
  expect(await weightedSnr(new Float32Array(100), SR)).toBeNull();
});

test("the analysis window shows the SNR and the suggested quality", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/app/");
  await page.waitForLoadState("networkidle");
  if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
  const box = await page.locator(".sbox").first().boundingBox();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.locator("[data-sel-open]").click();
  const snr = page.locator("[data-an-snr]");
  await expect(snr).toContainText(/-?\d+ dB\(ISO\/ITU\)/, { timeout: 20_000 });
  await expect(snr.locator(".an-grade")).toHaveText(/^[A-E]$/);
  await expect(snr.locator("[data-an-snrcopy]")).toBeVisible();
  // the band shown in the window does not change it
  const before = await snr.innerText();
  await page.locator('[data-an="fLo"]').fill("3000");
  await page.locator('[data-an="fLo"]').press("Tab");
  expect(await snr.innerText()).toBe(before);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  expect(errors).toEqual([]);
});
