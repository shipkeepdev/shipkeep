#!/usr/bin/env bash
# Instance backup of the Shipkeep control plane (ADR 0026, docs/INSTALL.md, "Back up and restore").
# Run it as root, from the directory of compose.yml (/opt/shipkeep):
#
#   ./backup.sh keygen IDENTITY_FILE            once: a key pair; keep IDENTITY_FILE off this server
#   ./backup.sh create ARCHIVE                  the database and the key-encryption key, encrypted,
#                                               to ARCHIVE with the time and a random part added
#   ./backup.sh create --s3                     the same, straight to the S3 destination of .env
#   ./backup.sh list | check                    the archives in that destination | test its settings
#   ./backup.sh restore ARCHIVE IDENTITY_FILE   into a fresh installation, same version or later;
#                                               ARCHIVE is a file, or s3:NAME from the destination
#
# The database never touches the disk in clear: pg_dump and pg_restore run in the postgres
# container, and their output goes through the control plane image's `backup` commands in a pipe.
set -Eeuo pipefail
umask 077

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

# The file being written, removed on any exit until it is renamed into place: an interrupted
# keygen must not leave the identity on this server. So is the directory an archive fetched from
# S3 waits in. A signal becomes an exit, which runs the trap.
partial='' work=''
trap '[[ -z $partial ]] || rm -f -- "$partial"; [[ -z $work ]] || rm -rf -- "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
  fail 'Usage: ./backup.sh keygen IDENTITY_FILE | create ARCHIVE | create --s3 | list | check | restore ARCHIVE|s3:NAME IDENTITY_FILE [--replace-this-installation]'
}

directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cd -- "$directory"
[[ -f compose.yml ]] || fail "Run this script from the directory of compose.yml: $directory has none."
command -v docker >/dev/null || fail 'Docker is not installed here.'

# The compose files the installation was started with, as Docker Compose recorded them on its
# containers: on a single machine (ADR 0021) the override is one of them, and `up` must keep it.
files=()
read_compose_files() {
  local container labels path
  container=$(docker compose --file compose.yml ps --quiet postgres) || fail 'Docker Compose does not answer.'
  [[ -n $container ]] || fail 'PostgreSQL is not running: start the control plane with docker compose up -d first.'
  labels=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container")
  IFS=, read -r -a paths <<<"$labels"
  for path in "${paths[@]}"; do
    [[ $path == "$directory"/* && -f $path && ! -L $path ]] || fail "Unexpected compose file: $path"
    files+=(--file "$path")
  done
  ((${#files[@]})) || fail 'Cannot tell which compose files started this installation.'
}

compose() {
  docker compose "${files[@]}" "$@"
}

# psql DATABASE ARGUMENTS..., in the PostgreSQL container, stopping at the first error.
psql() {
  local database=$1
  shift
  compose exec -T postgres psql --username=shipkeep_admin --dbname="$database" --no-psqlrc \
    --set=ON_ERROR_STOP=1 --quiet "$@"
}

# An archive's name, which its manifest binds (#439): what create names it, and what restore asks
# for. The same rule as backup.js's.
archive_name() {
  [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.age$ ]] ||
    fail "$2 Name it with letters, digits, dots, dashes and underscores, ending in .age."
}

# Writes to a new file next to the target, then renames it: never a part of one under the name.
fresh() {
  [[ -n $1 ]] || usage
  [[ ! -e $1 && ! -L $1 ]] || fail "$1 exists: choose another name."
  [[ ! -e $1.partial && ! -L $1.partial ]] || fail "$1.partial exists: an earlier run was stopped. Delete it first."
  partial=$1.partial
}

case ${1:-} in
  keygen)
    (($# == 2)) || usage
    fresh "$2"
    read_compose_files
    compose run --rm -T backup keygen >"$partial" || fail 'The key pair was not created.'
    mv -- "$partial" "$2"
    partial=''
    printf 'Identity written to %s. Copy it off this server, then delete it here: restoring needs it.\n' "$2" >&2
    ;;
  create)
    (($# == 2)) || usage
    read_compose_files
    dump() {
      compose exec -T postgres pg_dump --username=shipkeep_admin --dbname=shipkeep --format=custom
    }
    # The archive's manifest names the migration the dumped database is at, which a restore checks
    # the restored database against (#568). It can be older than the image's newest: the backup
    # an upgrade takes runs from the new image, before its migrations.
    migration=$(psql shipkeep --tuples-only --no-align --command='SELECT max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL') ||
      fail 'Cannot read the migration the database is at; nothing was written.'
    create() {
      compose run --rm -T --env SHIPKEEP_DATABASE_MIGRATION="$migration" backup create "$1"
    }
    # An archive's name tells it apart from the others, which is all a restore can check (#439), so
    # no name is ever used twice: each gets the time and a random part (#580). The random part keeps
    # two installations that share a bucket, or a folder, from ever choosing the same name.
    stamp=$(date -u +%Y%m%d-%H%M%S)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
    [[ $stamp =~ ^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$ ]] || fail 'Cannot read the time or random bytes; nothing was written.'
    if [[ $2 == --s3 ]]; then
      # Straight to the storage: the archive is never a file on this server.
      name=shipkeep-$stamp.age
      set +e
      dump | create "$name" | compose run --rm -T backup-transfer upload "$name"
      status=("${PIPESTATUS[@]}")
      set -e
      if [[ ${status[*]} != '0 0 0' ]]; then
        # An upload that succeeded while the dump or its encryption failed stored an incomplete
        # archive of this run: it is deleted. A refused or failed upload stored nothing of this run,
        # and an object of that name, if any, is someone else's: it is never touched.
        if [[ ${status[2]} == 0 ]]; then
          compose run --rm -T backup-transfer discard "$name" >/dev/null 2>&1 ||
            printf 'Delete %s from the storage: it is incomplete.\n' "$name" >&2
        fi
        fail 'The backup was not stored.'
      fi
      printf 'Backup stored as %s.\n' "$name" >&2
    else
      # The file given, with the time and the random part before .age: a rotation such as
      # daily-Mon.age writes daily-Mon-20261201-030000-3f9a1c2e.age, never the name of an earlier
      # archive. The name given is checked first, then the one written. Without a command
      # substitution, which would drop a trailing line break from the name.
      name=${2##*/}
      archive_name "$name" 'The archive is restored under the name it is created with.'
      name=${name%.age}-$stamp.age
      archive_name "$name" 'The name is too long once the time and a random part are added.'
      if [[ $2 == */* ]]; then archive=${2%/*}/$name; else archive=$name; fi
      fresh "$archive"
      if ! dump | create "$name" >"$partial"; then
        fail 'The backup was not created; nothing was written.'
      fi
      mv -- "$partial" "$archive"
      partial=''
      printf 'Backup written to %s. Copy it off this server under that name: a restore asks for it.\n' "$archive" >&2
      # The path alone on standard output, for a script that copies it elsewhere.
      printf '%s\n' "$archive"
    fi
    ;;
  list | check)
    (($# == 1)) || usage
    read_compose_files
    compose run --rm -T backup-transfer "$1"
    ;;
  restore)
    (($# == 3 || $# == 4)) || usage
    archive=$2 identity=$3
    [[ -f $identity && -r $identity ]] || fail "Cannot read the identity file $identity."
    read_compose_files
    # The archive must be the one asked for: its manifest names the archive it was created as.
    if [[ $archive == s3:* ]]; then name=${archive#s3:}; else name=${archive##*/}; fi
    archive_name "$name" "Restore the archive under the name it was created with."
    if [[ $archive == s3:* ]]; then
      # Fetched into a private directory: it is encrypted, and removed when this ends.
      work=$(mktemp -d)
      compose run --rm -T backup-transfer download "${archive#s3:}" >"$work/archive.age" ||
        fail "Cannot fetch ${archive#s3:} from the S3 destination; nothing was changed."
      archive=$work/archive.age
    fi
    [[ -f $archive && -r $archive ]] || fail "Cannot read the archive $archive."
    # The whole archive is checked before anything changes: who made it, its name, every chunk.
    # Then verify prints what its authenticated manifest says, one field per line.
    facts=$(cat -- "$identity" "$archive" | compose run --rm -T backup verify "$name") ||
      fail 'The archive was not restored; nothing was changed.'
    manifest_version='' created_at='' migration=''
    while IFS='=' read -r field value; do
      case $field in
        version) manifest_version=$value ;;
        created_at) created_at=$value ;;
        migration) migration=$value ;;
      esac
    done <<<"$facts"
    [[ $manifest_version =~ ^[0-9]{1,3}$ &&
      $created_at =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$ &&
      $migration =~ ^[0-9]{14}_[a-z0-9_]{1,100}$ ]] ||
      fail 'The archive was checked, but what it says could not be read; nothing was changed.'
    if [[ ${4:-} != --replace-this-installation ]]; then
      [[ -z ${4:-} ]] || usage
      printf 'This replaces the database and the key-encryption key of this installation with the backup. Type replace to continue: ' >&2
      IFS= read -r answer || answer=''
      [[ $answer == replace ]] || fail 'Nothing was changed.'
    fi
    # Nothing may use the database while it is replaced.
    compose stop control-plane
    # The database first, into a new one: the current database is untouched until it is complete.
    # (pg_restore --clean cannot drop what the job queue's partitioned tables inherit.)
    psql postgres --command='DROP DATABASE IF EXISTS shipkeep_restore' --command='CREATE DATABASE shipkeep_restore OWNER shipkeep_admin' ||
      fail 'Cannot prepare the database to restore into. The control plane is stopped: start it with docker compose up -d.'
    if ! cat -- "$identity" "$archive" | compose run --rm -T backup restore-database "$name" |
      compose exec -T postgres pg_restore --username=shipkeep_admin --dbname=shipkeep_restore \
        --single-transaction --exit-on-error; then
      # What was restored, if anything, goes: nothing of a refused archive is kept.
      psql postgres --command='DROP DATABASE IF EXISTS shipkeep_restore' >/dev/null 2>&1 || true
      fail 'The database was not restored, and was left as it was. The control plane is stopped: run this again, or start it with docker compose up -d.'
    fi
    # One transaction on the restored database, before it is used:
    # - It is checked against the archive's manifest (#568). A pg_restore that exits 0 can still
    #   leave a database that is empty, or at another schema. Its newest migration must be the
    #   manifest's (no later than it, for an archive of version 1 or 2, whose manifest names the
    #   image's), it must hold an account (the installer creates the first), and its newest audit
    #   event cannot be later than the backup, give or take five minutes of clock.
    # - It is as it was at the backup's time, so a session revoked since then would be live again.
    #   Every session ends, and so does every unused email link: people sign in again.
    # - The restore is recorded (#579): an event of the installation, and the same event in each
    #   organization's audit log, where its owners and administrators see it. Its id is a UUIDv7,
    #   as the control plane's are, so that it sorts by time.
    # The values are psql variables, quoted by psql; the DO block reads them back as settings.
    # A refusal names the check, with migrations, counts and times only.
    if ! psql shipkeep_restore --single-transaction --set=VERBOSITY=terse \
      --set=archive="$name" --set=manifest_version="$manifest_version" \
      --set=created_at="$created_at" --set=migration="$migration" >/dev/null <<'SQL'; then
SELECT set_config('shipkeep.backup_migration', :'migration', true),
  set_config('shipkeep.backup_created_at', :'created_at', true),
  set_config('shipkeep.backup_version', :'manifest_version', true);
DO $check$
DECLARE
  expected text := current_setting('shipkeep.backup_migration');
  made timestamptz := current_setting('shipkeep.backup_created_at')::timestamptz;
  version int := current_setting('shipkeep.backup_version')::int;
  newest text;
  accounts bigint;
  latest timestamptz;
BEGIN
  IF to_regclass('public._prisma_migrations') IS NULL OR to_regclass('public.users') IS NULL
    OR to_regclass('public.audit_events') IS NULL THEN
    RAISE EXCEPTION 'The restored database holds no Shipkeep schema.';
  END IF;
  SELECT max(migration_name) INTO newest FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  -- Version 3 names the migration the dumped database was at. Versions 1 and 2 named the newest
  -- of the image that made them, which an upgrade's backup runs before its migrations: such a
  -- database can be behind it, never ahead. Migration names start with their time.
  IF newest IS NULL OR (version >= 3 AND newest <> expected) THEN
    RAISE EXCEPTION 'The restored database is at migration %, the backup at %.',
      coalesce(newest, 'none'), expected;
  ELSIF version < 3 AND newest > expected THEN
    RAISE EXCEPTION 'The restored database is at migration %, later than the backup''s, %.',
      newest, expected;
  END IF;
  SELECT count(*) INTO accounts FROM users;
  IF accounts = 0 THEN
    RAISE EXCEPTION 'The restored database holds no account, and every installation has one.';
  END IF;
  SELECT max(created_at) INTO latest FROM audit_events;
  IF latest > made + interval '5 minutes' THEN
    RAISE EXCEPTION 'The newest audit event of the restored database, at %, is later than the backup, made at %.',
      latest, made;
  END IF;
END
$check$;
UPDATE user_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
UPDATE identity_tokens SET used_at = now() WHERE used_at IS NULL;
INSERT INTO audit_events (id, organization_id, actor_kind, actor_id, ip, action, target_type,
  target_id, metadata, created_at)
SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid()) PLACING
    substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
    FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid,
  scope.id, 'system', NULL, NULL, 'instance.restored', 'backup', :'archive',
  jsonb_build_object('archive', :'archive', 'manifestVersion', (:'manifest_version')::int,
    'createdAt', :'created_at', 'migration', :'migration'),
  now()
FROM (SELECT NULL::uuid AS id UNION ALL SELECT id FROM organizations) AS scope;
SQL
      psql postgres --command='DROP DATABASE IF EXISTS shipkeep_restore' >/dev/null 2>&1 || true
      fail 'The restored database was not used: it does not match the archive, or it could not be prepared (above). The current database and the key were left as they were. The control plane is stopped: start it with docker compose up -d.'
    fi
    # Then it takes the place of the current one, which is kept under another name. Both renames
    # are one transaction: if either fails, shipkeep is still the current database. The control
    # plane is stopped, so a session still open on the database is one it left behind: a
    # connection whose end never reached PostgreSQL, as when `up -d` recreates the namespace the
    # control plane shares. Those are ended first, or the rename would be refused.
    previous=shipkeep_before_restore_$(date -u +%Y%m%d%H%M%S)
    psql postgres --single-transaction \
      --command="SELECT count(pg_terminate_backend(pid, 10000)) FROM pg_stat_activity WHERE datname = 'shipkeep' AND pid <> pg_backend_pid()" \
      --command="ALTER DATABASE shipkeep RENAME TO $previous" --command='ALTER DATABASE shipkeep_restore RENAME TO shipkeep' >/dev/null ||
      fail 'The restored database could not take the place of the current one, which was left as it was. The control plane is stopped: run this again, or start it with docker compose up -d.'
    # Then the key, which the restored secrets are encrypted with. The one it replaces is kept.
    if ! cat -- "$identity" "$archive" | compose run --rm -T backup restore-key --replace-this-installation "$name"; then
      fail "The database is restored, but the key-encryption key may not be: the key file holds this installation's key or the restored one. The control plane is stopped: run this again before starting it. The previous database is kept as $previous."
    fi
    # Migrations bring an older backup to this version; the database login gets its grants again.
    compose up -d
    printf 'Restored. Servers reconnect on their own once the domain of this installation points to this machine; one whose certificate was renewed after this backup waits to be re-adopted (INSTALL.md, Back up and restore). Every session was ended: everyone signs in again.\n' >&2
    printf 'The previous database is kept as %s; drop it once you are satisfied:\n  docker compose exec postgres dropdb --username=shipkeep_admin %s\n' "$previous" "$previous" >&2
    ;;
  *)
    usage
    ;;
esac
