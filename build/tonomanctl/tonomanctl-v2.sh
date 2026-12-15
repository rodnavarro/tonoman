#!/usr/bin/env bash
# tonomanctl for the Tonoman v2 runtime: run a runtime on your own computer and enrol it in Tonoman Cloud.
#
# One pod `tonoman-runtime`, three containers on Podman: a database (postgres), runtime-api and the worker. They share the
# pod's network, so nothing is published on the machine. Cloud is reached by calls that go out from the pod.
# The worker uses your own Claude login (`tonomanctl login`): the logins stay on your computer.
#
#   tonomanctl install <token> [--cloud URL] [--release TAG] [--no-up]
#   tonomanctl up | down | status | logs [api|worker|db] | login | update <TAG> | uninstall [--purge-data]
#
# Checks first, and changes nothing on a machine that cannot run it (POOL-INSTALLER-CHECKS-FIRST). Never updates on its own.
# Every name it makes starts with `tonoman-runtime`, and it carries a label. It never touches a pod, container, volume or
# secret of another name, such as the v1 pod `tonoman` or another stack, and it stops when a name is taken by something it did not make.
# Secrets (the one-time token, the seal key, the passwords) are in ~/.tonoman/runtime/secrets.env, readable by you alone. Podman keeps them as
# podman secrets, which a container reads as environment variables: they are on no command line and not in `podman inspect`.
# docs/v2/tonomanctl.md
set -euo pipefail

TONOMAN_HOME="${TONOMAN_HOME:-$HOME/.tonoman}"
DIR="$TONOMAN_HOME/runtime"
SECRETS_ENV="$DIR/secrets.env"
SETTINGS_ENV="$DIR/settings.env"
CONFIG_JSON="$DIR/runtime.json"
PODMAN="${PODMAN:-podman}"
POD="tonoman-runtime"
LABEL="tonoman.dev/managed-by=tonomanctl-runtime"
IMAGE_REPO="${TONOMAN_IMAGE_REPO:-ghcr.io/rodnavarro/tonoman}"
PG_IMAGE="${TONOMAN_PG_IMAGE:-docker.io/library/postgres:16}"
WAIT="${TONOMAN_WAIT_SECONDS:-90}"
DEFAULT_CLOUD="https://api.tonoman.com"
VOLUMES="tonoman-runtime-pgdata tonoman-runtime-claude tonoman-runtime-state"
PSECRETS="tonoman-runtime-db-password tonoman-runtime-database-url tonoman-runtime-seal-key tonoman-runtime-app-token tonoman-runtime-worker-token tonoman-runtime-enrol tonoman-runtime-config"

say() { printf '%s\n' "$*"; }
die() { printf 'tonomanctl: %s\n' "$*" >&2; exit 1; }

# --- values that come from outside ---------------------------------------------------------------------
# The install command comes from the Hub and a person pastes it, and a few settings come from the environment. A value goes into a settings file
# and into podman's arguments, so each one is checked against a short list of safe characters before it is used. The script never `source`s a
# file and never `eval`s anything: a settings file is read key by key with sed.
valid_release() { [[ -n "$1" && "$1" != *[!A-Za-z0-9._-]* && "$1" != -* ]]; }
valid_cloud() { [[ "$1" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ || "$1" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; }
# An image name: letters, digits, `.`, `_`, `-`, `/` and one `:port` or `:tag`; no space, quote, `$`, `;`, backtick or newline.
valid_image() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._/:-]*$ && "$1" != *..* ]]; }
check_values() {
  valid_image "$IMAGE_REPO" || die "TONOMAN_IMAGE_REPO is not a valid image name. Nothing was changed."
  valid_image "$PG_IMAGE" || die "TONOMAN_PG_IMAGE is not a valid image name. Nothing was changed."
}

# --- checks --------------------------------------------------------------------------------------------
check() {
  command -v "$PODMAN" >/dev/null 2>&1 || die "podman is not installed. Get it from https://podman.io/docs/installation, then run this again."
  if ! "$PODMAN" info >/dev/null 2>&1; then
    die "podman is installed but not running. On macOS or Windows: 'podman machine init' then 'podman machine start', then run this again."
  fi
  local v major minor
  v="$("$PODMAN" version --format '{{.Client.Version}}' 2>/dev/null | head -n1 | tr -d '\r')"
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  case "$major$minor" in *[!0-9]*|"") die "cannot read the podman version ('$v')." ;; esac
  if [ "$major" -lt 4 ] || { [ "$major" -eq 4 ] && [ "$minor" -lt 4 ]; }; then
    die "podman 4.4 or newer is needed (podman secrets that a container reads as environment variables). Found $v."
  fi
}

ours_pod() { "$PODMAN" pod inspect "$1" --format '{{index .Labels "tonoman.dev/managed-by"}}' 2>/dev/null | grep 'tonomanctl-runtime' >/dev/null; }
ours_volume() { "$PODMAN" volume inspect "$1" --format '{{index .Labels "tonoman.dev/managed-by"}}' 2>/dev/null | grep 'tonomanctl-runtime' >/dev/null; }

# A name that something else holds is not ours to use or to remove.
check_names() {
  if "$PODMAN" pod exists "$POD" 2>/dev/null && ! ours_pod "$POD"; then
    die "a pod named $POD already exists and was not made by tonomanctl. Nothing was changed. Rename or remove it first."
  fi
  local v
  for v in $VOLUMES; do
    if "$PODMAN" volume exists "$v" 2>/dev/null && ! ours_volume "$v"; then
      die "a volume named $v already exists and was not made by tonomanctl. Nothing was changed. Rename or remove it first."
    fi
  done
}

installed() { [ -f "$SETTINGS_ENV" ]; }
need_installed() { installed || die "not installed. Get the install command from the Hub."; }

random_token() {
  local t
  t="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 40 || true)"
  [ "${#t}" -ge 32 ] || die "cannot make a random value."
  printf '%s' "$t"
}

# Sets KEY=value in secrets.env (adds it, or replaces the line).
put_secret_line() {
  local key="$1" value="$2" tmp
  tmp="$SECRETS_ENV.tmp"
  ( umask 077; { grep -v "^$key=" "$SECRETS_ENV" 2>/dev/null || true; printf '%s=%s\n' "$key" "$value"; } > "$tmp" )
  mv "$tmp" "$SECRETS_ENV"
}
drop_secret_line() {
  local key="$1" tmp="$SECRETS_ENV.tmp"
  [ -f "$SECRETS_ENV" ] || return 0
  ( umask 077; grep -v "^$key=" "$SECRETS_ENV" > "$tmp" || true )
  mv "$tmp" "$SECRETS_ENV"
}
setting() { sed -n "s/^$1=//p" "$SETTINGS_ENV" 2>/dev/null | head -n1 | tr -d '\r'; }
secret_line() { sed -n "s/^$1=//p" "$SECRETS_ENV" | head -n1 | tr -d '\r'; }

# --- install ---------------------------------------------------------------------------------------------
install_cmd() {
  local token="${1:-}"; shift || true
  [ -n "$token" ] || die "usage: tonomanctl install <token> [--cloud URL] [--release TAG] [--no-up] — get the command, with its one-time token, from the Hub."
  case "$token" in -*) die "the first argument must be the token from the Hub." ;; esac
  case "$token" in *[!A-Za-z0-9._-]*) die "that does not look like a token from the Hub. Copy the whole command again." ;; esac
  [ "${#token}" -ge 16 ] || die "that token is too short. Copy the whole command from the Hub again."
  local cloud="${TONOMAN_CLOUD_URL:-$DEFAULT_CLOUD}" release="${TONOMAN_RELEASE:-latest}" up_now=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --cloud) cloud="${2:?--cloud needs a URL}"; shift 2 ;;
      --release) release="${2:?--release needs a tag}"; shift 2 ;;
      --no-up) up_now=0; shift ;;
      *) die "unknown option $1" ;;
    esac
  done
  valid_release "$release" || die "that is not a release tag (letters, digits, '.', '_' and '-' only). Nothing was changed."
  valid_cloud "$cloud" || die "that is not a Cloud address (an https:// address with letters, digits, '.', '-', '_', ':' and '/' only). Nothing was changed."
  check_values
  check
  installed && die "already installed. 'tonomanctl status' shows it; 'tonomanctl uninstall' first to install again."
  check_names

  mkdir -p "$DIR"
  chmod 700 "$TONOMAN_HOME" "$DIR" 2>/dev/null || true
  # The secrets of an earlier install are kept: they open the data that 'uninstall' leaves.
  [ -f "$SECRETS_ENV" ] || ( umask 077; : > "$SECRETS_ENV" )
  [ -n "$(secret_line POSTGRES_PASSWORD)" ] || put_secret_line POSTGRES_PASSWORD "$(random_token)"
  [ -n "$(secret_line TONOMAN_SEAL_KEY)" ] || put_secret_line TONOMAN_SEAL_KEY "$(random_token)"
  [ -n "$(secret_line TONOMAN_POOL_DEFAULT_APP_TOKEN)" ] || put_secret_line TONOMAN_POOL_DEFAULT_APP_TOKEN "$(random_token)"
  [ -n "$(secret_line TONOMAN_POOL_DEFAULT_WORKER_TOKEN)" ] || put_secret_line TONOMAN_POOL_DEFAULT_WORKER_TOKEN "$(random_token)"
  put_secret_line TONOMAN_CLOUD_ENROL_TOKEN "$token"
  chmod 600 "$SECRETS_ENV" 2>/dev/null || true
  ( umask 077
    printf 'TONOMAN_RELEASE=%s\nTONOMAN_CLOUD_URL=%s\n' "$release" "$cloud" > "$SETTINGS_ENV"
    # Names of variables only. The values are podman secrets.
    printf '%s\n' '{"pools":[{"name":"default","slots":2,"appTokenEnv":"TONOMAN_POOL_DEFAULT_APP_TOKEN","workerTokenEnv":"TONOMAN_POOL_DEFAULT_WORKER_TOKEN","cloudEnrolEnv":"TONOMAN_CLOUD_ENROL_TOKEN"}],"agents":[]}' > "$CONFIG_JSON" )
  say "Saved. Your secrets are in $SECRETS_ENV (only you can read it)."
  if [ "$up_now" = 1 ]; then up_cmd; fi
}

mk_secret() { # name, value: a podman secret that is made from stdin, so the value is on no command line
  "$PODMAN" secret rm -f "$1" >/dev/null 2>&1 || true
  printf '%s' "$2" | "$PODMAN" secret create "$1" - >/dev/null
}

# --- up / down ---------------------------------------------------------------------------------------------
up_cmd() {
  check
  need_installed
  # The settings file is read key by key, and each value is checked again: the file is the person's to edit, and nothing in it is run.
  local release cloud
  release="$(setting TONOMAN_RELEASE)"; release="${release:-latest}"
  cloud="$(setting TONOMAN_CLOUD_URL)"; cloud="${cloud:-$DEFAULT_CLOUD}"
  valid_release "$release" || die "the release in $SETTINGS_ENV is not a release tag. Nothing was changed. 'tonomanctl update <release>' sets it."
  valid_cloud "$cloud" || die "the Cloud address in $SETTINGS_ENV is not valid. Nothing was changed."
  check_values
  local image="$IMAGE_REPO:$release" v
  check_names
  if "$PODMAN" image exists "$image" 2>/dev/null; then say "Using $image (already here)."; else say "Pulling $image …"; "$PODMAN" pull -q "$image" >/dev/null; fi
  if "$PODMAN" pod exists "$POD" 2>/dev/null; then say "Stopping the previous pod …"; "$PODMAN" pod rm -f "$POD" >/dev/null; fi

  local pw seal app wtok enrol dburl
  pw="$(secret_line POSTGRES_PASSWORD)"; seal="$(secret_line TONOMAN_SEAL_KEY)"
  app="$(secret_line TONOMAN_POOL_DEFAULT_APP_TOKEN)"; wtok="$(secret_line TONOMAN_POOL_DEFAULT_WORKER_TOKEN)"; enrol="$(secret_line TONOMAN_CLOUD_ENROL_TOKEN)"
  [ -n "$pw" ] && [ -n "$seal" ] && [ -n "$app" ] && [ -n "$wtok" ] || die "$SECRETS_ENV is incomplete. 'tonomanctl uninstall --purge-data', then install again."
  dburl="postgres://tonoman:$pw@127.0.0.1:5432/tonoman_runtime"
  mk_secret tonoman-runtime-db-password "$pw"
  mk_secret tonoman-runtime-database-url "$dburl"
  mk_secret tonoman-runtime-seal-key "$seal"
  mk_secret tonoman-runtime-app-token "$app"
  mk_secret tonoman-runtime-worker-token "$wtok"
  mk_secret tonoman-runtime-config "$(cat "$CONFIG_JSON")"
  if [ -n "$enrol" ]; then mk_secret tonoman-runtime-enrol "$enrol"; else "$PODMAN" secret rm -f tonoman-runtime-enrol >/dev/null 2>&1 || true; fi

  for v in $VOLUMES; do "$PODMAN" volume exists "$v" 2>/dev/null || "$PODMAN" volume create --label "$LABEL" "$v" >/dev/null; done
  "$PODMAN" pod create --name "$POD" --label "$LABEL" >/dev/null

  "$PODMAN" run -d --pod "$POD" --name tonoman-runtime-db --restart=always --label "$LABEL" \
    -e POSTGRES_USER=tonoman -e POSTGRES_DB=tonoman_runtime \
    --secret tonoman-runtime-db-password,type=env,target=POSTGRES_PASSWORD \
    -v tonoman-runtime-pgdata:/var/lib/postgresql/data \
    "$PG_IMAGE" >/dev/null
  local i=0
  until "$PODMAN" exec tonoman-runtime-db pg_isready -U tonoman -d tonoman_runtime >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -le "$WAIT" ] || die "the database did not start in ${WAIT}s. 'tonomanctl logs db' shows why."
    sleep 1
  done

  "$PODMAN" run -d --pod "$POD" --name tonoman-runtime-api --restart=always --label "$LABEL" \
    -e PORT=8080 -e TONOMAN_CONFIG=/etc/tonoman/runtime.json -e TONOMAN_CLOUD_URL="$cloud" -e TONOMAN_VERSION="$release" \
    --secret tonoman-runtime-database-url,type=env,target=DATABASE_URL \
    --secret tonoman-runtime-seal-key,type=env,target=TONOMAN_SEAL_KEY \
    --secret tonoman-runtime-app-token,type=env,target=TONOMAN_POOL_DEFAULT_APP_TOKEN \
    --secret tonoman-runtime-worker-token,type=env,target=TONOMAN_POOL_DEFAULT_WORKER_TOKEN \
    ${enrol:+--secret tonoman-runtime-enrol,type=env,target=TONOMAN_CLOUD_ENROL_TOKEN} \
    --secret tonoman-runtime-config,target=/etc/tonoman/runtime.json \
    "$image" node /opt/tonoman/dist/cli.js api >/dev/null

  # runtime-api says "listening" after its migrations and its enrolment; a failed enrolment is said before that.
  i=0
  local logs
  logs="$("$PODMAN" logs tonoman-runtime-api 2>&1 || true)"
  until [[ "$logs" == *"runtime-api listening"* || "$logs" == *"cloud enrol:"* ]]; do
    i=$((i + 1)); [ "$i" -le "$WAIT" ] || die "runtime-api did not start in ${WAIT}s. 'tonomanctl logs api' shows why."
    sleep 1
    logs="$("$PODMAN" logs tonoman-runtime-api 2>&1 || true)"
  done
  if [[ "$logs" == *"cloud enrol:"* ]]; then
    printf 'tonomanctl: Cloud did not accept the enrolment: %s\n' "$(printf '%s' "$logs" | grep 'cloud enrol:' | head -n1)" >&2
    die "The enrolment did not finish: the token was used, it expired, or it never existed. Mint a new command in the Hub, run 'tonomanctl uninstall --purge-data', then run the new command."
  fi
  # The one-time token has done its work. It is not kept.
  drop_secret_line TONOMAN_CLOUD_ENROL_TOKEN

  "$PODMAN" run -d --pod "$POD" --name tonoman-runtime-worker --restart=always --label "$LABEL" \
    -e TONOMAN_API_URL=http://127.0.0.1:8080 -e TONOMAN_INFERENCE=subscription -e TONOMAN_WORKER_SLOTS=2 \
    -e HOME=/root -e TONOMAN_STATE_ROOT=/root/.tonoman -e TONOMAN_VERSION="$release" \
    --secret tonoman-runtime-worker-token,type=env,target=TONOMAN_WORKER_TOKEN \
    -v tonoman-runtime-claude:/root/.claude -v tonoman-runtime-state:/root/.tonoman \
    "$image" node /opt/tonoman/dist/cli.js worker --v2 >/dev/null
  say "Up. Your runtime will show as online in the Hub within a minute. 'tonomanctl login' signs the agents in to Claude; 'tonomanctl logs' follows it."
}

down_cmd() {
  check
  need_installed
  if "$PODMAN" pod exists "$POD" 2>/dev/null && ours_pod "$POD"; then "$PODMAN" pod rm -f "$POD" >/dev/null; say "Down. The data is kept; 'tonomanctl up' starts it again."; else say "Not running."; fi
}

status_cmd() {
  check
  need_installed
  if ! "$PODMAN" pod exists "$POD" 2>/dev/null; then say "Not running. 'tonomanctl up' starts it."; return; fi
  "$PODMAN" ps --pod --filter "pod=$POD" --format '{{.Names}}\t{{.Status}}'
  "$PODMAN" logs --tail 40 tonoman-runtime-api 2>&1 | grep -E 'runtime-api listening|cloud (link|enrol)' | tail -n 5 || true
}

logs_cmd() {
  check
  need_installed
  local which="${1:-api}"
  case "$which" in
    api|worker|db) "$PODMAN" logs -f --tail 100 "tonoman-runtime-$which" ;;
    *) die "usage: tonomanctl logs [api|worker|db]" ;;
  esac
}

login_cmd() {
  check
  need_installed
  "$PODMAN" exec -it tonoman-runtime-worker claude login
}

update_cmd() {
  need_installed
  local release="${1:-}"
  [ -n "$release" ] || die "usage: tonomanctl update <release> — the Hub names the release to move to; nothing updates on its own."
  valid_release "$release" || die "that is not a release tag (letters, digits, '.', '_' and '-' only)."
  check
  sed -i.bak "s/^TONOMAN_RELEASE=.*/TONOMAN_RELEASE=$release/" "$SETTINGS_ENV" && rm -f "$SETTINGS_ENV.bak"
  up_cmd
}

uninstall_cmd() {
  local purge=0
  case "${1:-}" in --purge-data) purge=1 ;; "") ;; *) die "usage: tonomanctl uninstall [--purge-data]" ;; esac
  check
  local n v
  if "$PODMAN" pod exists "$POD" 2>/dev/null; then
    if ours_pod "$POD"; then "$PODMAN" pod rm -f "$POD" >/dev/null; else die "the pod $POD was not made by tonomanctl; nothing was removed."; fi
  fi
  for n in $PSECRETS; do "$PODMAN" secret rm -f "$n" >/dev/null 2>&1 || true; done
  rm -f "$SETTINGS_ENV" "$CONFIG_JSON"
  if [ "$purge" = 1 ]; then
    for v in $VOLUMES; do if "$PODMAN" volume exists "$v" 2>/dev/null && ours_volume "$v"; then "$PODMAN" volume rm -f "$v" >/dev/null; fi; done
    rm -f "$SECRETS_ENV"
    say "Uninstalled, and the data is gone: the database, the Claude logins and the secrets. Revoke this runtime in the Hub too, so Cloud knows."
  else
    say "Uninstalled. The data (the database, the Claude logins) and the secrets that open it are kept. Install again to use them, or run 'tonomanctl uninstall --purge-data' to remove them. Revoke this runtime in the Hub if it is gone for good."
  fi
}

cmd="${1:-}"; shift || true
case "$cmd" in
  install) install_cmd "$@" ;;
  up) up_cmd ;;
  down) down_cmd ;;
  status) status_cmd ;;
  logs) logs_cmd "$@" ;;
  login) login_cmd ;;
  update) update_cmd "$@" ;;
  uninstall) uninstall_cmd "$@" ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
