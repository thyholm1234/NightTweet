# Security notes (desktop app)

* **No paths from the web view.** `files_pick`, drag-and-drop and the command line register files in Rust
  (`FileRegistry`); the web view only gets opaque ids. `analyse_start` accepts only `source.kind == "file"`.
  The `nattraek-file://` protocol serves only registered ids (with Range requests, ≤ 256 MB per answer).
* **Capabilities.** `src-tauri/capabilities/main.json` grants the window `main` the app's own commands, `core:default`,
  `core:event:default`, `opener:allow-open-url` (https only), `window-state`, `notification` and `log`. No `fs:*`.
* **CSP.** `default-src 'self'`; scripts `'self' 'wasm-unsafe-eval'` (the WebAssembly DSP and TF.js need it);
  `style-src` still has `'unsafe-inline'` because the UI sets inline styles; `connect-src` is `'self'`, IPC and
  `nattraek-file:` only (the web app fetches nothing from other hosts); `object-src 'none'`, `base-uri 'none'`.
  `freezePrototype` is **off**: TF.js assigns `toString` on its own objects while loading, which throws with a frozen
  `Object.prototype`, so TF.js never started in the desktop app ("tf.setBackend is not a function"). The CSP keeps out `'unsafe-eval'`;
  TF.js only needs eval for a `regeneratorRuntime` fallback, which `loadTf` avoids by defining that global first.
  `tests/e2e/desktop-security.spec.js` loads TF.js under the CSP and prototype setting from `tauri.conf.json`.
  The TFLite runtime (used for the BirdNET V2.4 geomodel) compiled four embind helpers with `new Function()`;
  `build.py` (`patch_tflite`) replaces them with closures that do the same work, as Emscripten emits with
  `DYNAMIC_EXECUTION=0`, and the build fails if the vendored file changes shape.
* **Model downloads** (`downloads.rs`) fetch only fixed HTTPS URLs from the code, check size and SHA-256 before a
  file is used, and write inside the app's data folder. On a server only an admin can start or remove one.
* **Telemetry** of ONNX Runtime is switched off. Nothing is sent anywhere by the engine.
* The self-test hook (`NATTRAEK_SELFTEST_JS`) exists in debug builds only.

# Security notes (server)

* **Login.** Per-user tokens, Argon2id hashes, session cookies (`HttpOnly`, `SameSite=Strict`, `Secure` with `--secure-cookie`), CSRF header plus Origin check on every state-changing call, Origin check on WebSocket upgrades, login rate limit (5 per minute per IP). Without TLS a token travels in clear text: use a reverse proxy with HTTPS (Caddy, Tailscale) when the server is reachable beyond a trusted network.
* **Loopback by default** (`127.0.0.1:8765`). Listening elsewhere is refused until an administrator exists.
* **Headers.** COOP `same-origin`, COEP `require-corp`, CORP `same-origin`, CSP (`default-src 'self'`, no inline scripts, `connect-src 'self'` plus `ws(s)://<this host>`), `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`.
* **Files.** Uploads are checked by the decoder, stored under random names and expire; paths are only accepted inside `--root` folders after canonicalisation (also against symlinks); a user cannot reach another user's upload or job.
* **Limits.** JSON bodies 1 MB, uploads 4 GB (configurable), 8 running jobs per user, excerpts of at most 10 minutes (audio) and 2 minutes (spectrogram).
* **Logs** carry job ids and error text, not tokens, and the API never returns server paths in errors.
* Report vulnerabilities privately to the repository owner (GitHub security advisories).
