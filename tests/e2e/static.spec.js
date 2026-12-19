// The browser path must keep working without any native engine (static build, no server API).
import { test, expect } from "@playwright/test";

test("System page self-test passes with dsp.wasm", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/platform/");
  const chip = page.locator("[data-test-chip]");
  await expect(chip).toHaveClass(/\b(ok|bad)\b/, { timeout: 30_000 });
  const rows = await page.locator("[data-tests] tbody tr").allInnerTexts();
  expect(rows.join("\n")).not.toContain("✗");
  await expect(chip).toHaveClass(/\bok\b/);
  expect(errors).toEqual([]);
});

test("analyser page loads without script errors", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/app/");
  await page.waitForLoadState("networkidle");
  expect(errors).toEqual([]);
});

test("the toolbar's confidence slider sets the filter threshold", async ({ page }) => {
  await page.goto("/app/");
  await page.waitForLoadState("networkidle");
  const slider = page.locator("[data-thr]");
  await slider.fill("80");
  await expect(page.locator("[data-thr-out]")).toHaveText("80 %");
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("nattraek.filters") || "{}").threshold);
  expect(stored).toBeCloseTo(0.8);
  await page.reload();
  await expect(page.locator("[data-thr-out]")).toHaveText("80 %");
});
