#!/usr/bin/env python3
"""Writes the install files and a small page next to Nattræk's Flatpak repo (.github/workflows/flatpak-repo.yml).

    python3 tools/release/flatpak_site.py --site site --tag v2.0.0-alpha.3 \
        --url https://thyholm1234.github.io/NightTweet/flatpak/ --key packaging/flatpak/nattraek-flatpak.gpg

site/flatpak/repo must already hold the signed OSTree repo. Written:
  site/flatpak/dk.nattraek.app.flatpakref   opens in Discover / GNOME Software: installs Nattræk and adds the repo
  site/flatpak/nattraek.flatpakrepo         adds only the repo (flatpak remote-add)
  site/flatpak/nattraek-flatpak.gpg         the public signing key
  site/index.html                           how to install
"""
import argparse
import base64
import html
import pathlib
import shutil

APP_ID = "dk.nattraek.app"
REPO_NAME = "nattraek"
FLATHUB = "https://dl.flathub.org/repo/flathub.flatpakrepo"
HOMEPAGE = "https://github.com/thyholm1234/NightTweet"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site", required=True)
    ap.add_argument("--tag", required=True)
    ap.add_argument("--url", required=True, help="the flatpak/ folder's public URL, ending in /")
    ap.add_argument("--key", required=True)
    a = ap.parse_args()
    site = pathlib.Path(a.site)
    fp = site / "flatpak"
    if not (fp / "repo" / "config").exists():
        raise SystemExit(f"{fp / 'repo'} is not an OSTree repo")
    url = a.url if a.url.endswith("/") else a.url + "/"
    key = base64.b64encode(pathlib.Path(a.key).read_bytes()).decode()
    shutil.copy(a.key, fp / "nattraek-flatpak.gpg")

    (fp / f"{APP_ID}.flatpakref").write_text(
        "[Flatpak Ref]\n"
        f"Name={APP_ID}\n"
        "Branch=stable\n"
        "Title=Nattræk\n"
        f"Url={url}repo/\n"
        f"SuggestRemoteName={REPO_NAME}\n"
        f"Homepage={HOMEPAGE}\n"
        f"RuntimeRepo={FLATHUB}\n"
        "IsRuntime=false\n"
        f"GPGKey={key}\n",
        encoding="utf-8",
    )
    (fp / f"{REPO_NAME}.flatpakrepo").write_text(
        "[Flatpak Repo]\n"
        "Title=Nattræk\n"
        f"Url={url}repo/\n"
        f"Homepage={HOMEPAGE}\n"
        "Comment=Nattræk – analyse af natlige fuglekald\n"
        "DefaultBranch=stable\n"
        f"GPGKey={key}\n",
        encoding="utf-8",
    )

    ref = f"{url}{APP_ID}.flatpakref"
    tag = html.escape(a.tag)
    (site / "index.html").write_text(f"""<!doctype html>
<html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nattræk til Linux (Flatpak)</title>
<style>
:root {{ color-scheme: light dark; --bg:#fff; --fg:#1b1f24; --muted:#5b6470; --line:#d9dde3; --accent:#2b6cb0; --code:#f3f5f7; }}
@media (prefers-color-scheme: dark) {{ :root {{ --bg:#14171b; --fg:#e6e9ed; --muted:#9aa3ad; --line:#2c3238; --accent:#7fb2ff; --code:#1d2126; }} }}
body {{ margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 system-ui, sans-serif; }}
main {{ max-width:720px; margin:0 auto; padding:32px 16px 48px; }}
h1 {{ font-size:1.6rem; margin:0 0 4px; }} h2 {{ font-size:1.1rem; margin:28px 0 8px; }}
p, li {{ color:var(--fg); }} .muted {{ color:var(--muted); }}
a {{ color:var(--accent); }}
.btn {{ display:inline-block; padding:10px 16px; border-radius:8px; background:var(--accent); color:var(--bg); text-decoration:none; font-weight:600; }}
pre {{ background:var(--code); border:1px solid var(--line); border-radius:8px; padding:10px 12px; overflow-x:auto; font-size:14px; }}
</style></head>
<body><main>
<h1>Nattræk til Linux</h1>
<p class="muted">Flatpak-repo · nyeste version {tag}</p>
<p>Installér Nattræk fra dette repo, så Discover (KDE) eller Software (GNOME) holder programmet opdateret. GNOME-runtimen hentes fra Flathub.</p>
<p><a class="btn" href="{html.escape(ref)}">Installér med Discover / Software</a></p>
<p class="muted">Åbner filen ikke af sig selv, så gem den og dobbeltklik på den, eller brug terminalen:</p>
<pre>flatpak install --user {html.escape(ref)}</pre>
<h2>Opdatering</h2>
<p>Nye versioner kommer i Discover under Opdateringer, eller med <code>flatpak update</code>. Har du installeret .flatpak-filen fra en release, bliver den også opdateret herfra.</p>
<h2>Andre filer</h2>
<ul>
<li><a href="{url}{REPO_NAME}.flatpakrepo">{REPO_NAME}.flatpakrepo</a>: tilføjer kun repoet (<code>flatpak remote-add --user {REPO_NAME} {url}{REPO_NAME}.flatpakrepo</code>)</li>
<li><a href="{url}nattraek-flatpak.gpg">nattraek-flatpak.gpg</a>: den offentlige nøgle, repoet er signeret med</li>
<li><a href="{HOMEPAGE}/releases">Alle udgivelser</a> (Windows, .deb, .rpm, AppImage)</li>
</ul>
</main></body></html>
""", encoding="utf-8")
    print("wrote", ref)


if __name__ == "__main__":
    main()
