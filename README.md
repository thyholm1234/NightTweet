# Nattræk / NightTweet

[![CI](https://github.com/thyholm1234/NightTweet/actions/workflows/ci.yml/badge.svg)](https://github.com/thyholm1234/NightTweet/actions/workflows/ci.yml)
[![Docker](https://github.com/thyholm1234/NightTweet/actions/workflows/docker.yml/badge.svg)](https://github.com/thyholm1234/NightTweet/actions/workflows/docker.yml)
[![ghcr.io](https://img.shields.io/badge/ghcr.io-thyholm1234%2Fnighttweet-2496ed?logo=docker&logoColor=white)](https://github.com/thyholm1234/NightTweet/pkgs/container/nighttweet)

**Gå nattens træk igennem på dit eget grafikkort.** Nattræk analyserer natoptagelser af trækkende fugle (nocmig). Optagelsen vises som flere rækker spektrogram under hinanden. Modeller som BirdNET, Chirpity Nocmig, FrogNET, Nighthawk og Perch finder kaldene, og du taster selv fuglene ind, mens du lytter. Til sidst får du natten talt op før og efter midnat og time for time, klar til Trektellen.

Lydfilerne forlader aldrig dit eget udstyr.

![Analysen: tre rækker spektrogram med fund fra BirdNET, indtastning til højre](docs/images/analyse.webp)

<sub>Eksempeloptagelsen er sat sammen af CC0-klip fra xeno-canto (se `tests/golden/SOURCES.md`). Fundene kommer fra BirdNET V2.4.</sub>

## Det kan Nattræk

- **Hele nætter på én gang.** Den kan åbne optagelser på mange timer (WAV, FLAC, MP3, OGG/Opus, M4A/AAC). Spektrogrammet beregnes af en lydmotor i Rust, som kører som WebAssembly i browseren og native i skrivebordsprogrammet.
- **Modeller på grafikkortet.** I skrivebordsprogrammet bruges ONNX Runtime med CUDA/TensorRT på NVIDIA og CoreML på Mac. I browseren bruges TensorFlow.js med WebGPU eller WebGL. Processoren er altid reserven.
- **Modeller, der kan hentes:** BirdNET V2.4 (med geomodellen), BirdNET+ V3.0, Perch v2, Chirpity Nocmig, FrogNET og Nighthawk. Hver fil kontrolleres mod en fast SHA-256.
- **Filtre:** sikkerhedstærskel, lydtype, geofilter efter sted og uge, artslister, frekvensbånd og støjfilter.
- **Indtastning ved markøren.** Du skriver art, antal kald og et estimat af antal fugle og trykker <kbd>Enter</kbd>. Tidspunktet tages fra optagelsens starttid og positionen i filen.
- **Optælling.** Hele natten, før og efter midnat og hele klokketimer ligesom på Trektellen. Det hele kan eksporteres som CSV, Raven, Audacity eller eBird.
- **Lydkvalitet som på xeno-canto.** Analysevinduet måler markeringens vægtede signal/støj-forhold i dB(ISO/ITU) og foreslår en kvalitet fra A til E.
- **Lignende lyde og egen model.** Ud fra modellens embeddings kan du finde kald, der ligner, og træne din egen lille klassifikator.

## Vælg udgave

| Sådan vil du køre | Udgave | Analysen kører |
| --- | --- | --- |
| Én computer, mest mulig fart | **Skrivebordsprogrammet** (Linux, Windows, macOS) | Native: grafikkort (CUDA/TensorRT/CoreML), ellers CPU |
| Flere personer og enheder deler projekter og nætter | **Docker** (web-udgaven med konti) | I hver brugers browser på grafikkortet |
| Telefonen skal bruge computerens motor | Skrivebordsprogrammet → «Del på netværket» | På computeren, startet fra telefonen via en QR-kode |
| Ingen server, ingen installation | **Statisk udgave** i en browser | I browseren; data gemmes kun i den browser |

## Kom i gang med Docker (web-udgaven)

```bash
git clone https://github.com/thyholm1234/NightTweet.git && cd NightTweet
```

```bash
NIGHTTWEET_TAG=edge scripts/nighttweet-token.sh
```

Scriptet gør det hele i én omgang:

1. Det opretter `./data` og sørger for, at containerens bruger (uid 10001) kan skrive i mappen.
2. Det starter serveren og venter, til den svarer.
3. Det viser administratorens token og adressen, hvor du logger ind.

```
  Bruger:  admin
  Token:   1.fglzmgx5gyoatpvrs6gl6gywlfgaufljqokkg66rfalauexhsfya
  Log ind: http://localhost:8765/
```

![Forsiden på serveren: log ind med token](docs/images/login.webp)

Åbn adressen og indsæt tokenet. **Tokenet vises kun én gang.** Serveren gemmer kun en Argon2id-hash af det, så læg det i en password-manager.

> **`NIGHTTWEET_TAG=edge`** henter den nyeste udgave fra `main`. Mærket `latest` findes først, når der er lavet en udgivelse (tag `v*`). Uden et billede at hente bygger Compose det selv ud fra `Dockerfile`, og det tager lang tid.

### Brugere og tokens

| Opgave | Kommando |
| --- | --- |
| Opret en bruger | `scripts/nighttweet-token.sh add Mette` (tilføj `--admin` for en administrator) |
| Nyt token (glemt eller lækket) | `scripts/nighttweet-token.sh reset Mette`. Det gamle token og alle logins med det holder op med at virke |
| Nyt admin-token | `scripts/nighttweet-token.sh reset` |
| Vis brugerne | `scripts/nighttweet-token.sh list` |
| Gem tokenet i en fil i stedet for at vise det | Tilføj `--save mette.token`. Filen bliver `chmod 600` |
| Uden Docker (det native program) | Tilføj `--native` (og evt. `--data MAPPE`) |

Scriptet virker med Docker Compose og Podman Compose. Kør det med `--help` for at se alle valg. Det samme kan gøres i hånden:

```bash
docker compose logs nattraek | grep Token                    # admin-tokenet fra første start
docker compose exec nattraek nattraek user add Mette         # ny bruger
docker compose exec nattraek nattraek token reset admin      # nyt token
```

### Godt at vide om serveren

- **Hvad ligger hvor.** Lydfilerne bliver på brugerens egen computer og analyseres i browseren. På serveren ligger kun projekter, nætter, indtastninger, fundene og egne modeller. Det hele er i `./data/nattraek.db` (SQLite) plus `./data/uploads`.
- **Backup.** Stop serveren (`docker compose stop`) og kopiér `./data`.
- **Opdatering.** `NIGHTTWEET_TAG=edge docker compose pull && NIGHTTWEET_TAG=edge docker compose up -d`. Data og tokens bliver liggende.
- **Port.** Standard er 8765. Brug f.eks. `PORT=8080 scripts/nighttweet-token.sh`.
- **HTTPS.** Serveren taler kun HTTP. Browseren giver kun adgang til WebGPU, offline-cache og installation som app på `localhost` eller over HTTPS. Over almindelig `http://192.168.…` kører analysen derfor på WebGL eller CPU, og tokenet sendes i klartekst. Sæt [Caddy](https://caddyserver.com) eller Tailscale foran, og tilføj `--secure-cookie` til `command` i `compose.yaml`:

  ```
  nattraek.example.dk {
      reverse_proxy localhost:8765
  }
  ```

- **Store modeller i web-udgaven.** En administrator kan hente BirdNET+ V3.0, Perch v2 og BirdNET+ Geomodel V4.1 til serveren under «Modeller». Derefter kan alle brugere hente dem til deres browser, som kører dem med ONNX Runtime på grafikkortet (WebGPU) eller processoren. På et GTX 1650 når Perch ca. 190× realtid i browseren. Hver browser henter modellen én gang (345–415 MB).
- **Sikkerhed.** Containeren kører som ikke-root med skrivebeskyttet filsystem, uden capabilities og med `no-new-privileges`. Login er begrænset til 5 forsøg i minuttet pr. IP. Detaljer står i [`docs/security.md`](docs/security.md).
- **Billedet** `ghcr.io/thyholm1234/nighttweet` findes til amd64 og arm64 (f.eks. Raspberry Pi 4/5). Det er lille, fordi det ikke indeholder ONNX Runtime eller ONNX-modeller: analysen sker i browseren.

## Skrivebordsprogrammet

Hent installeren til din platform under [Releases](https://github.com/thyholm1234/NightTweet/releases): AppImage, `.deb` og `.rpm` til Linux, `.exe` og `.msi` til Windows og `.dmg` til macOS. Der er endnu ikke lavet en udgivelse. Indtil da kan du bygge programmet selv (se [Udvikling](#udvikling)).

| Linux | Fil |
| --- | --- |
| Ubuntu, Debian, Mint, Pop!_OS | `.deb`: `sudo apt install ./Nattraek_*.deb` |
| Fedora, RHEL, Rocky, openSUSE | `.rpm`: `sudo dnf install ./Nattraek-*.rpm` |
| Alle med Flatpak | `.flatpak`: `flatpak install --user Nattraek-*.flatpak` |
| Arch, Manjaro og andre | AppImage: gør filen kørbar og start den |

Windows: `.exe` (henter selv WebView2, hvis det mangler) eller `.msi`.

**Installeren er lille, og programmet henter selv resten.** Ved første analyse henter det BirdNET V2.4 (67 MB med geomodellen). De andre modeller hentes under «Modeller». Har computeren et NVIDIA-kort, tilbyder System-siden GPU-pakken (ca. 2,5 GB). Hver fil kontrolleres mod en fast SHA-256.

Programmet har sin egen motor, så der skal ikke installeres Python. Det vælger selv den hurtigste vej og falder tilbage til CPU, hvis grafikkortet svigter. Årsagen står på System-siden.

![System-siden: grafikkort, processor og selvtest af lydmotoren](docs/images/system.webp)

- **NVIDIA (Linux og Windows).** Kun driveren skal være installeret. Klik «Hent GPU-understøttelse» på System-siden, så hentes det, der mangler: CUDA 12 og cuDNN 9 fra NVIDIA og ONNX Runtime til CUDA fra Microsoft. Har computeren allerede CUDA 12 eller cuDNN 9 (CUDA toolkit, distributionens pakker, conda, pip, DaVinci Resolve, Ollama), bruges de derfra, så hentningen bliver mindre end de op til 2,5 GB. Programmet skal genstartes én gang bagefter. Uden pakken kører programmet på CPU. På Mac bruges CoreML.
- **Flere modeller.** Under «Modeller» kan BirdNET+ V3.0 (11.725 klasser), Perch v2 (14.795 klasser) og BirdNET+ Geomodel V4.1 hentes direkte fra udgiverne (Zenodo, Hugging Face, GitHub).
- **Del på netværket.** Slå det til på System-siden, så kan telefonen på samme netværk bruge computerens grafikkort. Den forbinder via en QR-kode, som indeholder et token. Uden HTTPS sendes tokenet i klartekst, så brug det kun på et netværk, du stoler på.
- **Optimér til denne computer.** Knappen på System-siden måler alle veje (motor, batchstørrelse, tråde, GPU-FFT) og vælger den hurtigste. Hver batchstørrelse kontrolleres, så en størrelse, der giver forkerte tal på grafikkortet, aldrig vælges. Under «Avanceret» kan du selv vælge.

![Modeller: BirdNET, FrogNET, Nighthawk, Chirpity Nocmig og Perch med version, størrelse og licens](docs/images/modeller.webp)

## Hastighed

Målingerne er lavet på en AMD-desktop med 24 tråde og et GeForce GTX 1650.

| Vej | BirdNET V2.4, × realtid |
| --- | --- |
| Native CPU (batch 16, 4 sessioner) | ca. 790× (en hel time ende-til-ende ca. 750×, 0,9 GB RAM) |
| Native CUDA FP32 (GTX 1650) | ca. 670× |
| Browser, WebGPU | ca. 600× |
| Browser, WebGL | ca. 365–400× |
| Browser, WebAssembly på CPU | ca. 20–90× |

Et lille grafikkort er altså ikke hurtigere end en moderne CPU i den native motor. I browseren er grafikkortet derimod langt det hurtigste, og derfor bruger web-udgaven det først. BirdNET+ V3.0 er en større model og kører ca. 150× realtid på samme CPU. Firefox er lige så hurtig som Chrome med WebGPU, når der analyseres mange vinduer ad gangen.

## Browsere

WebGPU virker i Chrome, Edge og andre Chromium-browsere og i nyere Firefox og Safari, hvor det er slået til. Ellers bruges WebGL og til sidst WebAssembly. WebGPU kræver `localhost` eller HTTPS. Siden kan installeres som app og bruges uden net efter første besøg.

## Statisk udgave (kun browser)

```bash
python3 build.py
```

```bash
python3 -m http.server 8765 --directory dist
```

Det er den samme app uden konti. Projekter og indtastninger gemmes kun i den browser, du bruger.

## Fejlfinding

| Problem | Løsning |
| --- | --- |
| Containeren genstarter hele tiden, og loggen klager over `/data` | `./data` skal kunne skrives af uid 10001: `sudo chown 10001:10001 data`. Det gør `scripts/nighttweet-token.sh` for dig |
| Tokenet er væk | `scripts/nighttweet-token.sh reset` (eller `reset NAVN`) |
| «For mange forsøg» ved login | Vent et minut. Grænsen er 5 forsøg i minuttet pr. IP |
| Topbjælken viser «CPU» i stedet for WebGPU | Siden er åbnet over almindelig HTTP fra en anden maskine, eller browseren har ikke WebGPU. Brug HTTPS (se ovenfor) eller en anden browser. Se detaljerne på System-siden |
| `docker compose up` går i gang med at bygge | Mærket `latest` findes ikke endnu. Brug `NIGHTTWEET_TAG=edge` |

## Udvikling

Projektet er ét Cargo workspace:

| Del | Indhold |
| --- | --- |
| `crates/dsp` | Lydkernen, også til WebAssembly |
| `crates/core` | Motoren. Al logik ligger her |
| `crates/server` | HTTP-serveren med konti og synkronisering |
| `crates/headless` | Kommandolinjen `nattraek` |
| `src-tauri` | Skrivebordsprogrammet |
| `src/` | Webappen, som bygges af `build.py` |

Tauri og serveren er tynde lag oven på motoren. Arkitekturbeslutningerne står i [`docs/decisions.md`](docs/decisions.md), API'et i [`docs/api.md`](docs/api.md), sikkerheden i [`docs/security.md`](docs/security.md) og udgivelsen i [`docs/release.md`](docs/release.md).

```bash
python3 tools/fetch_ort.py cpu                                  # ONNX Runtime (hentes og kontrolleres)
python3 tools/fetch_models.py                                   # ONNX-modellerne (ikke i git; kontrolleres mod models/manifest.json)
tools/convert/run.sh tools/convert/build_models.py --out models # … eller byg dem selv (kun når en model ændres)
cargo test --workspace --release                                # inkl. golden-test mod TF.js-referencen
python3 build.py && npx playwright test                         # webappen, også mod en kørende server
```

Motoren kan også køres fra kommandolinjen (`cargo build --release -p nattraek-headless`):

```bash
nattraek analyse nat.wav --model birdnet-v2.4 --format raven > nat.selections.txt
nattraek bench
nattraek models verify
```

Fedora: `sudo dnf install -y webkit2gtk4.1-devel gtk3-devel libsoup3-devel javascriptcoregtk4.1-devel librsvg2-devel openssl-devel libxdo-devel libappindicator-gtk3-devel`

Modellerne gøres om til ONNX uden at ændre vægtene. `tests/golden/` sammenligner dem med de oprindelige TF.js-modeller (top-1 ≥ 99,5 %, afvigelse ≤ 1e-3 i FP32).

## Licens og kreditering

**Koden** er © 2026 Christian Vemmelund Helligsø og udgivet under [AGPL-3.0](LICENSE) (eller en senere version): alle må bruge, ændre og dele den, men ændrede udgaver skal også være open source under AGPL, og det gælder også, når en ændret udgave kun køres som server (så skal brugerne kunne få kildekoden). **Modellerne har deres egne licenser.** BirdNET V2.4, Chirpity Nocmig og FrogNET er CC BY-NC-SA 4.0, og Nighthawk er CC BY-NC 4.0. Web-bygget, Docker-billedet og installerne indeholder de modeller, så **som helhed må de kun bruges ikke-kommercielt**. De ONNX-filer, som Nattræk laver ud fra modellerne, er bearbejdelser og deles under samme licens. De modeller, der hentes på forespørgsel, er Apache 2.0 (BirdNET+ desuden med BirdNET's Acceptable Use Policy). Kilder, licenser og præcis hvad der er ændret står i [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md), som også følger med i alle udgaver.

- **BirdNET** V2.4 og geomodellen: K. Lisa Yang Center for Conservation Bioacoustics, Cornell Lab of Ornithology, og TU Chemnitz. Kahl et al. (2021), *BirdNET: A deep learning solution for avian diversity monitoring*, Ecological Informatics 61.
- **Chirpity Nocmig**-modellerne og **FrogNET** 1.0.2 (BirdNET V2.4 udvidet med 24 europæiske padder): Matt Kirkland, [Mattk70/Chirpity-Electron](https://github.com/Mattk70/Chirpity-Electron), [chirpity.net](https://chirpity.net).
- **Nighthawk** 0.3.1 (natlige trækkald i Amerika, 130 arter): Van Doren, Farnsworth, Stone, Osterhaus, Drucker & Van Horn, [bmvandoren/Nighthawk](https://github.com/bmvandoren/Nighthawk). **CC BY-NC 4.0** (ikke-kommerciel).
- **BirdNET+ V3.0**: Lasseck, Eibl, Klinck & Kahl (2026), *BirdNET+ V3.0 model files* (3.0.1), Zenodo, doi:10.5281/zenodo.24362980. **BirdNET+ Geomodel V4.1**: Kahl, Mauermann, Lasseck, Wood & Klinck, [birdnet-team/geomodel](https://github.com/birdnet-team/geomodel).
- **Perch v2**: Google Research (bird-vocalization-classifier). ONNX-udgaven er lavet af Justin Chu ([justinchuby/Perch-onnx](https://huggingface.co/justinchuby/Perch-onnx)), og klasselisten kommer fra [tphakala/Perch-v2](https://huggingface.co/tphakala/Perch-v2).
- **Lydkvalitet (vægtet SNR, A–E)**: metoden er Ulf Elmans, [Weighted SNR as a quantitative guide tool in rating perceived recording sound quality A-E](https://xeno-canto.org/article/275) (xeno-canto), kendt fra hans Audacity-plugin wSNR. Vægtningskurverne er artiklens filterdata; koden er Nattræks egen.

Lydprøverne i `tests/golden/` og eksemplet på skærmbilledet er Creative Commons-optagelser fra [xeno-canto](https://xeno-canto.org). Ophavspersoner og licenser står i `tests/golden/SOURCES.md`. Krediteringen vises også under «Om» i appen. TensorFlow.js og dets WebAssembly-backend er Apache 2.0, og ONNX Runtime er MIT.
