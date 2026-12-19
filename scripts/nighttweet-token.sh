#!/usr/bin/env bash
# NightTweet / Nattræk: start the server and get the login tokens.
#
#   scripts/nighttweet-token.sh                 # first time: data folder, start the server, show the admin token
#   scripts/nighttweet-token.sh reset [NAVN]    # new token for NAVN (default admin); the old one stops working
#   scripts/nighttweet-token.sh add NAVN [--admin]
#   scripts/nighttweet-token.sh list
#
# Works with Docker Compose and Podman Compose (the compose.yaml in this repo), or with the native binary
# (--native). Run with --help for every option.
set -euo pipefail

SERVICE=nattraek
UID_IN_IMAGE=10001          # the user the image runs as (Dockerfile: USER 10001)
WAIT_SECONDS=60

usage() {
  cat <<'EOF'
Brug: nighttweet-token.sh [KOMMANDO] [VALG]

Kommandoer:
  init                 (standard) opret data-mappen, start serveren og vis administratorens token
                       fra første start. Er serveren allerede sat op, tilbydes et nyt admin-token.
  reset [NAVN]         nyt token til NAVN (standard: admin). Det gamle token og alle logins bliver ugyldige.
  add NAVN [--admin]   opret en bruger og vis brugerens token
  list                 vis brugerne

Valg:
  -f, --file FIL       compose-fil (standard: ./compose.yaml, ellers den i repoet)
  -p, --project NAVN   compose-projektnavn (som «docker compose -p»)
  --native [BIN]       brug det native program i stedet for Docker (standard: nattraek i PATH eller
                       target/release/nattraek); data-mappen er --data eller $NATTRAEK_DATA eller ./data
  --data MAPPE         data-mappe til --native
  --save FIL           gem tokenet i FIL (kun læsbar for dig, chmod 600) i stedet for kun at vise det
  -y, --yes            svar ja til spørgsmål (f.eks. nyt admin-token ved init)
  -h, --help           denne hjælp

Tokenet vises kun én gang; serveren gemmer kun en Argon2id-hash. Mistes det, laves et nyt med «reset».
EOF
}

die() { echo "Fejl: $*" >&2; exit 1; }
info() { echo "› $*" >&2; }

# ---- arguments ---------------------------------------------------------------------------------------------------
CMD=init; NAME=""; ADMIN=0; FILE=""; PROJECT=""; NATIVE=""; USE_NATIVE=0; DATA=""; SAVE=""; YES=0
args=()
while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -f|--file) FILE=${2:?mangler fil}; shift ;;
    -p|--project) PROJECT=${2:?mangler navn}; shift ;;
    --native)
      USE_NATIVE=1
      if [[ ${2:-} && ${2:0:1} != - && ! ${2} =~ ^(init|reset|add|list)$ ]]; then NATIVE=$2; shift; fi ;;
    --data) DATA=${2:?mangler mappe}; shift ;;
    --save) SAVE=${2:?mangler fil}; shift ;;
    --admin) ADMIN=1 ;;
    -y|--yes) YES=1 ;;
    -*) die "ukendt valg $1 (se --help)" ;;
    *) args+=("$1") ;;
  esac
  shift
done
if ((${#args[@]})); then CMD=${args[0]}; NAME=${args[1]:-}; fi
case "$CMD" in
  init|list) ;;
  reset) NAME=${NAME:-admin} ;;
  add) [[ $NAME ]] || die "«add» kræver et navn: nighttweet-token.sh add NAVN [--admin]" ;;
  *) die "ukendt kommando «$CMD» (se --help)" ;;
esac

# ---- output ------------------------------------------------------------------------------------------------------
# The token is the last line the server prints: "<id>.<base32>".
extract_token() { tr -d '\r' | grep -Eo '[0-9]+\.[A-Za-z2-7]{20,}' | tail -n1; }

show_token() {  # $1 token, $2 user, $3 url (may be empty)
  local token=$1 user=$2 url=${3:-}
  [[ $token ]] || die "fandt intet token i svaret fra serveren"
  if [[ $SAVE ]]; then
    (umask 077; printf '%s\n' "$token" > "$SAVE")
    info "Token til «$user» er gemt i $SAVE (chmod 600)."
  else
    echo
    echo "  Bruger:  $user"
    echo "  Token:   $token"
    [[ $url ]] && echo "  Log ind: $url"
    echo
    info "Gem tokenet nu (f.eks. i en password-manager). Det vises ikke igen."
  fi
}

confirm() {  # $1 question
  ((YES)) && return 0
  [[ -t 0 ]] || return 1
  local a; read -r -p "$1 [j/N] " a
  [[ $a =~ ^[jJyY] ]]
}

# ---- native binary -----------------------------------------------------------------------------------------------
if ((USE_NATIVE)); then
  repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
  if [[ -z $NATIVE ]]; then
    if command -v nattraek >/dev/null; then NATIVE=nattraek
    elif [[ -x $repo/target/release/nattraek ]]; then NATIVE=$repo/target/release/nattraek
    else die "fandt ikke nattraek; byg den med «cargo build --release -p nattraek-headless» eller angiv --native STI"; fi
  fi
  DATA=${DATA:-${NATTRAEK_DATA:-data}}
  mkdir -p "$DATA"
  run() { "$NATIVE" --data "$DATA" "$@"; }
  case "$CMD" in
    list) run user list ;;
    add) out=$(run user add "$NAME" $( ((ADMIN)) && echo --admin)); show_token "$(extract_token <<<"$out")" "$NAME" ;;
    reset) out=$(run token reset "$NAME"); show_token "$(extract_token <<<"$out")" "$NAME" ;;
    init)
      if [[ -n $(run user list 2>/dev/null) ]]; then
        info "Der findes allerede brugere i $DATA:"; run user list >&2
        confirm "Lav et nyt token til admin? Det gamle holder op med at virke." || exit 0
        out=$(run token reset admin); show_token "$(extract_token <<<"$out")" admin
      else
        out=$(run user add admin --admin); show_token "$(extract_token <<<"$out")" admin
        info "Start serveren med: $NATIVE --data $DATA serve --bind 0.0.0.0:8765"
      fi ;;
  esac
  exit 0
fi

# ---- compose -----------------------------------------------------------------------------------------------------
if [[ -z $FILE ]]; then
  if [[ -f compose.yaml ]]; then FILE=compose.yaml
  else FILE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/compose.yaml; fi
fi
[[ -f $FILE ]] || die "fandt ikke $FILE (angiv den med -f)"
DIR=$(cd "$(dirname "$FILE")" && pwd)

if docker compose version >/dev/null 2>&1; then COMPOSE=(docker compose)
elif command -v podman >/dev/null && podman compose version >/dev/null 2>&1; then COMPOSE=(podman compose)
elif command -v docker-compose >/dev/null; then COMPOSE=(docker-compose)
else die "hverken «docker compose» eller «podman compose» findes"; fi
COMPOSE+=(-f "$FILE"); [[ $PROJECT ]] && COMPOSE+=(-p "$PROJECT")
# Docker Desktop and rootful Docker map uid 10001 straight through; rootless Podman maps it into a sub-uid range.
ROOTLESS_PODMAN=0
if [[ ${COMPOSE[0]} == podman ]] || docker version 2>/dev/null | grep -qi podman; then
  [[ $(id -u) != 0 ]] && ROOTLESS_PODMAN=1
fi

running() { [[ -n $("${COMPOSE[@]}" ps -q --status running "$SERVICE" 2>/dev/null) ]]; }

# Runs the nattraek CLI against the server's database: inside the running container, or in a one-off one.
cli() {
  if running; then "${COMPOSE[@]}" exec -T "$SERVICE" nattraek "$@"
  else "${COMPOSE[@]}" run --rm --no-deps -T "$SERVICE" "$@"; fi
}

url() {
  local p; p=$("${COMPOSE[@]}" port "$SERVICE" 8765 2>/dev/null | tail -n1 | sed 's/.*://')
  [[ $p ]] && echo "http://localhost:$p/"
}

# The image runs as uid 10001 with a read-only root; ./data must be writable for that user or the first start fails.
prepare_data() {
  local data=$DIR/data
  if [[ ! -d $data ]]; then mkdir -p "$data"; info "Oprettede $data"; fi
  if ((ROOTLESS_PODMAN)); then
    podman unshare chown "$UID_IN_IMAGE:$UID_IN_IMAGE" "$data" 2>/dev/null || true
    return
  fi
  local owner perm
  owner=$(stat -c %u "$data" 2>/dev/null || stat -f %u "$data")
  perm=$(stat -c %a "$data" 2>/dev/null || stat -f %Lp "$data")
  [[ $owner == "$UID_IN_IMAGE" || ${perm: -1} == 7 || $(uname -s) == Darwin ]] && return
  info "$data skal kunne skrives af containerens bruger (uid $UID_IN_IMAGE)."
  if chown "$UID_IN_IMAGE" "$data" 2>/dev/null; then return; fi
  if confirm "Kør «sudo chown $UID_IN_IMAGE:$UID_IN_IMAGE $data»?"; then
    sudo chown "$UID_IN_IMAGE:$UID_IN_IMAGE" "$data"
  else
    die "giv uid $UID_IN_IMAGE skriveadgang: sudo chown $UID_IN_IMAGE:$UID_IN_IMAGE \"$data\""
  fi
}

wait_healthy() {
  local i
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    "${COMPOSE[@]}" exec -T "$SERVICE" nattraek healthcheck >/dev/null 2>&1 && return 0
    if ! running && ((i > 3)); then break; fi
    sleep 1
  done
  echo >&2; "${COMPOSE[@]}" logs --no-color --tail 20 "$SERVICE" >&2 || true
  die "serveren svarede ikke inden for $WAIT_SECONDS sekunder (loggen står ovenfor)"
}

case "$CMD" in
  list) cli user list ;;
  add)
    out=$(cli user add "$NAME" $( ((ADMIN)) && echo --admin))
    show_token "$(extract_token <<<"$out")" "$NAME" "$(url)" ;;
  reset)
    out=$(cli token reset "$NAME")
    show_token "$(extract_token <<<"$out")" "$NAME" "$(url)" ;;
  init)
    prepare_data
    if ! running; then info "Starter serveren (${COMPOSE[*]} up -d) …"; "${COMPOSE[@]}" up -d >&2; fi
    info "Venter på at serveren svarer …"
    wait_healthy
    token=$("${COMPOSE[@]}" logs --no-color "$SERVICE" 2>/dev/null | grep 'Token (vises kun' | extract_token || true)
    if [[ $token ]]; then
      info "Administratoren «admin» blev oprettet ved første start; tokenet herunder er fra loggen."
      info "Er det nulstillet siden, virker det ikke længere: brug «$0 reset admin»."
      show_token "$token" admin "$(url)"
    else
      info "Serveren var allerede sat op; tokenet fra første start står ikke længere i loggen."
      info "Brugere:"; cli user list >&2 || true
      if confirm "Lav et nyt token til admin? Det gamle og alle admin-logins holder op med at virke."; then
        out=$(cli token reset admin)
        show_token "$(extract_token <<<"$out")" admin "$(url)"
      else
        info "Intet ændret. Nyt token senere: $0 reset admin"
      fi
    fi ;;
esac
