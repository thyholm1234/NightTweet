# Udgivelse

Alt bygges i GitHub Actions. Et tag `v*` kører `release.yml`, som bygger installere for alle platforme og lægger dem i en **kladde** til en udgivelse. Intet bliver offentligt, før en person har set kladden igennem og trykker «Publish».

## Platforme

Én lille installer pr. platform (ADR-025). Den indeholder programmet, CPU-udgaven af ONNX Runtime, `models/manifest.json` og web-delen uden modeller. Modellerne hentes ved første brug fra model-udgivelsen `models-<manifest-hash>`, og på en computer med NVIDIA-kort hentes ONNX Runtime til CUDA sammen med GPU-pakken.

| Platform | ONNX Runtime i installeren | Udførelse | Filer |
| --- | --- | --- | --- |
| Linux x64 | 1.31.1 CPU | CPU, eller TensorRT → CUDA → CPU med GPU-pakken | AppImage, `.deb`, `.rpm` |
| Windows x64 | 1.31.1 CPU | CPU, eller TensorRT → CUDA → CPU med GPU-pakken | NSIS `.exe`, MSI |
| macOS arm64 | 1.31.1 | CoreML → CPU | `.dmg`, `.app.tar.gz` |

Hvilken pakke passer til hvilken distribution:

| Distribution | Fil |
| --- | --- |
| Ubuntu, Debian, Linux Mint, Pop!_OS, elementary | `.deb` (`sudo apt install ./Nattraek_*.deb`) |
| Fedora, RHEL, Rocky/AlmaLinux, openSUSE | `.rpm` (`sudo dnf install ./Nattraek-*.rpm`) |
| Alle distributioner med Flatpak | `.flatpak` (`flatpak install --user Nattraek-*.flatpak`; henter selv GNOME-runtimen fra Flathub) |
| Arch, Manjaro og andre | AppImage (gøres kørbar og startes direkte) |
| Windows 10/11 | `.exe` (anbefalet; henter selv WebView2, hvis det mangler) eller `.msi` |

`.deb`, `.rpm` og `.flatpak` bruger WebKitGTK fra systemet eller GNOME-runtimen og er derfor små. Flatpak-pakken laves ud fra `.deb`-filen af `packaging/flatpak/build-flatpak.sh` (GNOME 51-runtimen, ADR-027). AppImage medbringer WebKitGTK og er større. Release-workflowet fejler, hvis en installer bliver større end 200 MB.

**Model-udgivelsen skal blive liggende.** Installerne henter modellerne fra udgivelsen, der svarer til deres `manifest.json`. Slettes den, kan de installerede programmer ikke hente modeller.

Docker-billedet (web-udgaven med konti og synkroniserede data, amd64 og arm64; ADR-019) bygges af `docker.yml` ved samme tag.

**NVIDIA-bibliotekerne følger ikke med i installeren, men hentes i programmet** (ADR-016). Når programmet finder en NVIDIA-driver, tilbyder System-siden at hente CUDA 12 (cudart, cuBLAS, cuRAND) og cuDNN 9 fra NVIDIA's redistribuerbare arkiver og ONNX Runtime til CUDA fra Microsofts udgivelse, i alt op til ca. 2,5 GB, kontrolleret mod SHA-256 fastlagt i `crates/core/src/gpu_pack.rs`. Dele, der allerede ligger på computeren, bruges derfra (ADR-026). Programmet skal genstartes én gang bagefter. Windows-installerne har Visual C++-runtimen med ved siden af programmet. Brugeren accepterer NVIDIA's licenser ved hentningen. Uden pakken kører motoren på CPU. TensorRT er ikke med i pakken; har maskinen selv TensorRT, bruges den.

## Før første udgivelse (engangsopsætning, kun ejeren kan gøre det)

1. **Opdateringsnøgle.** `cargo tauri signer generate -w ~/.tauri/nattraek.key` (kræver `cargo install tauri-cli --locked`). Læg den *private* nøgle og dens kodeord som GitHub-secrets `TAURI_SIGNING_PRIVATE_KEY` og `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, og den *offentlige* nøgle som repository-variablen `TAURI_UPDATER_PUBKEY`. Uden variablen bygges installerne uden opdateringsfunktion (System-siden siger så, at udgaven ikke opdateres i programmet).
2. **macOS.** Apple Developer ID-certifikat som `.p12` (base64) i `APPLE_CERTIFICATE` og `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, og til notarisering `APPLE_ID`, `APPLE_PASSWORD` (app-specifik adgangskode) og `APPLE_TEAM_ID`. Uden dem bliver `.dmg`-filen usigneret og Gatekeeper advarer.
3. **Windows.** Kodesignering er ikke sat op i workflowet endnu: tilføj Azure Trusted Signing eller et certifikat som trin før «Collect», og sæt `bundle.windows.signCommand` i den genererede konfiguration. Usignerede installere udløser SmartScreen-advarsler.
4. Modellerne er ikke i git. `models.yml` konverterer og validerer dem, når en model ændres, kontrollerer at de matcher `models/manifest.json` (reproducerbart byg, ADR-008) og lægger dem på main i udgivelsen `models-<manifest-hash>`. `release.yml`, CI og lokale byg henter dem med `python3 tools/fetch_models.py`, som afviser enhver fil, hvis SHA-256 ikke står i manifestet (ADR-020).

## Sådan udgiver du

```sh
# 1. skift versionen i Cargo.toml ([workspace.package].version) og src-tauri/tauri.conf.json
# 2. commit, og tag
git tag v2.0.0-rc.1
git push origin v2.0.0-rc.1
```

Workflowet bygger, signerer og laver en kladde med installere, `SHA256SUMS.txt` og `latest-standard.json`. Tjek kladden, installér på en ren maskine pr. platform, og publicér. Tags med en bindestreg (`-rc.1`) markeres som pre-release.

## Opdateringskanaler

Alle platforme deler én manifestfil:

* `https://github.com/<ejer>/<repo>/releases/latest/download/latest-standard.json`

Adressen står i `tauri.release.conf.json`, som workflowet genererer pr. platform (filen er ikke i git). Programmet henter og kontrollerer kun filer, der er signeret med den private nøgle svarende til `TAURI_UPDATER_PUBKEY`. Opdateringer foregår kun, når brugeren trykker «Søg efter opdatering» på System-siden. `latest/download` peger på den seneste *ikke-pre-release*; for at teste rc.1 → rc.2 skal manifestet derfor lægges et fast sted (fx en `updates`-gren) og adressen ændres, eller rc-versionerne udgives som almindelige udgivelser.

Opdatering virker for NSIS (Windows), AppImage (Linux) og `.app.tar.gz` (macOS). `.deb` og `.rpm` opdateres med pakkehåndteringen.

## Hvad der er afprøvet, og hvad ikke

Verificeret under udviklingen på Linux: webappen, serveren, Docker-billedet (amd64), desktop-appen (debug-byg, CPU) og at `--features updater` kompilerer. **Ikke afprøvet:** hele `release.yml`, signering, notarisering, Windows- og macOS-byg, CUDA/TensorRT og selve opdateringen (der findes ingen nøgler, ingen GPU med CUDA-biblioteker og ingen Windows/macOS-maskine i udviklingsmiljøet). En manuel kørsel af workflowet («Run workflow» på `main`) bygger kun installerne som artefakter uden at lave en udgivelse; kladden kræver et tag `v*`.

## DirectML

Spec'en foreslog DirectML til Windows-standardvarianten. Microsoft udgiver ikke længere en DirectML-build af ONNX Runtime fra 1.25 (NuGet-pakken ender på 1.24.4), og `ort` er låst til ONNX Runtime 1.31. Windows bruger derfor CUDA-bygget med CPU som tilbagefald (ADR-014, ADR-015); AMD- og Intel-grafikkort på Windows kører på CPU. Når en DirectML-kompatibel runtime findes, er det en ændring af én linje i `release.yml` og `tools/fetch_ort.py`.
