#!/usr/bin/env python3
"""Download the ONNX Runtime build that matches the pinned `ort` crate into .ort/<variant>/ (checksum-verified).

    python3 tools/fetch_ort.py [cpu|cpu-arm64|cuda12|cuda13|win-cpu|win-cuda12|osx-arm64] [--print-path]

The `ort` crate is used with `load-dynamic`, so the library is a separate file: the app finds it via
NATTRAEK_ORT_DYLIB, its resource folder, next to the binary or the system library path (see crates/core).
"""
import hashlib
import pathlib
import platform
import shutil
import sys
import tarfile
import urllib.request
import zipfile

VERSION = "1.31.1"   # must match ort = "=2.0.0-rc.15" (ONNX Runtime 1.31 API)
BASE = f"https://github.com/microsoft/onnxruntime/releases/download/v{VERSION}/"
# variant -> (archive, sha256, glob of the main library inside lib/). Digests are the ones GitHub shows for the release.
ASSETS = {
    "cpu": ("onnxruntime-linux-x64-1.31.1.tgz", "c849e36a1ef3e22d4ff217b9d1ce4a3cf5b9467b975610913ae959ad5b16bdc9", "libonnxruntime.so.*"),
    "cpu-arm64": ("onnxruntime-linux-aarch64-1.31.1.tgz", "5317505e2da99be65f8e2775ba3c2afd6d2961fd78aba1bd8f56159f48820c78", "libonnxruntime.so.*"),
    "cuda12": ("onnxruntime-linux-x64-gpu_cuda12-1.31.1.tgz", "57cd51f677eca19a269cdba31b0c16c15d73a8feea41f170aa8b750447ab1f70", "libonnxruntime.so.*"),
    "cuda13": ("onnxruntime-linux-x64-gpu_cuda13-1.31.1.tgz", "b2146862e691f7e338f5aff9c7a9a5567c2ca57cf01442a1adb3a13bf62d9095", "libonnxruntime.so.*"),
    "win-cpu": ("onnxruntime-win-x64-1.31.1.zip", "5869e26bb25314375f2d5ef1877e3ea06b1543d6c710e6e4a1ec2f7177ab4b2c", "onnxruntime.dll"),
    "win-cuda12": ("onnxruntime-win-x64-gpu_cuda12-1.31.1.zip", "5cbf65edc93dc7bb3296249b1b6e1b2228e575902af64d6163d0da2103cef9d5", "onnxruntime.dll"),
    "osx-arm64": ("onnxruntime-osx-arm64-1.31.1.tgz", "2e1344a1926ee50eb25b38153cb6992c3567515aef0e677a1a520a1798896d6f", "libonnxruntime.*.dylib"),
}
ROOT = pathlib.Path(__file__).resolve().parents[1]


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    variant = args[0] if args else "cpu"
    if variant not in ASSETS:
        sys.exit(f"no pinned download for '{variant}' on {platform.system()} yet; set NATTRAEK_ORT_DYLIB instead")
    name, sha, libglob = ASSETS[variant]
    dest = ROOT / ".ort" / variant
    lib = next(dest.glob("lib/" + libglob), None) if dest.exists() else None
    if lib is None:
        cache = ROOT / ".ort" / "downloads" / name
        cache.parent.mkdir(parents=True, exist_ok=True)
        if not cache.exists():
            print("download", BASE + name, file=sys.stderr)
            urllib.request.urlretrieve(BASE + name, cache)
        h = hashlib.sha256(cache.read_bytes()).hexdigest()
        if h != sha:
            cache.unlink()
            sys.exit(f"checksum mismatch for {name}: {h}")
        tmp = dest.with_suffix(".tmp")
        shutil.rmtree(tmp, ignore_errors=True)
        with (tarfile.open(cache) if name.endswith(".tgz") else zipfile.ZipFile(cache)) as t:
            t.extractall(tmp, filter="data") if isinstance(t, tarfile.TarFile) else t.extractall(tmp)
        inner = next(tmp.iterdir())
        shutil.rmtree(dest, ignore_errors=True)
        inner.rename(dest)
        shutil.rmtree(tmp, ignore_errors=True)
        lib = next(dest.glob("lib/" + libglob))
    if "--print-path" in sys.argv:
        print(lib)
    else:
        print(f"ONNX Runtime {VERSION} ({variant}): {lib}\nexport NATTRAEK_ORT_DYLIB={lib}")


if __name__ == "__main__":
    main()
