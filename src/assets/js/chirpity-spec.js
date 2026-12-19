// Shared by models.js (browser) and tools/golden/reference.mjs (Node): the reference must use exactly this code.

// Chirpity's models take a 256×384 spectrogram image: |STFT| (512 samples, step 186, Hann) of 3 s at 24 kHz,
// frequency axis flipped, the lowest 10 rows divided by 5, each image scaled to 0…255. The STFT is a strided
// convolution with windowed cos/sin kernels, so it runs on the same backend (WebGPU) as the network.
// The steps are fixed by what the model was trained on; the implementation (STFT as a convolution) is the app's own.
export function chirpityKernels(tf, N) {
  const bins = N / 2, k = new Float32Array(N * bins * 2);
  for (let n = 0; n < N; n++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
    for (let b = 0; b < bins; b++) { const a = (2 * Math.PI * n * b) / N; k[(n * bins * 2) + b] = w * Math.cos(a); k[(n * bins * 2) + bins + b] = -w * Math.sin(a); }
  }
  return tf.keep(tf.tensor3d(k, [N, 1, bins * 2]));
}
export function chirpitySpec(tf, x, kern, H, W) {
  return tf.tidy(() => {
    const z = tf.conv1d(x.expandDims(-1), kern, 186, "valid");                 // [n, frames, 2·bins]
    const [re, im] = tf.split(z, 2, 2);
    let s = re.square().add(im.square()).sqrt();                               // [n, frames, bins]
    s = s.slice([0, 0, 0], [-1, W, H]).transpose([0, 2, 1]).reverse([1]);       // [n, H, W], low frequencies at the bottom
    const [top, bottom] = tf.split(s, [H - 10, 10], 1);
    const img = tf.concat([top, bottom.div(5)], 1);
    return img.mul(255).divNoNan(img.max([1, 2], true)).expandDims(-1);
  });
}
