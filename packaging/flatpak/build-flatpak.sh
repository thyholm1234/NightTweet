#!/usr/bin/env bash
# Builds a Flatpak bundle (dk.nattraek.app) from the Linux .deb that `cargo tauri build` makes, for the GNOME 51
# runtime (it has WebKitGTK 4.1). No compiling inside the sandbox: the program is the same as in the .deb.
#
#   packaging/flatpak/build-flatpak.sh path/to/Nattraek_<version>_amd64.deb [out-dir]
#
# Needs `flatpak` and `ar` (binutils). The bundle names Flathub as the runtime's source, so
#   flatpak install --user Nattraek-<version>-x86_64.flatpak
# also fetches the GNOME runtime when it is missing. It also names Nattræk's own Flatpak repo on GitHub Pages (signed
# with packaging/flatpak/nattraek-flatpak.gpg), so an installed bundle is updated from there (Discover, flatpak update).
#
# For that repo (.github/workflows/flatpak-repo.yml):
#   FLATPAK_REPO=dir          export into this OSTree repo instead of a temporary one (it is kept)
#   FLATPAK_GPG_KEY=id        sign the commit with this key
#   FLATPAK_GPG_HOMEDIR=dir   the GnuPG home that holds it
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

# AppStream catalogue data (name, summary, icons) for Discover / GNOME Software listing the repo, written the way
# flatpak-builder lays it out; build-update-repo turns it into the repo's appstream branch.
python3 - "$F" "$APP_ID" <<'PY'
import gzip, pathlib, re, shutil, sys
f, app = pathlib.Path(sys.argv[1]), sys.argv[2]
meta = (f / "share/metainfo" / f"{app}.metainfo.xml").read_text(encoding="utf-8")
comp = meta[meta.index("<component"):meta.rindex("</component>")]
icons = []
for size in ("64x64", "128x128"):
    src = f / "share/icons/hicolor" / size / "apps" / f"{app}.png"
    if src.exists():
        dst = f / "share/app-info/icons/flatpak" / size
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copy(src, dst / f"{app}.png")
        w = size.split("x")[0]
        icons.append(f'  <icon type="cached" width="{w}" height="{w}">{app}.png</icon>')
comp = re.sub(r"(<launchable[^>]*>[^<]*</launchable>)", lambda m: m.group(1) + "\n" + "\n".join(icons)
              + f'\n  <bundle type="flatpak">app/{app}/x86_64/stable</bundle>', comp, count=1)
xml = ('<?xml version="1.0" encoding="UTF-8"?>\n<components version="0.14" origin="nattraek">\n'
       + comp + "</component>\n</components>\n")
out = f / "share/app-info/xmls"
out.mkdir(parents=True, exist_ok=True)
with gzip.open(out / f"{app}.xml.gz", "wt", encoding="utf-8") as g:
    g.write(xml)
PY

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

REPO="${FLATPAK_REPO:-$WORK/repo}"
SIGN=()
if [ -n "${FLATPAK_GPG_KEY:-}" ]; then
  SIGN=(--gpg-sign="$FLATPAK_GPG_KEY")
  [ -n "${FLATPAK_GPG_HOMEDIR:-}" ] && SIGN+=(--gpg-homedir="$FLATPAK_GPG_HOMEDIR")
fi
flatpak build-export "${SIGN[@]}" "$REPO" "$BUILD" stable >/dev/null
BUNDLE="$OUT/Nattraek-$VERSION-x86_64.flatpak"
# the bundle remembers where updates come from: Nattræk's repo on GitHub Pages, checked with its public key
REPO_URL=https://thyholm1234.github.io/NightTweet/flatpak/repo/
flatpak build-bundle "$REPO" "$BUNDLE" "$APP_ID" stable \
  --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo \
  --repo-url="$REPO_URL" --gpg-keys="$HERE/nattraek-flatpak.gpg"
echo "$BUNDLE"
