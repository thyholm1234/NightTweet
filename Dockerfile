# syntax=docker/dockerfile:1
# Nattræk server image: the web app plus accounts and each person's synced data (projects, nights, entries,
# analysed recordings). Analysis runs in the person's browser (WebGL / WebGPU / WebAssembly) and the audio never
# leaves their computer, so the image has no ONNX Runtime and no ONNX models (the browser's TF.js models are in
# /app/dist/assets/models; their licences, several non-commercial, are in /app/dist/THIRD_PARTY_NOTICES.txt):
#   docker build -t nighttweet .        (amd64 and arm64)
# The desktop app and `nattraek serve` with ONNX Runtime and models/ remain the way to analyse with the native engine.

# ---- 1. the web app (python3 build.py; the audio engine dsp.wasm is committed)
FROM python:3.12-slim AS web
WORKDIR /app
COPY build.py LICENSE THIRD_PARTY_NOTICES.md ./
COPY src ./src
COPY tools/fetch_ort_web.py tools/fetch_ort_web.py
RUN pip install --no-cache-dir brotli && python3 build.py

# ---- 2. the server binary
FROM rust:1-bookworm AS rust
WORKDIR /app
COPY Cargo.toml Cargo.lock rust-toolchain.toml rustfmt.toml ./
COPY .cargo .cargo
COPY crates crates
COPY src-tauri src-tauri
# the CLI's Danish species names come from the web app's list (crates/headless/src/species.rs)
COPY src/assets/js/species.js src/assets/js/species.js
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/app/target \
    cargo build --release -p nattraek-headless \
 && cp target/release/nattraek /nattraek

# ---- 3. the image
FROM debian:bookworm-slim
COPY --from=rust /nattraek /usr/local/bin/nattraek
COPY --from=web /app/dist /app/dist
ENV NATTRAEK_BIND=0.0.0.0:8765 NATTRAEK_DATA=/data NATTRAEK_WEB=/app/dist
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin nattraek && mkdir /data && chown 10001 /data
USER 10001
VOLUME /data
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["nattraek", "healthcheck"]
ENTRYPOINT ["nattraek"]
CMD ["serve"]
