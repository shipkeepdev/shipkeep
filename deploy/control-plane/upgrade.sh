#!/usr/bin/env bash
# Upgrades the Shipkeep control plane, and puts everything back when the new release does not work
# (ADR 0028, section 3; docs/INSTALL.md, "Upgrade"). Run as root:
#
#   bash shipkeep-control-plane/upgrade.sh [--dir /opt/shipkeep]
#       by hand, from an unpacked and verified release bundle: upgrades the installation in --dir
#   ./upgrade.sh --requested
#       run by shipkeep-upgrade.service: the upgrade this machine's agent verified and left in
#       /var/lib/shipkeep/control-plane, if any, the end of one that was cut short, and the removal
#       of the database copies older than 7 days
#   ./upgrade.sh --enable
#       writes the units of the line above, so that an owner can upgrade from the web interface
#
# What it does: downloads the images while everything runs; stops the control plane; copies its
# database inside PostgreSQL; starts the new release on hold, which checks itself and neither serves
# anyone nor sends anything to a server; then opens it. Until it opens, nothing new is written, so
# going back to the copy loses nothing. Applications keep running the whole time.
set -Eeuo pipefail
umask 077

say() { printf '%s\n' "$*"; }
fail() {
  printf 'shipkeep-upgrade: %s\n' "$*" >&2
  exit 1
}

readable=(compose.yml compose.single-machine.yml Caddyfile registry.yml)
executable=(backup.sh registry-gc.sh watch.sh upgrade.sh)
# Where this machine's agent leaves a request, and where it reads the answer.
asked=${SHIPKEEP_UPGRADE_ASKED:-/var/lib/shipkeep/control-plane}
answers=${SHIPKEEP_UPGRADE_ANSWERS:-/var/lib/shipkeep-upgrade}
units=${SHIPKEEP_UPGRADE_UNITS:-/etc/systemd/system} systemd=${SHIPKEEP_UPGRADE_SYSTEMD:-/run/systemd/system}
keep_days=7
# How long the new release may take to migrate its database, then to answer.
start_seconds=1800 healthy_seconds=${SHIPKEEP_UPGRADE_HEALTHY_SECONDS:-600}

# Nothing of the caller's environment may stand in for a setting of .env, or change what Compose
# reads.
clean_environment() {
  unset -v "${!SHIPKEEP_@}" "${!COMPOSE_@}" "${!SMTP_@}" "${!POSTGRES_@}"
}

compose() {
  local -a files=(--file "$directory/compose.yml")
  ((!single)) || files+=(--file "$directory/compose.single-machine.yml")
  docker compose --project-directory "$directory" "${files[@]}" "$@"
}

# psql ARGUMENTS..., in the PostgreSQL container, on the maintenance database. It reads no input: a
# loop that calls it keeps its own.
psql() {
  compose exec -T postgres psql --username=shipkeep_admin --dbname=postgres --no-psqlrc \
    --set=ON_ERROR_STOP=1 --quiet --tuples-only --no-align "$@" </dev/null
}

image_reference='[a-z0-9]([a-z0-9._/:-]{0,198}[a-z0-9])?:[A-Za-z0-9._-]{1,128}@sha256:[a-f0-9]{64}'
version_of() {
  local tagged=${1%%@*}
  printf '%s' "${tagged##*:}"
}

# The container of a service, its image and its state: "<image> <status> <health>".
container_of() {
  local id
  id=$(compose ps --all --quiet "$1") || return 1
  [[ $id =~ ^[a-f0-9]+$ ]] || return 1
  docker inspect --format '{{.Config.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id"
}

# Waits until the control plane of this image answers its health check. Its process listens only
# once its database, its keys and its agent gateway work.
answers_with() {
  local deadline=$((SECONDS + healthy_seconds)) state stopped=0
  while ((SECONDS < deadline)); do
    state=$(container_of control-plane) || state=''
    [[ $state != "$1 running healthy" ]] || return 0
    # One that keeps stopping is not waited for until the end.
    if [[ $state == "$1 running "* ]]; then stopped=0; else stopped=$((stopped + 1)); fi
    ((stopped < 30)) || return 1
    sleep 2
  done
  return 1
}

# --------------------------------------------------------------------------------------------------
# What is under way, on disk before each step, so that a run cut short is finished by the next one.

state_file() { printf '%s/upgrades/state' "$directory"; }

write_state() {
  phase=$1
  {
    printf 'phase=%s\nid=%s\nfrom=%s\nto=%s\ncopy=%s\nsingle=%s\nkept=%s\n' \
      "$phase" "$id" "$from" "$to" "$copy" "$single" "$kept"
  } >"$(state_file).new"
  sync -- "$(state_file).new"
  mv -- "$(state_file).new" "$(state_file)"
  sync -- "$directory/upgrades"
}

read_state() {
  local key value
  phase='' id='' from='' to='' copy='' kept='' single=0
  while IFS='=' read -r key value; do
    case $key in
      phase | id | from | to | copy | kept | single) printf -v "$key" '%s' "$value" ;;
      *) fail "$(state_file) cannot be read." ;;
    esac
  done <"$(state_file)"
  [[ $phase =~ ^(stopping|applying|opening)$ && $id =~ ^([0-9a-f-]{36})?$ && $from =~ ^${image_reference}$ &&
    $to =~ ^${image_reference}$ && $copy =~ ^shipkeep_before_upgrade_[0-9]{14}$ && $single =~ ^[01]$ &&
    $kept == "$directory"/upgrades/[0-9]* && -d $kept && ! -L $kept ]] || fail "$(state_file) cannot be read."
}

# Tells the agent how its request ended. $1 is succeeded, rolled_back or failed; $2 a cause.
answer() {
  [[ -n $id ]] || return 0
  install -d -m 0755 -- "$answers"
  printf 'id=%s\nstate=%s\ncause=%s\n' "$id" "$1" "$2" >"$answers/result.new"
  chmod 0644 "$answers/result.new"
  sync -- "$answers/result.new"
  mv -- "$answers/result.new" "$answers/result"
}

# Refuses an upgrade before anything changed.
refuse() {
  answer refused "$1"
  shift
  fail "$* Nothing was changed."
}

# --------------------------------------------------------------------------------------------------
# The steps

# Puts the release's files in place of those of $directory. Each is replaced whole: this very script
# is one of them, and the shell that runs it keeps the one it started from.
install_files() {
  local file
  for file in "${readable[@]}"; do install -m 0644 -- "$1/$file" "$directory/$file"; done
  for file in "${executable[@]}"; do install -m 0755 -- "$1/$file" "$directory/$file"; done
  list_files
}

# What an installer or an upgrade wrote, to notice what somebody changed since.
list_files() {
  (cd -- "$directory" && sha256sum -- "${readable[@]}" "${executable[@]}") >"$directory/.release-files.new"
  chmod 0644 "$directory/.release-files.new"
  mv -- "$directory/.release-files.new" "$directory/.release-files"
}

keep_files() {
  local file
  install -d -m 0700 -- "$kept"
  for file in "${readable[@]}" "${executable[@]}" .release-files; do
    [[ ! -e $directory/$file ]] || cp -p -- "$directory/$file" "$kept/$file"
  done
  sync -- "$kept"
}

# The files as they were, and none that was not there.
restore_files() {
  local file
  for file in "${readable[@]}" "${executable[@]}" .release-files; do
    if [[ -f $kept/$file ]]; then
      cp -p -- "$kept/$file" "$directory/$file.back" && mv -- "$directory/$file.back" "$directory/$file"
    else
      rm -f -- "$directory/$file"
    fi
  done
}

# Caddy and the registry read a file mounted from here: they keep the one they started with until
# they are created again.
recreate_changed() {
  local pair file service
  for pair in Caddyfile:caddy registry.yml:registry; do
    file=${pair%%:*} service=${pair##*:}
    ! cmp -s -- "$kept/$file" "$directory/$file" || continue
    [[ $service != caddy || $single == 0 ]] || continue
    compose up -d --no-deps --force-recreate "$service" || return 1
  done
}

database_exists() { [[ $(psql --command="SELECT count(*) FROM pg_database WHERE datname = '$1'") == 1 ]]; }

# Sessions a stopped control plane left behind would keep its database from being copied or renamed.
end_sessions() {
  psql --command="SELECT count(pg_terminate_backend(pid, 10000)) FROM pg_stat_activity WHERE datname = 'shipkeep' AND pid <> pg_backend_pid()" >/dev/null
}

wait_for_postgres() {
  local deadline=$((SECONDS + 120))
  until psql --command='SELECT 1' >/dev/null 2>&1; do
    ((SECONDS < deadline)) || return 1
    sleep 2
  done
}

# Everything as it was before the upgrade. Each part can be done again after a run cut short.
roll_back() {
  local failed=shipkeep_failed_upgrade_${copy##*_}
  say "Going back to $(version_of "$from")..."
  compose stop --timeout 30 control-plane || true
  if [[ $phase != stopping ]]; then
    restore_files
    # With the files of before, PostgreSQL runs on the image it had.
    compose up -d postgres && wait_for_postgres || return 1
    # Both renames are one transaction: while the copy has its own name, they are still to do.
    if database_exists "$copy"; then
      end_sessions
      psql --single-transaction --command="ALTER DATABASE shipkeep RENAME TO $failed" \
        --command="ALTER DATABASE $copy RENAME TO shipkeep" >/dev/null || return 1
    fi
    psql --command="DROP DATABASE IF EXISTS $failed WITH (FORCE)" >/dev/null || return 1
  else
    wait_for_postgres || return 1
    psql --command="DROP DATABASE IF EXISTS $copy" >/dev/null || return 1
  fi
  timeout_compose up -d || return 1
  answers_with "$from" || return 1
  [[ $phase == stopping ]] || recreate_changed || return 1
}

# The new release did not work: goes back, and says both.
give_up() {
  local cause=$1
  shift
  printf 'shipkeep-upgrade: %s\n' "$*" >&2
  # For whoever reads the journal of this machine: why the new release failed.
  compose logs --no-log-prefix --tail 40 migrate control-plane >&2 || true
  if roll_back; then
    rm -f -- "$(state_file)"
    answer rolled_back "$cause"
    fail "The upgrade to $(version_of "$to") failed. $(version_of "$from") runs again, with everything it had."
  fi
  answer failed "$cause"
  fail "The upgrade to $(version_of "$to") failed, and going back did not finish. Run this again to finish: $again. Your data is in the database $copy or shipkeep, and the files of before are in $kept."
}

open_release() {
  write_state opening
  say "Opening $(version_of "$to")..."
  compose up -d || give_up start_failed 'The new release did not start.'
  answers_with "$to" || give_up start_failed 'The new release does not answer.'
  recreate_changed || say 'Caddy or the registry was not created again: run docker compose up -d --force-recreate.'
  rm -f -- "$(state_file)"
  answer succeeded ''
  say "Shipkeep runs $(version_of "$to"). The database of before is kept $keep_days days as $copy, and its files in $kept."
}

# $1 holds the files of the release, checked by the caller.
upgrade_to() {
  local bundle=$1 file state newest size room mount
  to=$(<"$bundle/image")
  [[ $to =~ ^${image_reference}$ ]] || refuse invalid_bundle 'The image file does not name a release by tag and digest.'
  for file in "${readable[@]}" "${executable[@]}"; do
    [[ -f $bundle/$file && ! -L $bundle/$file ]] || refuse invalid_bundle "The bundle has no $file."
  done
  # A bundle names its image in compose.yml: what starts is what was signed.
  grep -qFx -- "  image: $to" "$bundle/compose.yml" || refuse invalid_bundle 'compose.yml does not name the image of this release.'

  read_mode
  state=$(container_of control-plane) || refuse not_running 'The control plane is not running.'
  from=${state%% *}
  [[ $from =~ ^${image_reference}$ ]] || refuse not_running 'The control plane does not run a published release.'
  [[ $from != "$to" ]] || refuse same_release "Shipkeep already runs $(version_of "$to")."
  [[ $state == *' running healthy' ]] || refuse not_running 'The control plane does not answer: start it with docker compose up -d first.'
  if [[ -f $directory/.release-files ]] && ! changed=$(cd -- "$directory" && sha256sum --check --quiet .release-files 2>/dev/null); then
    [[ -z $id ]] || refuse files_changed "Some files of $directory were changed by hand: $(tr '\n' ' ' <<<"$changed")"
    say "Some files were changed by hand, and the ones of the release replace them: $(tr '\n' ' ' <<<"$changed")"
  fi

  # Another major of PostgreSQL does not read the files of this one.
  [[ $(postgres_major "$bundle/compose.yml") == "$(postgres_major "$directory/compose.yml")" ]] ||
    refuse postgres_major 'This release runs another major version of PostgreSQL, which needs its own procedure.'

  say "Downloading $(version_of "$to"), while $(version_of "$from") runs..."
  local -a files=(--file "$bundle/compose.yml")
  ((!single)) || files+=(--file "$bundle/compose.single-machine.yml")
  docker compose --project-directory "$directory" "${files[@]}" pull --quiet || refuse pull_failed 'The images could not be downloaded.'

  # An older release does not know the migrations this database has had.
  newest=$(compose exec -T postgres psql --username=shipkeep_admin --dbname=shipkeep --no-psqlrc --quiet --tuples-only --no-align \
    --command='SELECT max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL') || refuse not_running 'The database does not answer.'
  [[ $newest =~ ^[0-9]{14}_[a-z0-9_]{1,100}$ ]] || refuse not_running 'The database does not say which release it is at.'
  docker run --rm --network none --entrypoint ls "$to" prisma/migrations | grep -qFx -- "$newest" ||
    refuse older_release "$(version_of "$to") is older than the release that runs."

  size=$(psql --command="SELECT pg_database_size('shipkeep')") || refuse not_running 'The database does not answer.'
  mount=$(docker volume inspect --format '{{.Mountpoint}}' shipkeep_postgres-data) || refuse no_room 'The disk of the database cannot be found.'
  room=$(df --output=avail --block-size=1 -- "$mount" | tail -n 1) || refuse no_room 'The free space of the disk cannot be read.'
  ((room >= size + 1073741824)) || refuse no_room "The disk has no room for a copy of the database ($((size / 1048576)) MiB, and 1 GiB to spare)."

  copy=shipkeep_before_upgrade_$(date -u +%Y%m%d%H%M%S)
  kept=$directory/upgrades/${copy##*_}
  keep_files
  write_state stopping
  say 'Copying the database. The web interface is closed until the end of the upgrade; applications keep running.'
  compose stop --timeout 30 control-plane || give_up copy_failed 'The control plane did not stop.'
  end_sessions || give_up copy_failed 'The database could not be copied.'
  psql --command="CREATE DATABASE $copy TEMPLATE shipkeep OWNER shipkeep_admin STRATEGY file_copy" >/dev/null ||
    give_up copy_failed 'The database could not be copied.'
  write_state applying
  install_files "$bundle"
  say "Starting $(version_of "$to") on hold, to check it..."
  SHIPKEEP_HOLD=upgrade timeout_compose up -d control-plane || give_up migration_failed 'The new release did not start, or its migrations failed.'
  answers_with "$to" || give_up check_failed 'The new release does not answer.'
  open_release
}

# compose, with a bound on a migration that would never end.
timeout_compose() {
  local -a files=(--file "$directory/compose.yml")
  ((!single)) || files+=(--file "$directory/compose.single-machine.yml")
  timeout "$start_seconds" docker compose --project-directory "$directory" "${files[@]}" "$@"
}

postgres_major() { grep -oE '^    image: postgres:[0-9]+' "$1"; }

# The compose files the installation was started with, as Docker Compose recorded them.
read_mode() {
  local container labels
  single=0
  container=$(compose ps --all --quiet postgres) || refuse not_running 'Docker Compose does not answer.'
  [[ $container =~ ^[a-f0-9]+$ ]] || refuse not_running 'PostgreSQL is not running.'
  labels=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container")
  case $labels in
    "$directory/compose.yml") ;;
    "$directory/compose.yml,$directory/compose.single-machine.yml") single=1 ;;
    *) refuse other_files "This installation was started with other Compose files ($labels)." ;;
  esac
}

# Finishes what an earlier run left: an upgrade checked already is opened, any other is undone.
finish_earlier() {
  [[ -f $(state_file) ]] || return 0
  read_state
  say "An upgrade to $(version_of "$to") was cut short."
  if [[ $phase == opening ]]; then open_release; else give_up interrupted 'It had not been checked yet.'; fi
}

# Databases and files of before, once they are old.
remove_old_copies() {
  local name limit
  limit=$(date -u -d "-$keep_days days" +%Y%m%d%H%M%S)
  compose ps --quiet postgres >/dev/null 2>&1 || return 0
  while IFS= read -r name; do
    [[ $name =~ ^shipkeep_before_upgrade_([0-9]{14})$ && ${BASH_REMATCH[1]} < $limit ]] || continue
    psql --command="DROP DATABASE IF EXISTS $name" >/dev/null && say "Removed the database copy $name."
  done < <(psql --command="SELECT datname FROM pg_database WHERE datname LIKE 'shipkeep_before_upgrade_%'")
  for name in "$directory"/upgrades/[0-9]*; do
    [[ -d $name && ! -L $name && ${name##*/} =~ ^[0-9]{14}$ && ${name##*/} < $limit ]] || continue
    rm -rf -- "$name"
  done
}

# --------------------------------------------------------------------------------------------------
# A request of this machine's agent. Its folder is the agent's: nothing there is followed or trusted
# for its form, and the copy read is root's own.

# take NAME MAXIMUM_BYTES: copies a regular file of the agent's folder into $incoming.
take() {
  timeout 120 dd if="$asked/$1" of="$incoming/$1" iflag=nofollow,nonblock,count_bytes count="$(($2 + 1))" bs=64K status=none 2>/dev/null || return 1
  [[ -f $asked/$1 && ! -L $asked/$1 ]] && (($(stat -c %s -- "$incoming/$1") <= $2))
}

requested() {
  local key value version='' digest='' file
  [[ -e $asked/request || -L $asked/request ]] || return 0
  incoming=$directory/upgrades/incoming
  rm -rf -- "$incoming"
  install -d -m 0700 -- "$incoming"
  local taken=1
  take request 512 && take bundle.tar.gz 8388608 || taken=0
  # Whatever becomes of it, a request is read once: systemd would start this again as long as the
  # file is there.
  rm -f -- "$asked/request"
  ((taken)) || fail 'The request of the agent cannot be read.'
  while IFS='=' read -r key value; do
    case $key in
      id) id=$value ;;
      version) version=$value ;;
      sha256) digest=$value ;;
      *) fail 'The request of the agent cannot be read.' ;;
    esac
  done <"$incoming/request"
  [[ $id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ && $digest =~ ^[0-9a-f]{64}$ &&
    $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { id=''; fail 'The request of the agent cannot be read.'; }
  # The same bytes whose signature the agent checked.
  sha256sum --check --status <<<"$digest  $incoming/bundle.tar.gz" || refuse invalid_bundle 'The bundle changed since the agent checked it.'
  local -a names=(shipkeep-control-plane/image)
  for file in "${readable[@]}" "${executable[@]}"; do names+=("shipkeep-control-plane/$file"); done
  tar --extract --gzip --file "$incoming/bundle.tar.gz" --directory "$incoming" --no-same-owner --no-same-permissions -- "${names[@]}" ||
    refuse invalid_bundle 'The bundle does not hold the files of a release.'
  file=$incoming/shipkeep-control-plane/image
  [[ -f $file && ! -L $file && $(version_of "$(<"$file")") == "$version" ]] || refuse invalid_bundle 'The bundle is of another release.'
  upgrade_to "$incoming/shipkeep-control-plane"
  rm -rf -- "$incoming"
}

# --------------------------------------------------------------------------------------------------

upgrade_path() {
  printf '[Unit]\nDescription=Shipkeep: an upgrade of the control plane was asked for\n[Path]\nPathExists=%s/request\n[Install]\nWantedBy=multi-user.target\n' "$asked"
}
upgrade_service() {
  printf '[Unit]\nDescription=Shipkeep: upgrade the control plane, when asked\nRequires=docker.service\nAfter=docker.service\n[Service]\nType=oneshot\nWorkingDirectory=%s\nExecStart=%s/upgrade.sh --requested\nTimeoutStartSec=2h\n' "$directory" "$directory"
}
# After each boot too: an upgrade a power cut stopped is finished or undone then.
upgrade_timer() {
  printf '[Unit]\nDescription=Shipkeep: finish an interrupted upgrade, and remove old database copies\n[Timer]\nOnBootSec=1min\nOnCalendar=*-*-* 04:30:00 UTC\n[Install]\nWantedBy=timers.target\n'
}

enable() {
  local unit
  list_files
  install -d -m 0755 -- "$answers"
  if [[ ! -d $systemd ]]; then
    say 'No systemd here: upgrade by hand, with the upgrade.sh of each release bundle.'
    return 0
  fi
  for unit in path service timer; do
    "upgrade_$unit" >"$units/shipkeep-upgrade.$unit.new"
    chmod 0644 "$units/shipkeep-upgrade.$unit.new"
    mv -- "$units/shipkeep-upgrade.$unit.new" "$units/shipkeep-upgrade.$unit"
  done
  systemctl daemon-reload
  systemctl enable --quiet --now shipkeep-upgrade.path shipkeep-upgrade.timer
}

main() {
  local here mode=hand
  here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
  directory=/opt/shipkeep single=0 phase='' id='' from='' to='' copy='' kept='' changed='' incoming='' again=''
  while (($#)); do
    case $1 in
      --dir)
        (($# >= 2)) || fail 'Missing value for --dir.'
        directory=$2
        shift 2
        ;;
      --requested | --enable)
        mode=${1#--} directory=$here
        shift
        ;;
      *) fail 'Usage: upgrade.sh [--dir DIRECTORY] | --requested | --enable' ;;
    esac
  done
  [[ $EUID == 0 ]] || fail 'Run this as root.'
  [[ $directory =~ ^(/[A-Za-z0-9._-]+)+$ && -d $directory && ! -L $directory ]] || fail 'The directory of the installation is not a plain absolute path.'
  directory=$(cd -- "$directory" && pwd -P)
  [[ -f $directory/compose.yml && ! -L $directory/compose.yml && -f $directory/.env ]] || fail "$directory holds no Shipkeep control plane."
  again="$here/upgrade.sh --requested"
  [[ $mode != hand ]] || again="bash $here/upgrade.sh --dir $directory"
  clean_environment
  if [[ $mode == enable ]]; then
    enable
    return 0
  fi
  install -d -m 0700 -- "$directory/upgrades"
  exec 9>"$directory/upgrades/lock"
  # A run that was killed may leave a command behind for a moment, which still holds the lock.
  flock --timeout 60 9 || fail 'Another upgrade is running.'
  finish_earlier
  if [[ $mode == requested ]]; then
    requested
  else
    [[ $here != "$directory" && -f $here/image ]] || fail 'Run the upgrade.sh of an unpacked release bundle, not the one of the installation.'
    upgrade_to "$here"
    enable
  fi
  remove_old_copies
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
  exit
fi
