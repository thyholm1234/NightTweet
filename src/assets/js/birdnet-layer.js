// BirdNET's TensorFlow.js export (BirdNET_GLOBAL_6K_V2.4_Model_TFJS) is a Keras "layers-model" that
// contains one custom layer, MelSpecLayerSimple, which turns raw audio into two mel spectrograms.
// TensorFlow.js does not know that layer, so it is re-implemented here and registered before loading.
//
// The maths is fixed by the model: the layer's name, its config (frame length and step, the mel filterbank)
// and its weight `magnitude_scaling` are stored in BirdNET's model.json, and its output must match what the
// network was trained on: normalise each window to -1…1, STFT with a periodic Hann window, keep the REAL
// part of the spectrum, square it, multiply with the mel filterbank, raise to 1/(1+exp(magnitude_scaling)),
// flip the mel axis. This implementation is the app's own.
//
// The STFT is done as a strided 1-D convolution with Hann-windowed cosine kernels, restricted to the
// frequency bins the mel filterbank actually uses. That runs on every TF.js backend (WebGPU has no
// FFT kernel) and is far cheaper than a full 2048-point FFT per frame.

import { registerFftKernels, realStft, realStftGeneric } from "./webgpu-fft.js";

// per TF.js instance: a page that loads tf.min.js twice gets a second, empty layer registry
const registered = new WeakSet();

export function registerMelSpecLayer(tf) {
  if (registered.has(tf)) return;
  registered.add(tf);

  class MelSpecLayerSimple extends tf.layers.Layer {
    constructor(config) {
      super(config);
      this.sampleRate = config.sampleRate;
      this.specShape = config.specShape;
      this.frameStep = config.frameStep;
      this.frameLength = config.frameLength;
      this.fmin = config.fmin;
      this.fmax = config.fmax;
      this.mels = config.melFilterbank;           // [frameLength/2+1][melBins]
      const fb = config.melFilterbank;
      let lo = fb.length, hi = -1;
      for (let i = 0; i < fb.length; i++) if (fb[i].some((v) => v !== 0)) { if (i < lo) lo = i; hi = i; }
      if (hi < lo) { lo = 0; hi = fb.length - 1; }
      this.binLo = lo;
      const bins = hi - lo + 1, N = this.frameLength;
      // Hann-windowed cosine kernels: [N, 1, bins]
      const kern = new Float32Array(N * bins);
      for (let n = 0; n < N; n++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
        for (let k = 0; k < bins; k++) kern[n * bins + k] = w * Math.cos((2 * Math.PI * n * (k + lo)) / N);
      }
      this.nBins = bins;
      this.useFft = false;                       // switched on by verifyFft() when the GPU FFT agrees with the convolution
      this.kernel = tf.keep(tf.tensor3d(kern, [N, 1, bins]));
      this.melFb = tf.keep(tf.tensor2d(fb.slice(lo, hi + 1)));
    }

    build(inputShape) {
      this.magScale = this.addWeight("magnitude_scaling", [], "float32", tf.initializers.constant({ value: 1.23 }));
      super.build(inputShape);
    }

    computeOutputShape(inputShape) {
      return [inputShape[0], this.specShape[0], this.specShape[1], 1];
    }

    call(inputs) {
      return tf.tidy(() => {
        let x = Array.isArray(inputs) ? inputs[0] : inputs;          // [batch, samples]
        const mx = tf.max(x, -1, true), mn = tf.min(x, -1, true);
        x = x.sub(mn).divNoNan(mx.sub(mn)).mul(2).sub(1);
        const be = tf.getBackend();
        const spec = this.useFft && be === "webgpu"
          ? realStft(tf, x, this.frameLength, this.frameStep, this.binLo, this.nBins)               // own WebGPU FFT
          : this.useFft && be === "webgl"
            ? realStftGeneric(tf, x, this.frameLength, this.frameStep, this.binLo, this.nBins)      // rfft of the WebGL backend
            : tf.conv1d(x.expandDims(-1), this.kernel, this.frameStep, "valid");                    // [b, frames, bins]
        const exponent = tf.div(1, tf.add(1, tf.exp(this.magScale.read())));
        const mel = tf.matMul(spec.square().reshape([-1, spec.shape[2]]), this.melFb)  // [b*frames, melBins]
          .pow(exponent)
          .reshape([spec.shape[0], spec.shape[1], -1]);
        return mel.reverse(-1).transpose([0, 2, 1]).expandDims(-1);   // [b, melBins, frames, 1]
      });
    }

    /**
     * Use the FFT only if it (1) matches the convolution and (2) is actually faster on this graphics card.
     * The answer is remembered per backend, so the timing runs once.
     */
    async verifyFft() {
      this.useFft = false;
      const be = tf.getBackend();
      // The FFT paths are opt-in (localStorage nattraek.fft.enable = "1"): on real graphics cards the whole model was
      // as fast or faster with the convolution, even where the spectrogram step alone was faster with the FFT.
      let enabled = false; try { enabled = localStorage.getItem("nattraek.fft.enable") === "1"; } catch { /* worker: no localStorage */ }
      if (!enabled && !this.forceVerify) return false;
      if (!(be === "webgpu" ? registerFftKernels(tf) : be === "webgl")) return false;
      const fft = be === "webgpu" ? realStft : realStftGeneric;
      const pickKey = `nattraek.fft.${be}.${this.frameLength}.${this.frameStep}.${this.nBins}`;
      try {
        const L = this.frameLength + this.frameStep * 12, x = tf.randomNormal([2, L]);
        const conv = (inp) => tf.conv1d(inp.expandDims(-1), this.kernel, this.frameStep, "valid");
        const a = conv(x), b = fft(tf, x, this.frameLength, this.frameStep, this.binLo, this.nBins);
        const [da, db] = await Promise.all([a.data(), b.data()]);
        let err = 0, ref = 0;
        for (let i = 0; i < da.length; i++) { err = Math.max(err, Math.abs(da[i] - db[i])); ref = Math.max(ref, Math.abs(da[i])); }
        a.dispose(); b.dispose();
        let ok = ref > 0 && err / ref < 1e-3;
        this.fftOk = ok;                                      // correct (may still be slower, then not used)
        if (ok) {
          const cached = localStorage.getItem(pickKey);
          if (cached !== null) ok = cached === "1";
          else {                                              // time both once, on a batch like the real one
            const y = tf.randomNormal([4, 144000]);
            const t = async (f) => { const t0 = performance.now(); const r = f(); await r.data(); r.dispose(); return performance.now() - t0; };
            const tc = await t(() => conv(y)); const tf2 = await t(() => fft(tf, y, this.frameLength, this.frameStep, this.binLo, this.nBins));
            const tc2 = await t(() => conv(y)); const tf3 = await t(() => fft(tf, y, this.frameLength, this.frameStep, this.binLo, this.nBins));
            y.dispose();
            ok = Math.min(tf2, tf3) < Math.min(tc, tc2) * 0.9;
            try { localStorage.setItem(pickKey, ok ? "1" : "0"); } catch { /* ignore */ }
          }
        }
        x.dispose();
        this.useFft = ok;
      } catch { this.useFft = false; }
      return this.useFft;
    }

    static get className() { return "MelSpecLayerSimple"; }

    getConfig() {
      return Object.assign(super.getConfig(), {
        sampleRate: this.sampleRate, specShape: this.specShape, frameStep: this.frameStep,
        frameLength: this.frameLength, fmin: this.fmin, fmax: this.fmax, melFilterbank: this.mels,
      });
    }
  }
  tf.serialization.registerClass(MelSpecLayerSimple);
}
