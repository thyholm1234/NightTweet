// The shared Chirpity front end (chirpity-spec.js) must load in the browser like before.
import { test, expect } from "@playwright/test";

test("chirpity-spec.js gives a 256×384 image scaled to 0…255", async ({ page }) => {
  await page.goto("/app/");
  const r = await page.evaluate(async () => {
    const { loadTf } = await import("/assets/js/models.js");
    const { tf } = await loadTf("cpu");
    const { chirpityKernels, chirpitySpec } = await import("/assets/js/chirpity-spec.js");
    const x = tf.tensor2d(Float32Array.from({ length: 72000 }, (_, i) => Math.sin(i * 0.3)), [1, 72000]);
    const img = chirpitySpec(tf, x, chirpityKernels(tf, 512), 256, 384);
    const max = (await img.max().data())[0];
    return { shape: img.shape, max };
  });
  expect(r.shape).toEqual([1, 256, 384, 1]);
  expect(r.max).toBeCloseTo(255, 1);
});
