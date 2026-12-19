#!/bin/sh
# Run a conversion tool CPU-only: TensorFlow must not touch the graphics card that also drives the desktop.
export CUDA_VISIBLE_DEVICES=""
export TF_CPP_MIN_LOG_LEVEL=3
export PYTHONHASHSEED=0
# oneDNN rewrites the TF graph depending on the CPU (AVX-512, AMX …), which made the BirdNET files differ on some
# CI runners; without it the output matches models/manifest.json on every machine
export TF_ENABLE_ONEDNN_OPTS=0
exec nice -n 10 "$(dirname "$0")/.venv/bin/python" "$@"
