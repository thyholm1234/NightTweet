#!/usr/bin/env python3
"""Build the Nattræk web app into dist/.

1. If Rust (cargo) is installed, compile the audio engine (crates/dsp) to WebAssembly and
   copy it to src/assets/wasm/dsp.wasm. Otherwise the already compiled file is used.
2. Each page in src/pages/<name>.html becomes dist/<route>/index.html; pages include
   shared pieces with {{name}} (src/partials/<name>.html).
3. src/assets is copied to dist/assets.

    python3 build.py             the web edition (Docker, static hosting): everything, pre-compressed
    python3 build.py --desktop   the desktop app's web view (ADR-025): no TF.js models and no onnxruntime-web (the
                                 native engine analyses and fetches its models itself), no .gz/.br copies (Tauri
                                 compresses what it embeds), so the installer stays small
"""
import os
import pathlib
import re
import shutil
import sys
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent
SRC = ROOT / "src"
DIST = ROOT / "dist"
WASM_OUT = SRC / "assets" / "wasm" / "dsp.wasm"

# page file in src/pages  →  address on the site
ROUTES = {
    "landing": "",                  # sign-in landing page
    "signin": "login",              # stand-alone sign-in
    "app": "app",                   # the analyser
    "system": "platform",           # hardware, engine self-test and benchmark
    "models": "features/copilot",   # load / manage alternative models
    "count": "features/actions",    # night totals and Trektellen hours across recordings
    "about": "om",                  # credits, licences, keyboard help
}

SKIP_ASSETS = {"main.js", "style-v1.css.bak"}  # left over from the first version, not used


def find_cargo():
    found = shutil.which("cargo")
    if found:
        return found
    home = pathlib.Path(os.environ.get("CARGO_HOME", pathlib.Path.home() / ".cargo")) / "bin" / "cargo"
    return str(home) if home.exists() else None


def build_wasm():
    cargo = find_cargo()
    if not cargo:
        print("cargo not found – using the compiled engine in", WASM_OUT.relative_to(ROOT))
        return
    cmd = [cargo, "build", "-p", "nattraek-dsp", "--target", "wasm32-unknown-unknown",
           "--features", "wasm-abi", "--release"]
    res = subprocess.run(cmd, cwd=ROOT)
    if res.returncode != 0:
        if WASM_OUT.exists():
            print("Rust build failed – keeping the previously compiled engine")
            return
        raise SystemExit("Rust build failed and no compiled engine exists")
    built = ROOT / "target" / "wasm32-unknown-unknown" / "release" / "nattraek_dsp.wasm"
    WASM_OUT.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(built, WASM_OUT)
    print("compiled engine ->", WASM_OUT.relative_to(ROOT), f"({built.stat().st_size} bytes)")


def load_partials():
    return {p.stem: p.read_text(encoding="utf-8") for p in sorted((SRC / "partials").glob("*.html"))}


def render(text, parts, depth=0):
    if depth > 5:
        return text

    def sub(m):
        name = m.group(1)
        if name not in parts:
            raise SystemExit(f"Unknown partial: {name}")
        return render(parts[name], parts, depth + 1)

    return re.sub(r"\{\{\s*([a-z0-9_-]+)\s*\}\}", sub, text)


def unique_logo_ids(html):
    counter = {"id": 0, "url": 0}

    def uid(kind, fmt):
        def f(_m):
            counter[kind] += 1
            return fmt.format(counter[kind])
        return f

    html = re.sub(r'id="lm-cut"', uid("id", 'id="lm-cut-{}"'), html)
    return re.sub(r"url\(#lm-cut\)", uid("url", "url(#lm-cut-{})"), html)


def write_model_catalogue(empty=False):
    """Every folder in assets/models with a model.meta.json becomes an entry in assets/models/index.json –
    the catalogue the app reads to offer (and automatically fetch) models from this server. The desktop build gets an
    empty catalogue: its engine lists and fetches the models."""
    import json
    if empty:
        out = DIST / "assets" / "models" / "index.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text('{"models": []}', encoding="utf-8")
        print("model catalogue -> empty (desktop: the engine fetches the models)")
        return
    root = SRC / "assets" / "models"
    entries = []
    for meta in sorted(root.glob("*/model.meta.json")):
        info = json.loads(meta.read_text(encoding="utf-8"))
        folder = meta.parent
        files = [f for f in sorted(folder.iterdir()) if f.is_file() and f.name != "model.meta.json"]
        info["dir"] = f"/assets/models/{folder.name}/"
        info["files"] = [{"name": f.name, "size": f.stat().st_size} for f in files]
        info["bytes"] = sum(f["size"] for f in info["files"])
        entries.append(info)
    out = DIST / "assets" / "models" / "index.json"
    out.write_text(json.dumps({"models": entries}, ensure_ascii=False, indent=1), encoding="utf-8")
    print("model catalogue ->", out.relative_to(ROOT), f"({len(entries)} models)")


# The TFLite runtime (Emscripten/embind) generates four helpers as source code and compiles them with new Function(),
# which the desktop app's and the server's CSP forbid (script-src without 'unsafe-eval'; docs/security.md). Here
# they become closures doing the same work, as Emscripten itself emits with DYNAMIC_EXECUTION=0: createNamedFunction
# (names a wrapper), craftEmvalAllocator (reads constructor arguments), craftInvokerFunction (wires arguments, calls
# into C++, runs destructors) and the emval method caller.
TFLITE_NAMED_OLD = (
    'function createNamedFunction(name,body){name=makeLegalFunctionName(name);return new Function("body","return function "'
    '+name+"() {\\n"+\'    "use strict";\'+"    return body.apply(this, arguments);\\n"+"};\\n")(body)}'
)
TFLITE_NAMED_NEW = (
    'function createNamedFunction(name,body){name=makeLegalFunctionName(name);var f=function(){"use strict";'
    'return body.apply(this,arguments)};Object.defineProperty(f,"name",{value:name});return f}'
)
TFLITE_ALLOC_NEW = (
    'return function(constructor,argTypes,args){var HEAPU32=getMemory();var a=new Array(argCount);'
    'for(var i=0;i<argCount;++i){var t=requireRegisteredType(HEAPU32[argTypes>>2],"parameter "+i);'
    'a[i]=t.readValueFromPointer(args);args+=t["argPackAdvance"];argTypes+=4}'
    'return Emval.toHandle(new constructor(...a))}}'
)


TFLITE_INVOKER_NEW = (
    'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){var argCount=argTypes.length;'
    'if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}'
    'var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=false;'
    'for(var i=1;i<argTypes.length;++i){if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}}'
    'var returns=argTypes[0].name!=="void";var n=argCount-2;'
    'var f=function(){if(arguments.length!==n){throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+n+" args!")}'
    'var destructors=needsDestructorStack?[]:null;var wired=[cppTargetFunc];var thisWired;'
    'if(isClassMethodFunc){thisWired=argTypes[1].toWireType(destructors,this);wired.push(thisWired)}'
    'var argsWired=new Array(n);for(var i=0;i<n;++i){argsWired[i]=argTypes[i+2].toWireType(destructors,arguments[i]);wired.push(argsWired[i])}'
    'var rv=cppInvokerFunc.apply(null,wired);'
    'if(needsDestructorStack){runDestructors(destructors)}else{for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){'
    'var p=i===1?thisWired:argsWired[i-2];if(argTypes[i].destructorFunction!==null){argTypes[i].destructorFunction(p)}}}'
    'if(returns){return argTypes[0].fromWireType(rv)}};'
    'Object.defineProperty(f,"name",{value:makeLegalFunctionName(humanName)});return f}'
)
TFLITE_CALLER_NEW = (
    'var invokerFunction=function(handle,name,destructors,args){var off=0;var a=new Array(argCount-1);'
    'for(var i=0;i<argCount-1;++i){a[i]=types[1+i].readValueFromPointer(args+off);off+=types[1+i]["argPackAdvance"]}'
    'var rv=handle[name].apply(handle,a);'
    'for(var i=0;i<argCount-1;++i){if(types[1+i]["deleteObject"]){types[1+i].deleteObject(a[i])}}'
    'if(!retType.isVoid){return retType.toWireType(destructors,rv)}};'
)


def _function_span(text, head):
    i = text.index(head)
    depth = 0
    for j in range(i, len(text)):
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
            if depth == 0:
                return i, j + 1
    raise AssertionError(head)


def patch_tflite():
    for f in sorted((DIST / "assets" / "vendor" / "tflite").glob("tflite_web_api_cc*.js")):
        if f.name.endswith(".worker.js"):
            continue
        text = f.read_text(encoding="utf-8")
        assert text.count(TFLITE_NAMED_OLD) == 1, f"{f.name}: createNamedFunction changed"
        text = text.replace(TFLITE_NAMED_OLD, TFLITE_NAMED_NEW)
        i = text.index("function craftEmvalAllocator(")
        a = text.index('var functionBody="return function emval_allocator_"', i)
        b = text.index("}var emval_newers", i)
        assert "new Function(" in text[a:b + 1], f"{f.name}: craftEmvalAllocator changed"
        text = text[:a] + TFLITE_ALLOC_NEW + text[b + 1:]
        a, b = _function_span(text, "function craftInvokerFunction(")
        assert "new_(Function,args1)" in text[a:b], f"{f.name}: craftInvokerFunction changed"
        text = text[:a] + TFLITE_INVOKER_NEW + text[b:]
        a = text.index('var functionName=makeLegalFunctionName("methodCaller_"')
        tail = "var invokerFunction=new_(Function,params).apply(null,args);"
        b = text.index(tail, a) + len(tail)
        text = text[:a] + TFLITE_CALLER_NEW + text[b:]
        assert "new Function(" not in text and "new_(Function" not in text, f"{f.name}: still compiles code"
        f.write_text(text, encoding="utf-8")
    print("patched TFLite runtime: no code compiled at run time")


def version_assets():
    """Cache busting (Cloudflare sets a browser max-age on .js/.css): add ?v=<content hash> to every
    reference to our own JS/CSS - in the pages, in ES module imports and in Worker URLs. Every
    reference to a module gets the same URL, so a module is never loaded twice."""
    import hashlib
    h = hashlib.sha256()
    for f in sorted((DIST / "assets").rglob("*")):
        if f.is_file() and f.suffix in {".js", ".css", ".wasm", ".html"}:
            h.update(str(f.relative_to(DIST)).encode())
            h.update(f.read_bytes())
    v = h.hexdigest()[:10]
    ref = re.compile(r"""(["'])((?:/assets/|\./|\.\./)[^"'?#\s]+\.(?:js|css))(["'])""")
    files = list(DIST.rglob("index.html")) + list((DIST / "assets" / "js").rglob("*.js"))
    for f in files:
        text = f.read_text(encoding="utf-8")
        new = ref.sub(lambda m: f"{m.group(1)}{m.group(2)}?v={v}{m.group(3)}", text)
        if new != text:
            f.write_text(new, encoding="utf-8")
    print("asset version ->", v)
    return v


ICON_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#0a0f1d"/>'
    '<circle cx="12" cy="12" r="10" fill="#f4b940"/><path fill="#0a0f1d" d="M3.6 13.4c2.7-.2 4.9-1.5 6.5-3.7.6 1.3 1.7 2.2 3 2.4l7.1-3.9-3.4 4.7c-.9 1.3-2.4 2-4 2h-1.9l-3.4 3.6.9-3.6c-1.8-.1-3.4-.6-4.8-1.5z"/></svg>'
)


def write_pwa(version):
    """Web app manifest + service worker. The worker pre-caches the app shell (everything except the models, which are
    cached the first time they are used) under a name that contains the build hash, so a new build replaces the old
    cache. Requests to /api/ are never touched."""
    import json
    (DIST / "assets" / "icon.svg").write_text(ICON_SVG, encoding="utf-8")
    manifest = {
        "name": "Nattræk", "short_name": "Nattræk", "lang": "da",
        "description": "Analysér natoptagelser af trækfugle med BirdNET og Chirpity.",
        "start_url": "/app/", "scope": "/", "display": "standalone",
        "background_color": "#0a0f1d", "theme_color": "#0a0f1d",
        "icons": [{"src": "/assets/icon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any maskable"}],
    }
    (DIST / "manifest.webmanifest").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    shell = ["/" + f.relative_to(DIST).as_posix() for f in sorted(DIST.rglob("*"))
             if f.is_file() and f.suffix not in {".gz", ".br"} and "assets/models/" not in f.as_posix()
             # third-party runtimes (TF.js backends, TFLite, ONNX Runtime): only the variant this browser really uses
             # is fetched, and the service worker keeps it then (cache first); pre-caching all of them cost 21 MB
             and "assets/vendor/" not in f.as_posix() and f.name != "sw.js"]
    shell = [("/" + u[1:-len("index.html")] if u.endswith("/index.html") else u) for u in shell]
    sw = (SRC / "sw.js").read_text(encoding="utf-8").replace("__VERSION__", version).replace("__SHELL__", json.dumps(shell))
    (DIST / "sw.js").write_text(sw, encoding="utf-8")
    print(f"service worker -> {len(shell)} files in the app shell")


def precompress():
    """Static files get .gz (and .br when the brotli module is installed) next to them, for servers that serve
    pre-compressed files (nattraek serve, nginx gzip_static). Not for model shards, which do not compress."""
    import gzip
    try:
        import brotli
    except ImportError:
        brotli = None
    n = 0
    for f in sorted(DIST.rglob("*")):
        if not f.is_file() or f.suffix not in {".js", ".css", ".html", ".json", ".wasm", ".svg", ".txt", ".map"} or f.stat().st_size < 1024:
            continue
        data = f.read_bytes()
        f.with_name(f.name + ".gz").write_bytes(gzip.compress(data, 9, mtime=0))
        if brotli:
            f.with_name(f.name + ".br").write_bytes(brotli.compress(data, quality=11))
        n += 1
    print(f"pre-compressed {n} files" + ("" if brotli else " (gzip only; pip install brotli for .br)"))


def main():
    desktop = "--desktop" in sys.argv[1:]
    build_wasm()
    if not desktop:
        # onnxruntime-web for the downloaded models in the browser (ADR-024): fetched and checked, not in git
        sys.path.insert(0, str(ROOT / "tools"))
        import fetch_ort_web
        fetch_ort_web.ensure(quiet=True)
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir(parents=True)
    parts = load_partials()
    for stem, route in ROUTES.items():
        html = unique_logo_ids(render((SRC / "pages" / f"{stem}.html").read_text(encoding="utf-8"), parts))
        out = DIST / route / "index.html" if route else DIST / "index.html"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(html, encoding="utf-8")
        print("wrote", out.relative_to(ROOT))
    skip = SKIP_ASSETS | ({"models", "ort"} if desktop else set())
    shutil.copytree(SRC / "assets", DIST / "assets", ignore=lambda d, names: [n for n in names if n in skip])
    print("copied assets")
    # the licences travel with every build (web, Docker image, desktop app): models in assets/ are non-commercial
    for name, out in (("LICENSE", "LICENSE.txt"), ("THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.txt")):
        if (ROOT / name).exists():
            # a byte-order mark, so browsers read æøå right although the server sends plain text/plain
            (DIST / out).write_text("\ufeff" + (ROOT / name).read_text(encoding="utf-8"), encoding="utf-8")
    patch_tflite()
    write_model_catalogue(empty=desktop)
    v = version_assets()
    write_pwa(v)
    if not desktop:
        precompress()


if __name__ == "__main__":
    main()
