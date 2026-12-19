#!/usr/bin/env python3
"""Fetch and build the 20 golden-test clips in tests/golden/clips/.

* 10 night flight calls from xeno-canto (licences that allow adaptation: CC0, BY, BY-SA, BY-NC, BY-NC-SA).
  The first run picks one short recording per species and pins the choice in tests/golden/clips.json;
  later runs download exactly those recordings again.
* 5 noise clips: a bird clip mixed with deterministic synthetic noise (wind, rain, traffic, hiss, hum).
* 5 silence/clipping clips: digital silence, very quiet noise, DC offset, a hard-clipped bird clip,
  a clip shorter than one model window.

Every clip is written as 16-bit PCM WAV at the recording's own sample rate, trimmed to at most 12 s.
Needs ffmpeg (decoding) and numpy. SOURCES.md is rewritten with recordist, licence and link per clip.

    python tools/convert/fetch_clips.py [--reselect]
"""
import argparse
import html
import json
import pathlib
import re
import subprocess
import sys
import urllib.parse
import urllib.request
import wave

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
GOLDEN = ROOT / "tests" / "golden"
CLIPS = GOLDEN / "clips"
PINS = GOLDEN / "clips.json"
CACHE = ROOT / "tools" / "convert" / "cache" / "xc"
MAX_SECONDS = 12.0
UA = {"User-Agent": "nattraek-golden-fetch/1.0"}

SPECIES = [
    "Turdus iliacus", "Turdus philomelos", "Turdus merula", "Erithacus rubecula", "Melanitta nigra",
    "Actitis hypoleucos", "Pluvialis apricaria", "Anthus trivialis", "Ardea cinerea", "Numenius arquata",
]
OK_LICENCES = re.compile(r"creativecommons\.org/(publicdomain/zero|licenses/by(-sa|-nc|-nc-sa)?)/[0-9.]+/?$")


def get(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


QUERIES = ['type:"nocturnal flight call" q:A', 'type:"nocturnal flight call"', 'type:"flight call" q:A', 'type:"flight call"']


def search(species, extra):
    q = f"{species} {extra} len:4-40"
    page = get("https://xeno-canto.org/explore?" + urllib.parse.urlencode({"query": q})).decode("utf-8", "replace")
    rows = []
    for tr in re.findall(r"<tr\s*>(.*?)</tr>", page, flags=re.S):
        m_id = re.search(r"href=['\"]https://xeno-canto.org/(\d+)/download", tr)
        m_lic = re.search(r'href="(https://creativecommons\.org/[^"]+)"', tr)
        m_rec = re.search(r"/contributor/[A-Z]+'>([^<]+)</a>", tr)
        m_len = re.search(r"<td>\s*(\d+):(\d\d)</td>", tr)
        m_sci = re.search(r"<span class='sci-name'>([^<]+)</span>", tr)
        m_cc = re.search(r"<td>([A-Z][A-Za-z .'-]+)</td>\s*<td><a href=\"https://xeno-canto.org/location", tr)
        if not (m_id and m_lic and m_rec and m_len and m_sci):
            continue
        lic = m_lic.group(1).rstrip("/") + "/"
        if not OK_LICENCES.search(lic.rstrip("/")) or m_sci.group(1).strip() != species:
            continue
        rows.append({
            "xc": int(m_id.group(1)),
            "species": species,
            "recordist": html.unescape(m_rec.group(1).strip()),
            "licence": lic,
            "seconds": int(m_len.group(1)) * 60 + int(m_len.group(2)),
            "country": html.unescape(m_cc.group(1)) if m_cc else "",
        })
    return rows


def select():
    chosen = []
    for sp in SPECIES:
        rows = []
        for extra in QUERIES:
            rows = search(sp, extra)
            if rows:
                break
        if not rows:
            sys.exit(f"no usable xeno-canto recording for {sp}")
        # about 10 s: several windows per clip, little to trim
        rows.sort(key=lambda r: (abs(r["seconds"] - 10), -r["xc"]))
        chosen.append(rows[0])
        print(f"{sp}: XC{rows[0]['xc']} ({rows[0]['seconds']} s, {rows[0]['recordist']})")
    GOLDEN.mkdir(parents=True, exist_ok=True)
    PINS.write_text(json.dumps({"xeno_canto": chosen}, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return chosen


def decode(xc):
    """Original upload → int16 array [frames, channels] and its sample rate (via ffmpeg)."""
    CACHE.mkdir(parents=True, exist_ok=True)
    raw = CACHE / f"XC{xc}"
    if not raw.exists():
        raw.write_bytes(get(f"https://xeno-canto.org/{xc}/download"))
    probe = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels",
         "-of", "json", str(raw)], capture_output=True, check=True).stdout)
    st = probe["streams"][0]
    sr, ch = int(st["sample_rate"]), min(2, int(st["channels"]))
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(raw), "-t", str(MAX_SECONDS), "-ac", str(ch),
                          "-f", "s16le", "-acodec", "pcm_s16le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(pcm, dtype="<i2").reshape(-1, ch), sr


def write_wav(path, data, sr):
    data = np.asarray(data)
    if data.ndim == 1:
        data = data[:, None]
    with wave.open(str(path), "wb") as w:
        w.setnchannels(data.shape[1])
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(data.astype("<i2").tobytes())


def to_i16(x):
    return np.clip(np.round(x * 32767.0), -32768, 32767).astype(np.int16)


def mono(data):
    return data.astype(np.float64).mean(axis=1) / 32768.0


def noise(kind, n, sr, rng):
    t = np.arange(n) / sr
    white = rng.standard_normal(n)
    if kind == "wind":       # low-frequency rumble with slow gusts
        b = np.cumsum(white)
        b -= np.convolve(b, np.ones(2048) / 2048, mode="same")
        return 0.15 * b / (np.abs(b).max() + 1e-9) * (0.6 + 0.4 * np.sin(2 * np.pi * 0.3 * t))
    if kind == "rain":       # dense random clicks over light hiss
        clicks = (rng.random(n) < 400 / sr) * rng.standard_normal(n) * 0.5
        return np.convolve(clicks, np.exp(-np.arange(64) / 8), mode="same") + 0.01 * white
    if kind == "traffic":    # engine hum and its harmonics, rising and falling
        f = 60 + 20 * np.sin(2 * np.pi * 0.1 * t)
        ph = 2 * np.pi * np.cumsum(f) / sr
        return 0.08 * (np.sin(ph) + 0.5 * np.sin(2 * ph) + 0.25 * np.sin(3 * ph)) + 0.02 * np.cumsum(white) / np.sqrt(sr)
    if kind == "hiss":       # strong broadband noise
        return 0.05 * white
    if kind == "hum":        # mains hum with harmonics
        return 0.05 * sum(np.sin(2 * np.pi * 50 * k * t) / k for k in range(1, 6))
    raise ValueError(kind)


def build(pins):
    CLIPS.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(20261216)
    sources = []
    birds = []
    for i, p in enumerate(pins, 1):
        data, sr = decode(p["xc"])
        name = f"bird{i:02d}_{p['species'].split()[1]}.wav"
        write_wav(CLIPS / name, data, sr)
        birds.append((name, data, sr, p))
        sources.append((name, f"[XC{p['xc']}](https://xeno-canto.org/{p['xc']}), *{p['species']}*, {p['recordist']}"
                        f"{', ' + p['country'] if p['country'] else ''}", p["licence"],
                        f"first {MAX_SECONDS:g} s, 16-bit PCM"))
    for j, kind in enumerate(["wind", "rain", "traffic", "hiss", "hum"]):
        name0, data, sr, p = birds[j]
        x = mono(data)
        y = x + noise(kind, len(x), sr, rng)
        name = f"noise{j + 1:02d}_{kind}.wav"
        write_wav(CLIPS / name, to_i16(np.clip(y, -1, 1)), sr)
        sources.append((name, f"{name0} mixed with synthetic {kind} noise", p["licence"], "derived (adapted) work"))
    sr = 48000
    write_wav(CLIPS / "edge01_silence.wav", np.zeros(sr * 6, dtype=np.int16), sr)
    sources.append(("edge01_silence.wav", "digital silence (generated)", "CC0", "6 s"))
    write_wav(CLIPS / "edge02_quiet.wav", to_i16(rng.standard_normal(sr * 6) * 1e-4), 44100)
    sources.append(("edge02_quiet.wav", "very quiet white noise (generated)", "CC0", "≈ −80 dBFS"))
    write_wav(CLIPS / "edge03_dc.wav", to_i16(np.full(24000 * 5, 0.3) + rng.standard_normal(24000 * 5) * 0.001), 24000)
    sources.append(("edge03_dc.wav", "DC offset with faint noise (generated)", "CC0", "24 kHz"))
    name0, data, sr0, p = birds[5]
    write_wav(CLIPS / "edge04_clipped.wav", to_i16(np.clip(mono(data) * 30, -1, 1)), sr0)
    sources.append(("edge04_clipped.wav", f"{name0} amplified ×30 and hard-clipped", p["licence"], "derived (adapted) work"))
    name0, data, sr0, p = birds[6]
    short = data[: int(sr0 * 1.7)]
    write_wav(CLIPS / "edge05_short.wav", short, sr0)
    sources.append(("edge05_short.wav", f"first 1.7 s of {name0} (shorter than one window)", p["licence"], "derived (adapted) work"))
    return sources


def write_sources(sources):
    lines = [
        "# Golden-test clips: sources and licences",
        "",
        "Made by `tools/convert/fetch_clips.py` (pinned choice in `clips.json`). Bird recordings come from",
        "[xeno-canto](https://xeno-canto.org); each recordist keeps the copyright and the clip is used under the licence",
        "shown. Trimmed or mixed clips are adaptations; they are shared under the same licence (ShareAlike) and only",
        "for non-commercial testing of this project. Generated clips are CC0.",
        "",
        "| File | Source | Licence | Notes |",
        "| --- | --- | --- | --- |",
    ]
    for name, src, lic, note in sources:
        lic_txt = lic if lic == "CC0" else f"[{lic.split('creativecommons.org/')[1].rstrip('/')}]({lic})"
        lines.append(f"| `{name}` | {src} | {lic_txt} | {note} |")
    (GOLDEN / "SOURCES.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reselect", action="store_true", help="search xeno-canto again instead of using clips.json")
    a = ap.parse_args()
    pins = select() if a.reselect or not PINS.exists() else json.loads(PINS.read_text(encoding="utf-8"))["xeno_canto"]
    write_sources(build(pins))
    print(f"wrote {len(list(CLIPS.glob('*.wav')))} clips to {CLIPS.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
