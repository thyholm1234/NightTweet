// Offline start of the static edition (service worker), the About page and the result exports.
import { test, expect } from "@playwright/test";

test("the app starts offline after the first visit", async ({ page, context }) => {
  await page.goto("/app/");
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(async () => (await caches.keys()).some((k) => k.startsWith("nattraek-shell-")));
  await page.reload();   // the page is now controlled by the worker
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const cached = await page.evaluate(async () => { const k = (await caches.keys()).find((n) => n.startsWith("nattraek-shell-")); return (await (await caches.open(k)).keys()).length; });
  expect(cached).toBeGreaterThan(30);
  await context.setOffline(true);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/app/");
  await expect(page.locator("[data-fname]")).toContainText("demo", { timeout: 20_000 });
  await page.goto("/om/");
  await expect(page.locator("h1")).toHaveText("Om Nattræk");
  expect(errors).toEqual([]);
  await context.setOffline(false);
});

test("the manifest is valid and linked", async ({ page, request }) => {
  await page.goto("/om/");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  const m = await (await request.get("/manifest.webmanifest")).json();
  expect(m.start_url).toBe("/app/");
  expect(m.display).toBe("standalone");
  expect(m.icons.length).toBeGreaterThan(0);
});

test("the About page credits the models and their licence", async ({ page }) => {
  await page.goto("/om/");
  const text = await page.locator("main").innerText();
  for (const s of ["BirdNET", "Chirpity", "CC BY-NC-SA 4.0", "xeno-canto"]) expect(text).toContain(s);
  expect(await page.locator("[data-about-keys] tbody tr").count()).toBeGreaterThan(5);
});

test("result files have the Raven and Audacity layouts", async ({ page }) => {
  await page.goto("/om/");
  const out = await page.evaluate(async () => {
    const m = await import("/assets/js/results-export.js");
    const d = [{ t: 12, dur: 3, label: "Rødvingedrossel", sci: "Turdus iliacus", conf: 0.8765, m: "BirdNET" }, { t: 3, dur: 3, label: "Solsort", sci: "Turdus merula", conf: 0.5, m: "BirdNET" }];
    return { raven: m.render("raven", "a b.wav", d, { lowHz: 0, highHz: 12000 }), aud: m.render("audacity", "a.wav", d), csv: m.render("csv", "a,b.wav", d), name: m.fileName({ name: "Nat 1.wav" }, "raven") };
  });
  const raven = out.raven.trim().split("\n");
  expect(raven[0].split("\t")).toHaveLength(12);
  expect(raven[1].split("\t").slice(0, 8)).toEqual(["1", "Spectrogram 1", "1", "a b.wav", "3.000", "6.000", "0", "12000"]);   // sorted by time
  expect(out.aud.split("\n")[0]).toBe("3.000000\t6.000000\tSolsort (50 %)");
  expect(out.csv.split("\n")[1].startsWith('"a,b.wav",3.000,6.000,Turdus merula,Solsort,0.5000,BirdNET')).toBe(true);
  expect(out.name).toBe("Nat_1.selections.txt");
});
