#!/usr/bin/env bash
# Removes from the installation's registry the manifests no tag names any more, since the control
# plane's retention removes tags, and their layers (ADR 0030): Distribution's garbage collection,
# run while the registry is read-only, so that no push lands while it decides what is unused.
# Pulls go on meanwhile; a push fails, as the build that makes it does. Run as root, from the directory of compose.yml (/opt/shipkeep): the
# shipkeep-registry-gc timer runs it every day at 03:30 UTC, an hour after retention.
set -Eeuo pipefail
umask 077

fail() {
  printf 'shipkeep-registry-gc: %s\n' "$*" >&2
  exit 1
}

directory=$(pwd -P)
[[ -f $directory/compose.yml && ! -L $directory/compose.yml ]] || fail 'Run this from the directory of compose.yml.'

# Never while an upgrade replaces the database and these files (ADR 0028, section 3), nor the other way
# round: upgrade.sh holds this lock alone, and what only uses the installation shares it.
if [[ -d $directory/upgrades ]]; then
  exec 8>>"$directory/upgrades/lock"
  flock --shared --timeout 7200 8 || fail 'An upgrade of the control plane is still running. Try again once it has ended.'
fi

# The compose files the installation was started with, as Docker Compose recorded them on the
# registry's container: on a single machine (ADR 0021) the override is one of them.
files=()
container=$(docker compose --file compose.yml ps --quiet registry) || fail 'Docker Compose does not answer.'
[[ -n $container ]] || fail 'The registry is not running: start the control plane with docker compose up -d first.'
labels=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container")
IFS=, read -r -a paths <<<"$labels"
for path in "${paths[@]}"; do
  [[ $path == "$directory"/* && -f $path && ! -L $path ]] || fail "Unexpected compose file: $path"
  files+=(--file "$path")
done
((${#files[@]})) || fail 'Cannot tell which compose files started this installation.'
compose() {
  docker compose "${files[@]}" "$@"
}

# One collection at a time: another one would make the registry writable while this one collects.
# The lock is held until this script exits, after the registry is writable again.
exec 9>"$directory/registry-gc.lock"
flock --nonblock 9 || fail 'Another collection is running.'

# A registry nothing was pushed to yet has nothing to collect, and Distribution refuses to mark one
# without repositories: say so and change nothing.
repositories=/var/lib/registry/docker/registry/v2/repositories
pushed=$(compose exec -T registry find /var/lib/registry -maxdepth 4 -path "$repositories" -type d) ||
  fail 'Cannot look into the registry: is it running?'
if [[ -z $pushed ]]; then
  printf 'shipkeep-registry-gc: nothing was pushed to the registry yet, so there is nothing to collect.\n'
  exit 0
fi

# Whatever happens, the registry takes pushes again, and a failure to make it writable fails the run.
restore() {
  local status=$?
  if ! SHIPKEEP_REGISTRY_READ_ONLY=false compose up -d --no-deps registry >/dev/null 2>&1; then
    printf 'shipkeep-registry-gc: the registry could not be made writable again: run docker compose up -d registry.\n' >&2
    exit 1
  fi
  exit "$status"
}
# Bash runs it on a signal too, as systemctl stop sends one.
trap restore EXIT
SHIPKEEP_REGISTRY_READ_ONLY=true compose up -d --no-deps registry >/dev/null
compose run --rm --no-deps -T --entrypoint registry registry \
  garbage-collect --delete-untagged /etc/distribution/config.yml
