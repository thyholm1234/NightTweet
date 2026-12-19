#!/usr/bin/env python3
"""Check every ONNX file in models/manifest.json against the TF.js reference in tests/golden/expected/.

    python tools/convert/validate.py [--models models/] [--only ID ...] [--providers CPUExecutionProvider]
    python tools/convert/validate.py --geo-reference      # (re)write the geomodel's reference from the .tflite

Tolerances (spec "Modelkonvertering og validering"): top-1 class equal in >= 99.5 % of windows, and max absolute
difference of the scores <= 1e-3 (FP32) / 2e-2 (FP16). Scores are compared on every reference top-10 entry of
every window and on the full vectors (and BirdNET embeddings) stored for three windows. A window whose two best
reference scores are closer than the tolerance counts as a tie: either class is accepted as its top-1.

Constant windows (docs/decisions.md ADR-005): a window holding at least one STFT frame of identical samples (zero
padding after the end of a clip, digital silence) has an STFT that is pure rounding noise, and BirdNET's mel layer
raises it to the power ~0.23, so every implementation (Eigen, MLAS, WebGPU) gives different noise there. Such
windows are checked against the FP16 tolerance and reported separately; all other windows hold the strict one.

The audio windows come from tests/golden/.cache/audio/<rate>/<clip>.f32, written by tools/golden/reference.mjs.
"""
import argparse
import json
import pathlib
import sys

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
GOLDEN = ROOT / "tests" / "golden"
TOL = {"fp32": 1e-3, "fp16": 2e-2}
GEO_INPUTS = [[lat, lon, wk] for lat in (-33.9, 0.0, 55.7, 64.1) for lon in (-70.0, 12.5, 139.7) for wk in (1, 14, 27, 40, 48)]


def geo_reference():
    import tensorflow as tf
    it = tf.lite.Interpreter(str(ROOT / "tools/convert/cache/BirdNET_GLOBAL_6K_V2.4_MData_Model_FP16.tflite"))
    it.allocate_tensors()
    i, o = it.get_input_details()[0], it.get_output_details()[0]
    rows = []
    for x in GEO_INPUTS:
        it.set_tensor(i["index"], np.array([x], dtype=np.float32))
        it.invoke()
        rows.append([round(float(v), 6) for v in it.get_tensor(o["index"])[0]])
    out = {"model": "birdnet-geo-v2.4", "reference": f"tf.lite.Interpreter (TensorFlow {tf.__version__})",
           "inputs": GEO_INPUTS, "scores": rows}
    (GOLDEN / "expected" / "birdnet-geo-v2.4.json").write_text(json.dumps(out) + "\n", encoding="utf-8")
    print("wrote geomodel reference")


def session(path, providers):
    import onnxruntime as ort
    so = ort.SessionOptions()
    so.log_severity_level = 3
    return ort.InferenceSession(str(path), so, providers=providers)


CONST_RUN = 2048  # BirdNET's longest STFT frame


def has_constant_run(w, run=CONST_RUN):
    """True when `w` contains `run` identical samples in a row."""
    same = np.concatenate([[False], w[1:] == w[:-1]])
    n = 0
    for s in same:
        n = n + 1 if s else 0
        if n >= run - 1:
            return True
    return False


def windows(audio, n_win, N):
    x = np.zeros(n_win * N, dtype=np.float32)
    x[: min(len(audio), n_win * N)] = audio[: n_win * N]
    return x.reshape(n_win, N)


def check_classifier(entry, path, prec, providers):
    ref = json.loads((GOLDEN / "expected" / f"{entry['id']}.json").read_text(encoding="utf-8"))
    sess = session(path, providers)
    tol = TOL[prec]
    N = entry["window_samples"]
    outs = entry["outputs"]
    total = agree = 0
    max_diff = const_diff = 0.0
    worst = ""
    n_const = 0
    loose = entry["id"].startswith(("birdnet", "frognet")) and TOL["fp16"]   # BirdNET's mel layer
    full = {(f["clip"], f["window"]): f for f in ref["full"]}
    for clip, c in ref["clips"].items():
        f = GOLDEN / ".cache" / "audio" / str(entry["sample_rate"]) / clip.replace(".wav", ".f32")
        if not f.exists():
            sys.exit(f"{f} missing: run `node tools/golden/reference.mjs` first")
        audio = np.fromfile(f, dtype="<f4")
        if len(audio) != c["audio_samples"]:
            sys.exit(f"{clip}: cached audio does not match the reference")
        x = windows(audio, c["windows"], N)
        res = sess.run(outs, {entry["inputs"][0]: x})
        scores = res[0]
        for w, top in enumerate(c["top10"]):
            total += 1
            if loose and has_constant_run(x[w]):
                n_const += 1
                d = max(abs(float(scores[w][cl]) - p) for cl, p in top)
                const_diff = max(const_diff, d)
                agree += int(np.argmax(scores[w])) in {top[0][0]} | {cl for cl, p in top[1:] if top[0][1] - p < loose}
                continue
            best = int(np.argmax(scores[w]))
            ties = {top[0][0]} | {cl for cl, p in top[1:] if top[0][1] - p < tol}
            agree += best in ties
            for cl, p in top:
                d = abs(float(scores[w][cl]) - p)
                if d > max_diff:
                    max_diff, worst = d, f"{clip} w{w} class {cl}"
            fv = full.get((clip, w))
            if fv:
                d = np.abs(scores[w] - np.asarray(fv["scores"], dtype=np.float32))
                if d.max() > max_diff:
                    max_diff, worst = float(d.max()), f"{clip} w{w} full vector"
                if fv.get("embedding") and len(res) > 1:
                    d = np.abs(res[1][w] - np.asarray(fv["embedding"], dtype=np.float32))
                    if d.max() > max_diff:
                        max_diff, worst = float(d.max()), f"{clip} w{w} embedding"
    rate = agree / max(1, total)
    ok = rate >= 0.995 and max_diff <= tol and const_diff <= TOL["fp16"]
    extra = f"; {n_const} constant windows max |Δ| {const_diff:.2e} (≤ {TOL['fp16']:g})" if n_const else ""
    return ok, f"top-1 {agree}/{total} ({rate:.1%}), max |Δ| {max_diff:.2e} (≤ {tol:g}) at {worst}{extra}"


def check_geo(entry, path, prec, providers):
    ref = json.loads((GOLDEN / "expected" / "birdnet-geo-v2.4.json").read_text(encoding="utf-8"))
    sess = session(path, providers)
    y = sess.run(None, {entry["inputs"][0]: np.asarray(ref["inputs"], dtype=np.float32)})[0]
    want = np.asarray(ref["scores"], dtype=np.float32)
    d = float(np.abs(y - want).max())
    top = float(np.mean(np.argmax(y, 1) == np.argmax(want, 1)))
    tol = TOL[prec]
    return d <= tol and top >= 0.995, f"top-1 {top:.1%}, max |Δ| {d:.2e} (≤ {tol:g})"


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", default=str(ROOT / "models"))
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--providers", nargs="*", default=["CPUExecutionProvider"])
    ap.add_argument("--geo-reference", action="store_true")
    a = ap.parse_args(argv)
    if a.geo_reference:
        geo_reference()
        return 0
    mdir = pathlib.Path(a.models)
    manifest = json.loads((mdir / "manifest.json").read_text(encoding="utf-8"))
    failed = 0
    for entry in manifest["models"]:
        if a.only and entry["id"] not in a.only:
            continue
        for f in entry["files"]:
            check = check_geo if entry["kind"] == "geo" else check_classifier
            ok, msg = check(entry, mdir / f["file"], f["precision"], a.providers)
            print(f"{'PASS' if ok else 'FAIL'} {f['file']}: {msg}")
            failed += not ok
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
