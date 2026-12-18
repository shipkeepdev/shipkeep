#!/usr/bin/env bash
# What an external monitor cannot see from outside (ADR 0037, docs/OPERATIONS.md). Run it as root,
# from the directory of compose.yml (/opt/shipkeep):
#
#   ./watch.sh                    checks this host, then calls SHIPKEEP_HEARTBEAT_WATCH_URL: less
#                                 than 80 % of the disk used where Docker keeps its data and where
#                                 PostgreSQL's volume is, and every container of the control plane
#                                 running and healthy (shipkeep-watch.timer, every 5 minutes)
#   ./watch.sh heartbeat backup   calls SHIPKEEP_HEARTBEAT_BACKUP_URL, after a backup that worked
#                                 (shipkeep-backup.service)
#
# A heartbeat is called only when everything before it succeeded, and never with data: a monitor
# that stops hearing it raises the alert, whether a check failed or the host is down. An address
# left unset in .env calls nothing.
set -Eeuo pipefail
umask 077
export LC_ALL=C

fail() {
  printf 'shipkeep-watch: %s\n' "$*" >&2
  exit 1
}

usage() {
  fail 'Usage: ./watch.sh | ./watch.sh heartbeat backup'
}

# Used disk, in percent, under which the host check passes.
disk_limit=80

# A heartbeat address: https, a host, and a path and query of URL characters only. Neither quotes
# nor spaces nor $ nor # can be part of one, so whatever .env holds is never read another way.
valid_heartbeat_url() {
  ((${#1} <= 2048)) && [[ $1 =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~%/+=\&?:@!,\;-]*)?$ ]]
}

# The value of the setting $1 in the settings file $2, as Docker Compose reads the forms the
# installer and the documentation write: NAME=value, NAME="value" and NAME='value'. The last line
# naming it wins, as in Compose. An escape, an interpolation or a comment after a quoted value is
# not read: such a value is refused afterwards, since no address holds those characters.
setting() {
  local line value='' found=1
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line == "$1="* ]] || continue
    value=${line#*=}
    found=0
  done <"$2"
  ((found == 0)) || return 1
  case $value in
    \"*\") value=${value:1:${#value}-2} ;;
    \'*\') value=${value:1:${#value}-2} ;;
    # Unquoted, Compose ends the value at a comment, then drops the spaces before it.
    *) value=${value%%[[:space:]]#*}
      value=${value%"${value##*[![:space:]]}"} ;;
  esac
  printf '%s\n' "$value"
}

# Calls the heartbeat named $1 (backup or watch) when .env sets its address: one GET, nothing
# sent, ten seconds at most, HTTPS only and no redirect. The address never reaches the output: it is
# the monitor's secret.
heartbeat() {
  local name=$1 url
  [[ -f .env && ! -L .env ]] || fail 'No settings file (.env) here.'
  url=$(setting "SHIPKEEP_HEARTBEAT_${name^^}_URL" .env) || url=''
  if [[ -z $url ]]; then
    printf 'shipkeep-watch: SHIPKEEP_HEARTBEAT_%s_URL is not set: no heartbeat to send.\n' "${name^^}"
    return 0
  fi
  valid_heartbeat_url "$url" || fail "SHIPKEEP_HEARTBEAT_${name^^}_URL in .env is not an https:// address."
  command -v curl >/dev/null || fail 'curl is needed to send the heartbeat.'
  curl --fail --silent --proto '=https' --max-redirs 0 --max-time 10 --output /dev/null -- "$url" 2>/dev/null ||
    fail "The $name heartbeat was not delivered (curl exit status $?)."
  printf 'shipkeep-watch: %s heartbeat sent.\n' "$name"
}

# Percent of the filesystem of $1 in use, as df rounds it: up.
used_percent() {
  local used
  used=$(df --output=pcent -- "$1" | tail -n 1) || return 1
  used=${used//[[:space:]%]/}
  [[ $used =~ ^[0-9]{1,3}$ ]] || return 1
  printf '%s\n' "$used"
}

directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cd -- "$directory"
[[ -f compose.yml ]] || fail "Run this script from the directory of compose.yml: $directory has none."

case $# in
  0) ;;
  2) [[ $1 == heartbeat && $2 == backup ]] || usage
    heartbeat backup
    exit 0 ;;
  *) usage ;;
esac

command -v docker >/dev/null || fail 'Docker is not installed here.'
problems=()

# The compose files the installation was started with, as Docker Compose recorded them on its
# PostgreSQL container: on a single machine (ADR 0021) the override is one of them.
container=$(docker compose --file compose.yml ps --all --quiet postgres) || fail 'Docker Compose does not answer.'
[[ -n $container ]] || fail 'PostgreSQL has no container: start the control plane with docker compose up -d.'
labels=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container") ||
  fail 'Cannot inspect the PostgreSQL container.'
files=()
IFS=, read -r -a paths <<<"$labels"
for path in "${paths[@]}"; do
  [[ $path == "$directory"/* && -f $path && ! -L $path ]] || fail "Unexpected compose file: $path"
  files+=(--file "$path")
done
((${#files[@]})) || fail 'Cannot tell which compose files started this installation.'
compose() {
  docker compose "${files[@]}" "$@"
}

# The disk: where Docker keeps images, containers and volumes, and PostgreSQL's volume, which can
# be elsewhere.
root=$(docker info --format '{{.DockerRootDir}}') || fail 'Docker does not answer.'
[[ $root == /* ]] || fail 'Docker does not say where it keeps its data.'
data=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$container") ||
  fail 'Cannot inspect the PostgreSQL container.'
[[ $data == /* ]] || fail "PostgreSQL's volume has no place on this host."
for place in "$root" "$data"; do
  used=$(used_percent "$place") || fail "Cannot read the disk use of $place."
  ((used < disk_limit)) || problems+=("$used % of the disk of $place is in use, $disk_limit % at most.")
done

# Every service of the installation has its container: the long-running ones running, and healthy
# when they have a health check; the steps that run once (restart: no) done without an error.
declare -A seen=()
services=$(compose config --services) || fail 'Cannot read the services of the installation.'
while IFS= read -r id; do
  [[ -n $id ]] || continue
  state=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.HostConfig.RestartPolicy.Name}}' "$id") ||
    fail 'Cannot inspect the containers of the installation.'
  read -r service status code health policy <<<"$state"
  [[ $service =~ ^[a-z0-9][a-z0-9_.-]{0,62}$ ]] || fail 'A container of the installation has no service name.'
  seen[$service]=1
  if [[ $policy == no ]]; then
    [[ $status == exited && $code == 0 ]] || problems+=("$service: $status, exit code $code; it should have run once and succeeded.")
  elif [[ $status != running ]]; then
    problems+=("$service: $status.")
  elif [[ $health != healthy && $health != none ]]; then
    problems+=("$service: running, $health.")
  fi
done < <(compose ps --all --quiet)
while IFS= read -r service; do
  [[ -z $service || -n ${seen[$service]:-} ]] || problems+=("$service: no container.")
done <<<"$services"

if ((${#problems[@]})); then
  printf 'shipkeep-watch: %s\n' "${problems[@]}" >&2
  fail 'The host check failed: no heartbeat sent.'
fi
printf 'shipkeep-watch: disk and containers are fine.\n'
heartbeat watch
