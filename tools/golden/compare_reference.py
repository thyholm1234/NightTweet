"""Compare a freshly made TF.js reference with the committed one, within a tolerance.

The reference is rounded to 6 decimals, but TensorFlow's CPU kernels differ by a few ulps between machines, so an
exact `git diff` fails on CI runners. This checks what the golden test relies on: same audio, same windows, the same
top-1 class (unless the two best scores are within the tolerance) and every stored score within --tol.

Windows with a run of 2048 identical samples (zero padding after a clip, digital silence) are rounding noise raised
to the power of the mel layer, so they get --const-tol (default 2e-2), as in the golden test (ADR-005). The window
audio comes from tests/golden/.cache/audio/<rate>/, written by tools/golden/reference.mjs.

    python3 tools/golden/compare_reference.py tests/golden/expected [--tol 3e-4] [--const-tol 2e-2]
"""
import array
import json
import pathlib
import subprocess
import sys

CONST_RUN = 2048


def window_audio(folder, sr, clip, w, n):
    """Samples of window `w` (last one zero-padded), or None when the cached audio is missing."""
    f = folder.parent / ".cache" / "audio" / str(sr) / clip.replace(".wav", ".f32")
    if not f.exists():
        return None
    a = array.array("f")
    a.frombytes(f.read_bytes())
    x = a[w * n:(w + 1) * n].tolist()
    return x + [0.0] * (n - len(x))


def has_constant_run(x):
    run = 0
    for i in range(1, len(x)):
        run = run + 1 if x[i] == x[i - 1] else 0
        if run >= CONST_RUN - 1:
            return True
    return False


def committed(path):
    return json.loads(subprocess.run(["git", "show", f"HEAD:{path.as_posix()}"], check=True, capture_output=True).stdout)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    tol = float(sys.argv[sys.argv.index("--tol") + 1]) if "--tol" in sys.argv else 1e-4
    ctol = float(sys.argv[sys.argv.index("--const-tol") + 1]) if "--const-tol" in sys.argv else 2e-2
    folder = pathlib.Path(args[0] if args else "tests/golden/expected")
    bad, worst, cworst, nconst = [], 0.0, 0.0, 0
    for f in sorted(folder.glob("*.json")):
        new, old = json.loads(f.read_text()), committed(f)
        if "scores" in old:  # geo model: a fixed input table and one score vector per input
            if new.get("inputs") != old["inputs"] or len(new["scores"]) != len(old["scores"]):
                bad.append(f"{f.name}: inputs changed")
                continue
            for i, (a, b) in enumerate(zip(new["scores"], old["scores"])):
                d = max(abs(x - y) for x, y in zip(a, b))
                worst = max(worst, d)
                if d > tol:
                    bad.append(f"{f.name} input {i}: max difference {d:g}")
            continue
        for key in ("model", "sample_rate", "window_samples", "output"):
            if new.get(key) != old.get(key):
                bad.append(f"{f.name}: {key} changed")
        sr, n_win = old["sample_rate"], old["window_samples"]
        const = {}

        def tol_for(clip, w):
            if (clip, w) not in const:
                x = window_audio(folder, sr, clip, w, n_win)
                const[(clip, w)] = x is not None and has_constant_run(x)
            return ctol if const[(clip, w)] else tol

        if set(new["clips"]) != set(old["clips"]):
            bad.append(f"{f.name}: clip list changed")
            continue
        for clip, o in old["clips"].items():
            n = new["clips"][clip]
            if n["audio_sha256"] != o["audio_sha256"] or n["windows"] != o["windows"]:
                bad.append(f"{f.name} {clip}: audio or window count changed")
                continue
            for w, (nt, ot) in enumerate(zip(n["top10"], o["top10"])):
                nd, od = dict(map(tuple, nt)), dict(map(tuple, ot))
                t = tol_for(clip, w)
                nconst += t != tol
                if nt[0][0] != ot[0][0] and abs(ot[0][1] - od.get(nt[0][0], ot[-1][1])) > t:
                    bad.append(f"{f.name} {clip} window {w}: top-1 {ot[0][0]} -> {nt[0][0]}")
                for c in nd.keys() & od.keys():
                    d = abs(nd[c] - od[c])
                    if t == tol:
                        worst = max(worst, d)
                    else:
                        cworst = max(cworst, d)
                    if d > t:
                        bad.append(f"{f.name} {clip} window {w} class {c}: {od[c]} -> {nd[c]}")
        for nf, of in zip(new["full"], old["full"]):
            d = max(abs(a - b) for a, b in zip(nf["scores"], of["scores"]))
            t = tol_for(nf["clip"], nf["window"])
            if t == tol:
                worst = max(worst, d)
            else:
                cworst = max(cworst, d)
            if d > t:
                bad.append(f"{f.name} full {nf['clip']} window {nf['window']}: max difference {d:g}")
    print(f"largest difference {worst:g} (tolerance {tol:g}); {nconst} constant windows, largest {cworst:g} (tolerance {ctol:g})")
    if bad:
        print("\n".join(bad[:50]))
        sys.exit(1)


if __name__ == "__main__":
    main()
