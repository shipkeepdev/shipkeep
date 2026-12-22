#!/usr/bin/env bash
# Upgrades the Shipkeep control plane, and puts everything back when the new release does not work
# (ADR 0028, section 3; docs/INSTALL.md, "Upgrade"). Run as root:
#
#   bash shipkeep-control-plane/upgrade.sh [--dir /opt/shipkeep]
#       by hand, from an unpacked and verified release bundle
#   shipkeep-upgrade --go-back [--dir /opt/shipkeep]
#       by hand, within 7 days: the release and the data of before the last upgrade, on a typed
#       confirmation
#   shipkeep-upgrade --requested --dir DIRECTORY
#       run by shipkeep-upgrade.service: the end of an upgrade that was cut short, then the one asked
#       by hand or by this machine's agent, if any, and the removal of copies older than 7 days
#   bash upgrade.sh --enable --dir DIRECTORY
#       sets up that service; the installer runs it, and every upgrade by hand
#
# shipkeep-upgrade is this script, as --enable puts it in /usr/local/libexec, apart from the files an
# upgrade replaces.
#
# What it does: downloads the images while everything runs; stops the control plane; copies its
# database inside PostgreSQL; starts the new release on hold, which checks itself and neither serves
# anyone nor sends anything to a server; then opens it. Until it opens, nothing new is written, so
# going back to the copy loses nothing. From then on, nothing is taken back by itself: people may have
# used the new release. Applications keep running the whole time.
set -Eeuo pipefail
umask 077

# What is said goes to a terminal that may be gone: that never stops an upgrade.
say() { printf '%s\n' "$*" || true; }
warn() { printf 'shipkeep-upgrade: %s\n' "$*" >&2 || true; }
fail() {
  warn "$*"
  exit 1
}

readable=(compose.yml compose.single-machine.yml Caddyfile registry.yml)
executable=(backup.sh registry-gc.sh watch.sh)
# Where this machine's agent leaves a request, and where it reads the answer.
asked=${SHIPKEEP_UPGRADE_ASKED:-/var/lib/shipkeep/control-plane}
answers=${SHIPKEEP_UPGRADE_ANSWERS:-/var/lib/shipkeep-upgrade}
program=${SHIPKEEP_UPGRADE_PROGRAM:-/usr/local/libexec/shipkeep-upgrade}
units=${SHIPKEEP_UPGRADE_UNITS:-/etc/systemd/system} systemd=${SHIPKEEP_UPGRADE_SYSTEMD:-/run/systemd/system}
keep_days=7
# How long the new release may take to migrate its database, then to answer, and how long a backup
# under way is waited for.
start_seconds=1800 healthy_seconds=${SHIPKEEP_UPGRADE_HEALTHY_SECONDS:-600} lock_seconds=${SHIPKEEP_UPGRADE_LOCK_SECONDS:-3600}

# Nothing of the caller's environment may stand in for a setting of .env, or change what Compose
# reads.
clean_environment() {
  unset -v "${!SHIPKEEP_@}" "${!COMPOSE_@}" "${!SMTP_@}" "${!POSTGRES_@}"
}

# Every command that can fail is checked where it runs: `set -e` does not act inside a function whose
# result is tested, and these are. $hold is `upgrade` while the new release is started to be checked, and
# empty at any other time, for the release of before too.
compose() {
  local -a files=(--file "$directory/compose.yml")
  ((!single)) || files+=(--file "$directory/compose.single-machine.yml")
  env "SHIPKEEP_HOLD=$hold" timeout "$start_seconds" docker compose --project-directory "$directory" "${files[@]}" "$@"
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

# Whether version $1 comes before version $2: a prerelease comes before its release.
older() {
  local first=$1 second=$2 core_first=${1%%-*} core_second=${2%%-*}
  [[ $first != "$second" ]] || return 1
  if [[ $core_first == "$core_second" ]]; then
    [[ $first == *-* ]] || return 1
    [[ $second == *-* ]] || return 0
  fi
  [[ $(printf '%s\n%s\n' "$first" "$second" | sort --version-sort | sed -n 1p) == "$first" ]]
}

# The one container of a service, those of `compose run` left out.
container_id() {
  local ids
  ids=$(docker ps --all --quiet --no-trunc --filter label=com.docker.compose.project=shipkeep \
    --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.oneoff=False) || return 1
  [[ $ids =~ ^[a-f0-9]+$ ]] || return 1
  printf '%s' "$ids"
}

# "<image> <status> <health> open|held" of the control plane.
control_plane() {
  local id
  id=$(container_id control-plane) || return 1
  docker inspect --format '{{$held := "open"}}{{range .Config.Env}}{{if eq . "SHIPKEEP_HOLD=upgrade"}}{{$held = "held"}}{{end}}{{end}}{{.Config.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{$held}}' "$id"
}

# Waits until the control plane of image $1 answers its health check, $2 being open or held. Its
# process listens only once its database, its keys and its agent gateway work.
answers_with() {
  local deadline=$((SECONDS + healthy_seconds)) state stopped=0
  while ((SECONDS < deadline)); do
    state=$(control_plane) || state=''
    [[ $state != "$1 running healthy $2" ]] || return 0
    # One that keeps stopping is not waited for until the end.
    if [[ $state == "$1 running "* ]]; then stopped=0; else stopped=$((stopped + 1)); fi
    ((stopped < 30)) || return 1
    sleep 2
  done
  return 1
}

# --------------------------------------------------------------------------------------------------
# What is under way, on disk before each step, so that a run cut short is finished by the next one.

# put SOURCE TARGET MODE, and put_text TARGET MODE from standard input: a file that is there whole or
# not at all, even after a power cut.
put() {
  install -m "$3" -- "$1" "${2:?}.new" && sync -- "$2.new" && mv -- "$2.new" "$2" && sync -- "${2%/*}"
}
put_text() {
  cat >"${1:?}.new" && chmod "$2" -- "$1.new" && sync -- "$1.new" && mv -- "$1.new" "$1" && sync -- "${1%/*}"
}

write_state() {
  printf 'phase=%s\nid=%s\nfrom=%s\nto=%s\ncopy=%s\nsingle=%s\nkept=%s\n' "$1" "$id" "$from" "$to" "$copy" "$single" "$kept" |
    put_text "$directory/upgrades/state" 0600 || return 1
  phase=$1
}
forget_state() { rm -f -- "${directory:?}/upgrades/state"; }

# Reads the state file $1, or fails without a word of what it holds.
read_state() {
  local key value
  phase='' id='' from='' to='' copy='' kept='' single=0
  while IFS='=' read -r key value; do
    case $key in
      phase | id | from | to | copy | kept | single) printf -v "$key" '%s' "$value" ;;
      *) return 1 ;;
    esac
  done <"$1"
  [[ $phase =~ ^(stopping|applying|opening)$ && $id =~ ^([0-9a-f-]{36})?$ && $from =~ ^${image_reference}$ &&
    $to =~ ^${image_reference}$ && $copy =~ ^shipkeep_before_upgrade_[0-9]{14}$ && $single =~ ^[01]$ &&
    $kept == "$directory/upgrades/${copy##*_}" && -d $kept && ! -L $kept ]]
}

# Tells whoever asked how it ended: $1 is succeeded, refused, rolled_back or failed, and $2 a cause.
answer() {
  [[ -n $id ]] || return 0
  if ! install -d -m 0755 -- "$answers" || ! printf 'id=%s\nstate=%s\ncause=%s\n' "$id" "$1" "$2" | put_text "$answers/result" 0644; then
    warn "The answer could not be written to $answers."
  fi
}
answered() { [[ -f $answers/result ]] && grep -qFx -- "id=$1" "$answers/result"; }

# Refuses an upgrade before anything changed.
refuse() {
  answer refused "$1"
  shift
  fail "$* Nothing was changed."
}

# --------------------------------------------------------------------------------------------------
# The steps

# Puts the release's files in place of those of $directory.
install_files() {
  local file
  for file in "${readable[@]}"; do put "$1/$file" "$directory/$file" 0644 || return 1; done
  for file in "${executable[@]}"; do put "$1/$file" "$directory/$file" 0755 || return 1; done
  list_files
}

# What an installer or an upgrade wrote, to notice what somebody changed since.
list_files() {
  (cd -- "$directory" && sha256sum -- "${readable[@]}" "${executable[@]}") | put_text "$directory/.release-files" 0644
}

# The files as they are, for the way back.
keep_files() {
  local file
  install -d -m 0700 -- "$kept" || return 1
  for file in "${readable[@]}" "${executable[@]}" .release-files; do
    [[ -e $directory/$file ]] || continue
    put "$directory/$file" "$kept/$file" "$(stat -c %a -- "$directory/$file")" || return 1
  done
}

# The files as they were, and none that was not there. All of them, or it did not happen: what follows
# relies on it.
restore_files() {
  local file
  [[ -f $kept/compose.yml ]] || return 1
  for file in "${readable[@]}" "${executable[@]}" .release-files; do
    if [[ -f $kept/$file ]]; then
      put "$kept/$file" "$directory/$file" "$(stat -c %a -- "$kept/$file")" || return 1
      cmp -s -- "$kept/$file" "$directory/$file" || return 1
    else
      rm -f -- "${directory:?}/${file:?}" || return 1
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

# Prints 1 when the database exists and 0 when it does not; fails when nobody can tell.
database_exists() {
  local count
  count=$(psql --command="SELECT count(*) FROM pg_database WHERE datname = '$1'") || return 1
  [[ $count =~ ^[01]$ ]] || return 1
  printf '%s' "$count"
}

# Sessions a stopped control plane left behind would keep its database from being copied or renamed.
end_sessions() {
  psql --command="SELECT count(pg_terminate_backend(pid, 10000)) FROM pg_stat_activity WHERE datname = 'shipkeep' AND pid <> pg_backend_pid()" >/dev/null
}

# Nothing writes to the database any more, a migration that was cut off included.
stop_writers() {
  local state
  compose stop --timeout 30 control-plane migrate database-role || return 1
  state=$(control_plane) || return 0
  [[ $state != *' running '* ]]
}

wait_for_postgres() {
  local deadline=$((SECONDS + 120))
  until psql --command='SELECT 1' >/dev/null 2>&1; do
    ((SECONDS < deadline)) || return 1
    sleep 2
  done
}

# The copy takes the name of the database again. What the new release made of it is set aside, and
# kept as long as a copy: nothing is dropped here.
swap_back() {
  local copied live aside=shipkeep_failed_upgrade_${copy##*_} set_aside
  copied=$(database_exists "$copy") || return 1
  live=$(database_exists shipkeep) || return 1
  set_aside=$(database_exists "$aside") || return 1
  case $copied$live$set_aside in
    110)
      end_sessions || return 1
      # Both renames are one transaction: while the copy has its own name, they are still to do.
      psql --single-transaction --command="ALTER DATABASE shipkeep RENAME TO $aside" \
        --command="ALTER DATABASE $copy RENAME TO shipkeep" >/dev/null || return 1
      ;;
    011) ;; # an earlier run did it
    *) return 1 ;;
  esac
}

# Everything as it was before the upgrade: 0 once the release of before answers, with its own files and
# its own data. Each part can be done again after a run cut short, and the next one begins only once it
# is done.
roll_back() {
  say "Going back to $(version_of "$from")..."
  stop_writers || return 1
  if [[ $phase != stopping ]]; then
    restore_files || return 1
    # With the files of before, PostgreSQL runs on the image it had.
    compose up -d postgres || return 1
    wait_for_postgres || return 1
    swap_back || return 1
  fi
  compose up -d || return 1
  answers_with "$from" open || return 1
  [[ $phase == stopping ]] || recreate_changed ||
    warn 'Caddy or the registry was not created again: run docker compose up -d --force-recreate.'
}

# The new release did not work, and nobody used it: goes back. 1 when that did not finish.
go_back() {
  local cause=$1
  shift
  under_way=0 hold=''
  warn "$*"
  # For whoever reads the journal of this machine: why the new release failed.
  compose logs --no-log-prefix --tail 40 migrate control-plane >&2 || true
  if roll_back; then
    forget_state
    answer rolled_back "$cause"
    warn "The upgrade to $(version_of "$to") failed. $(version_of "$from") runs again, with everything it had."
    return 0
  fi
  answer failed "$cause"
  warn "The upgrade to $(version_of "$to") failed, and going back did not finish. It is tried again a minute after each boot, and by this command: systemctl start shipkeep-upgrade. The data of before is in the database $copy, or in shipkeep once it has its name back; the files of before are in $kept."
  return 1
}
give_up() {
  go_back "$@" || true
  exit 1
}

# An end nobody planned, in the middle of an upgrade: a signal, or a command that should not fail.
leave() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM
  if ((under_way)); then go_back interrupted 'The upgrade was stopped.' || true; fi
  exit "$status"
}

# The new release was checked, and opens. Whatever happens from here, nothing is taken back by itself:
# as soon as it is open, people and servers write to it.
open_release() {
  local attempt
  write_state opening || give_up interrupted 'The progress of the upgrade could not be written.'
  under_way=0 hold=''
  say "Opening $(version_of "$to")..."
  for attempt in 1 2 3; do
    compose up -d || warn "Docker Compose did not start every container (attempt $attempt of 3)."
    ! answers_with "$to" open || break
    if ((attempt == 3)); then
      compose logs --no-log-prefix --tail 40 control-plane >&2 || true
      answer failed start_failed
      warn "$(version_of "$to") was checked, then did not open. It is started again a minute after each boot, and by this command: systemctl start shipkeep-upgrade. Nothing is taken back by itself, since it may have been used. To go back to $(version_of "$from") and its data, setting aside what was written since: $program --go-back --dir $directory"
      return 1
    fi
  done
  recreate_changed || warn 'Caddy or the registry was not created again: run docker compose up -d --force-recreate.'
  # What --go-back needs, beside the files of before.
  put "$directory/upgrades/state" "$kept/upgrade" 0600 || warn 'Going back later will not be possible: its notes could not be written.'
  forget_state
  answer succeeded ''
  say "Shipkeep runs $(version_of "$to"). For $keep_days days, $program --go-back --dir $directory puts back $(version_of "$from") with its data of before."
}

postgres_major() { grep -oE '^    image: postgres:[0-9]+' "$1"; }

# $1 holds the files of the release.
upgrade_to() {
  local bundle=$1 file state newest known size room mount changed=''
  to=$(<"$bundle/image") || refuse invalid_bundle 'The bundle names no image.'
  [[ $to =~ ^${image_reference}$ ]] || refuse invalid_bundle 'The image file does not name a release by tag and digest.'
  for file in "${readable[@]}" "${executable[@]}"; do
    [[ -f $bundle/$file && ! -L $bundle/$file ]] || refuse invalid_bundle "The bundle has no $file."
  done
  # A bundle names its image in compose.yml: what starts is what was signed.
  grep -qFx -- "  image: $to" "$bundle/compose.yml" || refuse invalid_bundle 'compose.yml does not name the image of this release.'

  read_mode
  state=$(control_plane) || refuse not_running 'The control plane is not running.'
  from=${state%% *}
  [[ $from =~ ^${image_reference}$ ]] || refuse not_running 'The control plane does not run a published release.'
  if [[ $from == "$to" ]]; then
    # The run that finished an upgrade cut short was asked for this very release.
    if ((opened)); then
      answer succeeded ''
      return 0
    fi
    refuse same_release "Shipkeep already runs $(version_of "$to")."
  fi
  [[ $state == *' running healthy open' ]] || refuse not_running 'The control plane does not answer: start it with docker compose up -d first.'
  ! older "$(version_of "$to")" "$(version_of "$from")" || refuse older_release "$(version_of "$to") is older than $(version_of "$from"), which runs."
  if [[ -f $directory/.release-files ]] && ! changed=$(cd -- "$directory" && sha256sum --check --quiet .release-files 2>/dev/null); then
    changed=$(tr '\n' ' ' <<<"$changed")
    ((by_hand)) || refuse files_changed "Some files of $directory were changed by hand: $changed"
    say "Some files were changed by hand, and the ones of the release replace them: $changed"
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
    --command='SELECT max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL' </dev/null) || refuse not_running 'The database does not answer.'
  [[ $newest =~ ^[0-9]{14}_[a-z0-9_]{1,100}$ ]] || refuse not_running 'The database does not say which release it is at.'
  known=$(docker run --rm --network none --entrypoint ls "$to" prisma/migrations) || refuse invalid_bundle 'The image of the release does not start.'
  [[ $'\n'$known$'\n' == *$'\n'"$newest"$'\n'* ]] || refuse older_release "$(version_of "$to") does not know this database: it is older than the release that runs."

  size=$(psql --command="SELECT pg_database_size('shipkeep')") || refuse not_running 'The database does not answer.'
  mount=$(docker volume inspect --format '{{.Mountpoint}}' shipkeep_postgres-data) || refuse no_room 'The disk of the database cannot be found.'
  room=$(df --output=avail --block-size=1 -- "$mount" | tail -n 1) || refuse no_room 'The free space of the disk cannot be read.'
  [[ $size =~ ^[0-9]+$ && $room =~ ^\ *[0-9]+$ ]] || refuse no_room 'The free space of the disk cannot be read.'
  ((room >= size + 1073741824)) || refuse no_room "The disk has no room for a copy of the database ($((size / 1048576)) MiB, and 1 GiB to spare)."

  copy=shipkeep_before_upgrade_$(date -u +%Y%m%d%H%M%S)
  kept=$directory/upgrades/${copy##*_}
  keep_files || refuse no_room "The files of $directory could not be kept."
  write_state stopping || refuse no_room 'The progress of the upgrade could not be written.'
  under_way=1
  say 'Copying the database. The web interface is closed until the end of the upgrade; applications keep running.'
  stop_writers || give_up copy_failed 'The control plane did not stop.'
  end_sessions || give_up copy_failed 'The database could not be copied.'
  psql --command="CREATE DATABASE $copy TEMPLATE shipkeep OWNER shipkeep_admin STRATEGY file_copy" >/dev/null ||
    give_up copy_failed 'The database could not be copied.'
  write_state applying || give_up copy_failed 'The progress of the upgrade could not be written.'
  install_files "$bundle" || give_up copy_failed 'The files of the release could not be written.'
  say "Starting $(version_of "$to") on hold, to check it..."
  hold=upgrade
  compose up -d control-plane || give_up migration_failed 'The new release did not start, or its migrations failed.'
  answers_with "$to" held || give_up check_failed 'The new release does not answer.'
  open_release || exit 1
}

# The compose files the installation was started with, as Docker Compose recorded them.
read_mode() {
  local container labels
  single=0
  container=$(container_id postgres) || refuse not_running 'PostgreSQL is not running.'
  labels=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container") || refuse not_running 'Docker does not answer.'
  case $labels in
    "$directory/compose.yml") ;;
    "$directory/compose.yml,$directory/compose.single-machine.yml") single=1 ;;
    *) refuse other_files "This installation was started with other Compose files ($labels)." ;;
  esac
}

# Finishes what an earlier run left: an upgrade checked already is opened, any other is undone.
finish_earlier() {
  [[ -e $directory/upgrades/state || -L $directory/upgrades/state ]] || return 0
  read_state "$directory/upgrades/state" || fail "$directory/upgrades/state cannot be read: an upgrade was cut short, and nothing is changed without it."
  say "An upgrade to $(version_of "$to") was cut short."
  if [[ $phase == opening ]]; then
    open_release || exit 1
    opened=1
  else
    go_back interrupted 'It had not been checked yet.' || exit 1
  fi
}

# Databases and files of before, once they are old.
remove_old_copies() {
  local name limit
  limit=$(date -u -d "-$keep_days days" +%Y%m%d%H%M%S)
  container_id postgres >/dev/null || return 0
  while IFS= read -r name; do
    [[ $name =~ ^shipkeep_(before|failed)_upgrade_([0-9]{14})$ && ${BASH_REMATCH[2]} < $limit ]] || continue
    ! psql --command="DROP DATABASE IF EXISTS $name" >/dev/null || say "Removed the database copy $name."
  done < <(psql --command="SELECT datname FROM pg_database WHERE datname LIKE 'shipkeep_%_upgrade_%'")
  for name in "$directory"/upgrades/[0-9]*; do
    [[ -d $name && ! -L $name && ${name##*/} =~ ^[0-9]{14}$ && ${name##*/} < $limit ]] || continue
    rm -rf -- "${directory:?}/upgrades/${name##*/}"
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

requested_by_agent() {
  local key value version='' digest='' file taken=1 incoming=$directory/upgrades/incoming
  [[ -e $asked/request || -L $asked/request ]] || return 0
  rm -rf -- "${directory:?}/upgrades/incoming"
  install -d -m 0700 -- "$incoming"
  if ! take request 512 || ! take bundle.tar.gz 8388608; then taken=0; fi
  # Whatever becomes of it, a request is read once: systemd would start this again as long as the
  # file is there.
  rm -f -- "${asked:?}/request"
  ((taken)) || fail 'The request of the agent cannot be read.'
  by_hand=0 id='' from='' to='' copy='' kept='' phase=''
  while IFS='=' read -r key value; do
    case $key in
      id) id=$value ;;
      version) version=$value ;;
      sha256) digest=$value ;;
      *)
        id=''
        fail 'The request of the agent cannot be read.'
        ;;
    esac
  done <"$incoming/request"
  if ! [[ $id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ && $digest =~ ^[0-9a-f]{64}$ &&
    $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    id=''
    fail 'The request of the agent cannot be read.'
  fi
  # An agent that restarted asks again for what it asked already: the answer stands.
  if answered "$id"; then
    say 'This upgrade was asked already, and has its answer.'
    return 0
  fi
  # The same bytes whose signature the agent checked.
  sha256sum --check --status <<<"$digest  $incoming/bundle.tar.gz" || refuse invalid_bundle 'The bundle changed since the agent checked it.'
  local -a names=(shipkeep-control-plane/image)
  for file in "${readable[@]}" "${executable[@]}"; do names+=("shipkeep-control-plane/$file"); done
  tar --extract --gzip --file "$incoming/bundle.tar.gz" --directory "$incoming" --no-same-owner --no-same-permissions -- "${names[@]}" ||
    refuse invalid_bundle 'The bundle does not hold the files of a release.'
  file=$incoming/shipkeep-control-plane/image
  [[ -f $file && ! -L $file && $(version_of "$(<"$file")") == "$version" ]] || refuse invalid_bundle 'The bundle is of another release.'
  upgrade_to "$incoming/shipkeep-control-plane"
  rm -rf -- "${directory:?}/upgrades/incoming"
}

# What upgrade.sh of a bundle left for the service, in root's own folder.
requested_by_hand() {
  local taken=$directory/upgrades/taken
  [[ -d $directory/upgrades/by-hand ]] || return 0
  rm -rf -- "${directory:?}/upgrades/taken"
  mv -- "$directory/upgrades/by-hand" "$taken"
  by_hand=1 from='' to='' copy='' kept='' phase=''
  id=$(<"$taken/id")
  upgrade_to "$taken"
  rm -rf -- "${directory:?}/upgrades/taken"
}

# --------------------------------------------------------------------------------------------------

upgrade_path() {
  printf '[Unit]\nDescription=Shipkeep: an upgrade of the control plane was asked for\n[Path]\nPathExists=%s/request\n[Install]\nWantedBy=multi-user.target\n' "$asked"
}
# A run that a signal stops (the out-of-memory killer, a stray kill) is started again a minute later,
# and finishes or undoes what it was doing, as after a power cut: the control plane is not left closed
# until someone acts. An exit, even a failed one, is not abnormal: a refused or undone upgrade is not
# tried again. systemd 244 or later accepts this for a oneshot service; older ones keep the timer.
upgrade_service() {
  printf '[Unit]\nDescription=Shipkeep: upgrade the control plane, when asked\nRequires=docker.service\nAfter=docker.service\nStartLimitIntervalSec=1h\nStartLimitBurst=10\n[Service]\nType=oneshot\nExecStart=%s --requested --dir %s\nTimeoutStartSec=4h\nTimeoutStopSec=15min\n' "$program" "$directory"
  (($(systemd_version) >= 244)) || return 0
  printf 'Restart=on-abnormal\nRestartSec=1min\n'
}
# The version of systemd, as a number; 0 when it cannot be read.
systemd_version() {
  local version
  version=$(systemctl --version 2>/dev/null | awk 'NR == 1 && $2 ~ /^[0-9]+$/ { print $2 }')
  printf '%s\n' "${version:-0}"
}
# After each boot too: an upgrade a power cut stopped is finished or undone then.
upgrade_timer() {
  printf '[Unit]\nDescription=Shipkeep: finish an interrupted upgrade, and remove old database copies\n[Timer]\nOnBootSec=1min\nOnCalendar=*-*-* 04:30:00 UTC\n[Install]\nWantedBy=timers.target\n'
}

enable() {
  local unit
  install -d -m 0755 -- "$answers" "${program%/*}"
  put "$here/${BASH_SOURCE[0]##*/}" "$program" 0755 || fail "Cannot write $program."
  if [[ ! -d $systemd ]]; then
    say 'No systemd here: upgrade by hand, with the upgrade.sh of each release bundle.'
    return 0
  fi
  for unit in path service timer; do
    "upgrade_$unit" | put_text "$units/shipkeep-upgrade.$unit" 0644 || fail "Cannot write shipkeep-upgrade.$unit."
  done
  systemctl daemon-reload
  systemctl enable --quiet --now shipkeep-upgrade.path shipkeep-upgrade.timer
}

# By hand, the service upgrades: it goes on when the terminal closes, and finishes after a power cut.
hand_over() {
  local staged=$directory/upgrades/by-hand file following request attempt
  request=$(</proc/sys/kernel/random/uuid)
  rm -rf -- "${directory:?}/upgrades/by-hand" "${directory:?}/upgrades/by-hand.new"
  install -d -m 0700 -- "$staged.new"
  for file in image "${readable[@]}" "${executable[@]}"; do
    [[ -f $here/$file && ! -L $here/$file ]] || fail "The bundle has no $file. Nothing was changed."
    put "$here/$file" "$staged.new/$file" 0600
  done
  printf '%s\n' "$request" | put_text "$staged.new/id" 0600
  mv -- "$staged.new" "$staged"
  journalctl --unit shipkeep-upgrade.service --follow --since now --output cat &
  following=$!
  # The first start may only join a run under way, which takes no new request: the next one does.
  for attempt in 1 2 3; do
    systemctl start shipkeep-upgrade.service || true
    [[ -d $staged ]] || break
    sleep "$attempt"
  done
  sleep 1
  kill "$following" 2>/dev/null || true
  wait "$following" 2>/dev/null || true
  # Nobody took it: it must not be found by the timer, one night, when nobody expects it.
  if [[ -d $staged ]]; then
    rm -rf -- "${directory:?}/upgrades/by-hand"
    return 1
  fi
  answered "$request" && grep -qFx state=succeeded "$answers/result"
}

# The release and the data of before the last upgrade. What was written since is set aside, so it asks.
put_back() {
  local folder newest='' typed='' made
  if [[ -e $directory/upgrades/state ]]; then
    read_state "$directory/upgrades/state" || fail "$directory/upgrades/state cannot be read."
  else
    for folder in "$directory"/upgrades/[0-9]*; do [[ ! -f $folder/upgrade ]] || newest=$folder; done
    [[ -n $newest ]] || fail 'There is no upgrade to go back from.'
    read_state "$newest/upgrade" || fail "$newest/upgrade cannot be read."
  fi
  id='' made=${copy##*_}
  [[ $(database_exists "$copy") == 1 ]] || fail "The copy $copy is not there: nothing can be put back."
  say "This puts back $(version_of "$from"), with its data of ${made:0:4}-${made:4:2}-${made:6:2} ${made:8:2}:${made:10:2} UTC. What was written since is set aside for $keep_days days, in the database shipkeep_failed_upgrade_$made."
  printf 'Type go back to continue: ' >&2
  IFS= read -r typed || typed=''
  [[ $typed == 'go back' ]] || fail 'Nothing was changed.'
  write_state applying || fail 'The progress could not be written. Nothing was changed.'
  roll_back || fail "Going back did not finish: systemctl start shipkeep-upgrade tries again. The data of before is in the database $copy, or in shipkeep once it has its name back."
  forget_state
  rm -f -- "${kept:?}/upgrade"
  say "Shipkeep runs $(version_of "$from") again."
}

main() {
  local mode=hand
  here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
  directory=/opt/shipkeep single=0 phase='' id='' from='' to='' copy='' kept=''
  by_hand=0 opened=0 under_way=0 hold=''
  while (($#)); do
    case $1 in
      --dir)
        (($# >= 2)) || fail 'Missing value for --dir.'
        directory=$2
        shift 2
        ;;
      --requested | --enable | --go-back)
        mode=${1#--}
        shift
        ;;
      *) fail 'Usage: upgrade.sh [--dir DIRECTORY] | --go-back [--dir DIRECTORY] | --requested --dir DIRECTORY | --enable --dir DIRECTORY' ;;
    esac
  done
  [[ $EUID == 0 ]] || fail 'Run this as root.'
  [[ $directory =~ ^(/[A-Za-z0-9._-]+)+$ && -d $directory && ! -L $directory ]] || fail 'The directory of the installation is not a plain absolute path.'
  directory=$(cd -- "$directory" && pwd -P)
  [[ -f $directory/compose.yml && ! -L $directory/compose.yml && -f $directory/.env ]] || fail "$directory holds no Shipkeep control plane."
  clean_environment
  if [[ $mode == enable ]]; then
    list_files || fail "Cannot write in $directory."
    enable
    return 0
  fi
  install -d -m 0700 -- "$directory/upgrades"
  if [[ $mode == hand ]]; then
    [[ -f $here/image ]] || fail 'Run the upgrade.sh of an unpacked release bundle.'
    # First of all: what finishes an upgrade that is cut short.
    enable
    if [[ -d $systemd ]]; then
      hand_over || fail 'The upgrade did not succeed: see above, and journalctl -u shipkeep-upgrade.'
      return 0
    fi
    by_hand=1
  fi
  # A terminal that closes does not stop an upgrade half-way; anything else goes back first.
  trap '' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap leave EXIT
  # backup.sh and registry-gc.sh hold it too, shared: never at the same time as an upgrade. A run that
  # was killed may leave a command behind for a moment, which still holds it.
  exec 9>>"$directory/upgrades/lock"
  flock --timeout "$lock_seconds" 9 || fail 'A backup or another upgrade is running. Nothing was changed.'
  if [[ $mode == go-back ]]; then
    read_mode
    put_back
    return 0
  fi
  finish_earlier
  if [[ $mode == requested ]]; then
    requested_by_hand
    requested_by_agent
  else
    upgrade_to "$here"
  fi
  remove_old_copies
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
  exit
fi
