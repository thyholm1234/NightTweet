#!/usr/bin/env python3
"""Build the updater manifests (latest-<variant>.json) from the files a release build produced.

    python3 tools/release/make_latest.py --version 2.0.0 --notes "..." --repo OWNER/REPO --tag v2.0.0 \
        --variant standard=artifacts/standard --variant nvidia=artifacts/nvidia --out out/

Every variant directory holds the installers and their `.sig` files (tauri build with createUpdaterArtifacts).
Tauri's updater reads {"version","notes","pub_date","platforms":{"<os>-<arch>":{"signature","url"}}}; each
variant is its own channel (its own file), so a "nvidia" install is only offered "nvidia" builds.
"""
import argparse
import datetime
import json
import pathlib
import sys

# installer file -> updater platform key. The updater installs the NSIS exe on Windows, the AppImage on Linux
# (the .deb/.rpm have no in-place update) and the .app tarball on macOS.
PICK = [
    ("windows-x86_64", ".exe"),
    ("linux-x86_64", ".AppImage"),
    ("darwin-aarch64", ".app.tar.gz"),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--notes", default="")
    ap.add_argument("--repo", required=True)
    ap.add_argument("--tag", required=True)
    ap.add_argument("--variant", action="append", required=True, help="name=directory")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    for spec in a.variant:
        name, _, d = spec.partition("=")
        files = [f for f in pathlib.Path(d).rglob("*") if f.is_file()]
        platforms = {}
        for key, suffix in PICK:
            for f in files:
                sig = f.with_name(f.name + ".sig")
                if f.name.endswith(suffix) and sig.exists():
                    platforms[key] = {
                        "signature": sig.read_text(encoding="utf-8").strip(),
                        "url": f"https://github.com/{a.repo}/releases/download/{a.tag}/{f.name}",
                    }
                    break
        if not platforms:
            sys.exit(f"no signed installers found for variant {name} in {d}")
        manifest = {
            "version": a.version,
            "notes": a.notes,
            "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "platforms": platforms,
        }
        (out / f"latest-{name}.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
        print(f"latest-{name}.json: {', '.join(sorted(platforms))}")


if __name__ == "__main__":
    main()
