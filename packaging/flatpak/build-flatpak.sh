#!/usr/bin/env bash
# Builds a Flatpak bundle (dk.nattraek.app) from the Linux .deb that `cargo tauri build` makes, for the GNOME 51
# runtime (it has WebKitGTK 4.1). No compiling inside the sandbox: the program is the same as in the .deb.
#
#   packaging/flatpak/build-flatpak.sh path/to/Nattraek_<version>_amd64.deb [out-dir]
#
# Needs `flatpak` and `ar` (binutils). The bundle names Flathub as the runtime's source, so
#   flatpak install --user Nattraek-<version>-x86_64.flatpak
# also fetches the GNOME runtime when it is missing.
set -euo pipefail

APP_ID=dk.nattraek.app
RUNTIME_VERSION=51
DEB=$(realpath "${1:?brug: build-flatpak.sh NATTRAEK.deb [UD-MAPPE]}")
OUT=$(realpath -m "${2:-.}")
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
VERSION=$(basename "$DEB" | sed -E 's/^Nattraek_([^_]+)_.*/\1/')
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/deb" "$OUT"
(cd "$WORK/deb" && ar x "$DEB" && tar xf data.tar.*)

BUILD="$WORK/build"
# nothing is compiled, so the platform also serves as the "SDK" (no 1 GB SDK download)
flatpak build-init "$BUILD" "$APP_ID" "org.gnome.Platform" "org.gnome.Platform" "$RUNTIME_VERSION" >/dev/null
F="$BUILD/files"
mkdir -p "$F/bin" "$F/lib" "$F/share/applications" "$F/share/metainfo"
cp "$WORK/deb/usr/bin/nattraek-desktop" "$F/bin/"
# Tauri finds its resources in <program>/../lib/<product name>: /app/lib/Nattraek
cp -a "$WORK/deb/usr/lib/Nattraek" "$F/lib/"
for d in "$WORK"/deb/usr/share/icons/hicolor/*/apps; do
  size=$(basename "$(dirname "$d")")
  mkdir -p "$F/share/icons/hicolor/$size/apps"
  cp "$d/nattraek-desktop.png" "$F/share/icons/hicolor/$size/apps/$APP_ID.png"
done
sed -e "s/^Icon=.*/Icon=$APP_ID/" -e "s/^Name=.*/Name=Nattræk/" -e "s/^Categories=.*/Categories=Science;Audio;/" \
  -e "s/^StartupWMClass=.*/StartupWMClass=nattraek-desktop/" \
  "$WORK"/deb/usr/share/applications/*.desktop > "$F/share/applications/$APP_ID.desktop"
sed -e "s/@VERSION@/$VERSION/" -e "s/@DATE@/$(date -u +%Y-%m-%d)/" "$HERE/$APP_ID.metainfo.xml" > "$F/share/metainfo/$APP_ID.metainfo.xml"

# Permissions (docs/release.md):
#   network       – models and the GPU pack are fetched on first use
#   wayland/x11   – the window; dri and all devices – the graphics card (WebGPU in the page, CUDA in the engine)
#   home:ro, media – sound files can be opened anywhere (drag and drop and the command line need paths too);
#   xdg-download  – exported CSV/WAV files
flatpak build-finish "$BUILD" \
  --command=nattraek-desktop \
  --share=network --share=ipc \
  --socket=wayland --socket=fallback-x11 \
  --device=all \
  --filesystem=home:ro --filesystem=xdg-download --filesystem=/media:ro --filesystem=/run/media:ro --filesystem=/mnt:ro \
  --talk-name=org.freedesktop.Notifications \
  >/dev/null

REPO="$WORK/repo"
flatpak build-export "$REPO" "$BUILD" stable >/dev/null
BUNDLE="$OUT/Nattraek-$VERSION-x86_64.flatpak"
flatpak build-bundle "$REPO" "$BUNDLE" "$APP_ID" stable --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo
echo "$BUNDLE"
