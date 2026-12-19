#!/usr/bin/env python3
"""Fetch onnxruntime-web (MIT) into src/assets/vendor/ort/ for the browser path of BirdNET+ V3.0, Perch v2 and the
Geomodel V4.1 (ADR-024). The npm tarball is checked against its pinned SHA-512 before anything is unpacked.

    python3 tools/fetch_ort_web.py

build.py calls this when the files are missing. Only the WebGPU build and its WebAssembly (asyncify, which the
WebGPU build loads for both the WebGPU and the CPU execution provider) are kept, plus the licence.
"""
import base64
import hashlib
import io
import pathlib
import sys
import tarfile
import urllib.request

VERSION = "1.31.1"   # the same ONNX Runtime as the native engine (tools/fetch_ort.py)
URL = f"https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-{VERSION}.tgz"
# dist.integrity of the npm registry for this version
SHA512 = "5GeH+bWQ+HxM10z7erGlsWqryrwMbSvm/1tkIsKTT48g0fI19VXVVC435t4t7VsPdSQeS7NmuZPXrQ73k82URw=="
KEEP = {
    "package/dist/ort.webgpu.min.mjs": "ort.webgpu.min.mjs",
    "package/dist/ort-wasm-simd-threaded.asyncify.mjs": "ort-wasm-simd-threaded.asyncify.mjs",
    "package/dist/ort-wasm-simd-threaded.asyncify.wasm": "ort-wasm-simd-threaded.asyncify.wasm",
}
# the npm package has no licence file; this is ONNX Runtime's (github.com/microsoft/onnxruntime/blob/main/LICENSE)
LICENSE = """MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""
ROOT = pathlib.Path(__file__).resolve().parents[1]
DEST = ROOT / "src" / "assets" / "vendor" / "ort"


def present():
    return all((DEST / n).exists() for n in [*KEEP.values(), "LICENSE.txt"]) and (DEST / "VERSION").read_text().strip() == VERSION \
        if (DEST / "VERSION").exists() else False


def ensure(quiet=False):
    """Fetch and unpack unless the pinned version is already there. Returns the folder."""
    if present():
        return DEST
    if not quiet:
        print("download", URL, file=sys.stderr)
    with urllib.request.urlopen(URL, timeout=120) as r:
        data = r.read()
    got = base64.b64encode(hashlib.sha512(data).digest()).decode()
    if got != SHA512:
        sys.exit(f"onnxruntime-web {VERSION}: checksum mismatch (got sha512-{got})")
    DEST.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for m in tar.getmembers():
            out = KEEP.get(m.name)
            if out and m.isfile():
                (DEST / out).write_bytes(tar.extractfile(m).read())
    (DEST / "LICENSE.txt").write_text(LICENSE)
    missing = [n for n in KEEP.values() if not (DEST / n).exists()]
    if missing:
        sys.exit(f"onnxruntime-web {VERSION}: missing in the package: {missing}")
    (DEST / "VERSION").write_text(VERSION + "\n")
    return DEST


if __name__ == "__main__":
    print(ensure())
