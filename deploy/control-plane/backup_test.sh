#!/usr/bin/env bash
# backup.sh create, with Docker replaced by a stand-in: the name a file archive gets (#580), what
# the archive binds, and what a refusal leaves. Then the nightly backup's units and heartbeat, and
# the restore drill against a real PostgreSQL (ADR 0037), which needs Docker.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
source_db=shipkeep-drill-test-source-$$
trap 'docker rm --force --volumes "$source_db" >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
die() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
install -d "$work/bin" "$work/opt" "$work/backups"
cp deploy/control-plane/backup.sh "$work/opt/backup.sh"
: >"$work/opt/compose.yml"
# The stand-in answers what backup.sh asks Docker, records each call, and writes as the archive the
# name `backup create` was given, so that a test reads back what the archive binds.
cat >"$work/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CALLS"
case "$*" in
  *' ps --quiet postgres') printf 'c0ffee\n' ;;
  inspect*) printf '%s/compose.yml\n' "$(cd "$FAKE_OPT" && pwd -P)" ;;
  *' exec -T postgres psql '*--dbname=shipkeep_restore\ *) cat >/dev/null ;;
  *' exec -T postgres psql '*before_upgrade*) printf '%s' "${FAKE_COPIES:-}" ;;
  *' exec -T postgres psql '*) printf '20261127120000_registry_grants\n' ;;
  *' stop control-plane') ;;
  *' up -d') [[ -z ${FAKE_UP_FAIL:-} ]] || exit 1 ;;
  *' run --rm --no-deps -T rotate-key')
    [[ -z ${FAKE_ROTATE_FAIL:-} ]] || exit 1
    [[ -z ${FAKE_ROTATE_SECONDS:-} ]] || sleep "$FAKE_ROTATE_SECONDS" ;;
  'ps --quiet --filter label=com.docker.compose.project=shipkeep --filter label=com.docker.compose.service=rotate-key')
    printf '%s' "${FAKE_LEFT:-}" ;;
  'rm --force '*) ;;
  *' exec -T postgres pg_restore '*) cat >/dev/null ;;
  *' backup verify '*)
    cat >/dev/null
    printf 'version=3\ncreated_at=2026-12-19T02:10:00.000Z\nmigration=20261127120000_registry_grants\n' ;;
  *' backup restore-database '*) cat ;;
  *' backup restore-key --replace-this-installation '*)
    cat >/dev/null
    ! flock --shared --nonblock "$FAKE_OPT/compose.yml" true || printf 'the key lock was free\n' >>"$FAKE_CALLS" ;;
  *' exec -T postgres pg_dump '*) printf 'PGDMP fake dump\n' ;;
  *' backup create '*)
    cat >/dev/null
    [[ -z ${FAKE_FAIL:-} ]] || exit 1
    printf 'archive named %s\n' "${*: -1}" ;;
  *' backup-transfer upload '*)
    cat >/dev/null
    [[ -z ${FAKE_UPLOAD_FAIL:-} ]] || exit 1 ;;
  *' backup-transfer discard '*) ;;
  *' run --rm --no-deps -T control-plane node main.js backup started')
    [[ -z ${FAKE_START_FAIL:-} ]] || exit 1
    # What the command line says, after whatever the application logged before it.
    printf 'A warning the application logged\n%s\n' "${FAKE_START_SAID:-Backup run 0190f5a8-7b1c-7e2d-8f3a-0000000000b1 started at 2026-12-19T02:10:00.000Z.}" ;;
  *' run --rm --no-deps -T control-plane node main.js backup succeeded --run '*)
    [[ -z ${FAKE_SUCCESS_FAIL:-} ]] || exit 1
    printf 'Backup run %s succeeded; it started at 2026-12-19T02:10:00.000Z.\n' "${*: -1}" ;;
  *) exit 1 ;;
esac
FAKE
chmod +x "$work/bin/docker"
export FAKE_CALLS=$work/calls FAKE_OPT=$work/opt
create() { PATH="$work/bin:$PATH" bash "$work/opt/backup.sh" create "$@"; }
stamped='-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\.age'

# A rotation's fixed name gets the time and a random part, and the archive binds the name written.
first=$(create "$work/backups/daily-Mon.age" 2>"$work/err") || die "create failed: $(<"$work/err")"
[[ $first =~ ^$work/backups/daily-Mon$stamped$ ]] || die "unexpected path: $first"
[[ -f $first && $(<"$first") == "archive named ${first##*/}" ]] || die 'the archive does not bind the name it was written under'
[[ ! -e $work/backups/daily-Mon.age ]] || die 'the name given was written as is'
grep -qF "Backup written to $first" "$work/err" || die "the name written was not said: $(<"$work/err")"
grep -qF -- '--env SHIPKEEP_DATABASE_MIGRATION=20261127120000_registry_grants backup create' "$work/calls" || die 'the database migration was not passed'
# The same command again writes another archive, beside the first, which it never touches.
second=$(create "$work/backups/daily-Mon.age" 2>/dev/null) || die 'the second create failed'
[[ $second != "$first" && -f $second && -f $first ]] || die "the second archive reused the name: $second"
[[ $(<"$first") == "archive named ${first##*/}" ]] || die 'the first archive changed'
# A name without a folder is written in the installation's directory, as before.
relative=$(create shipkeep.age 2>/dev/null) || die 'a relative name failed'
[[ $relative =~ ^shipkeep$stamped$ && -f $work/opt/$relative ]] || die "unexpected relative path: $relative"

# Refused names: nothing is written, and nothing is asked of the backup container.
long=$(printf 'a%.0s' {1..100})
# shellcheck disable=SC2016 # $(id) is the input under test
for given in 'bad name.age' noext.tar '$(id).age' $'daily.age\n' .hidden.age "$long.age"; do
  : >"$work/calls"
  if create "$work/backups/$given" >"$work/out" 2>"$work/err"; then die "accepted: $given"; fi
  grep -q 'Name it with letters\|too long' "$work/err" || die "refused $given for another reason: $(<"$work/err")"
  ! grep -q 'backup create' "$work/calls" || die "the backup container ran for: $given"
done
[[ $(find "$work/backups" -type f | wc -l) == 2 ]] || die 'a refused name left a file'
# A failed encryption leaves neither the archive nor its partial file.
if FAKE_FAIL=1 create "$work/backups/failed.age" >/dev/null 2>"$work/err"; then die 'a failed backup was reported as written'; fi
grep -q 'nothing was written' "$work/err" || die "unexpected failure: $(<"$work/err")"
[[ -z $(find "$work/backups" -name 'failed*' -print -quit) ]] || die 'a failed backup left a file'
printf 'Backup naming checks passed.\n'

# The run the control plane records around a nightly backup (ADR 0037, section 8), in one process:
# its start before the dump, then, once the archive is stored, the success of that run and no other.
run_id=0190f5a8-7b1c-7e2d-8f3a-0000000000b1
opt=$(cd "$work/opt" && pwd -P)
: >"$work/calls"
create --s3 --record >/dev/null 2>"$work/err" || die "a recorded backup to S3 failed: $(<"$work/err")"
# The line each call is at: the dump, the encryption and the upload run at once, in one pipeline.
at() { grep -n -m 1 -- "$1" "$work/calls" | cut -d: -f1; }
started_at=$(at 'main.js backup started$') dump_at=$(at ' pg_dump ') upload_at=$(at 'backup-transfer upload ')
succeeded_at=$(at "main.js backup succeeded --run $run_id\$")
if [[ -z $started_at || -z $dump_at || -z $upload_at || -z $succeeded_at ]] ||
  ((started_at > dump_at || started_at > upload_at || succeeded_at < dump_at || succeeded_at < upload_at)); then
  die "the run was not recorded around its dump and its upload, or not by its own id: $(<"$work/calls")"
fi
[[ $(grep -c 'main.js backup succeeded' "$work/calls") == 1 ]] || die "another success was recorded: $(<"$work/calls")"
grep -qxF "compose --file $opt/compose.yml run --rm --no-deps -T control-plane node main.js backup started" "$work/calls" ||
  die "the start was recorded otherwise: $(<"$work/calls")"
grep -qF "Backup run $run_id succeeded" "$work/err" || die "the success was not said: $(<"$work/err")"
# A start that cannot be recorded, or whose answer names no run, does not hold the backup back:
# the archive is stored. But no success is recorded, for a run it is not, and the command fails at
# the end: no heartbeat, and the operator hears of it.
for failure in FAKE_START_FAIL=1 'FAKE_START_SAID=Backup run started.' "FAKE_START_SAID=Backup run ${run_id}x started at now."; do
  : >"$work/calls"
  if (export "${failure%%=*}=${failure#*=}"; create --s3 --record >/dev/null 2>"$work/err"); then die "a backup whose start was not recorded succeeded ($failure)"; fi
  grep -q 'backup-transfer upload' "$work/calls" || die "the archive was not stored when its start could not be recorded ($failure)"
  ! grep -q 'main.js backup succeeded' "$work/calls" || die "a success was recorded without its run's start ($failure)"
  grep -q 'its start could not be recorded' "$work/err" || die "the missing start was not said ($failure): $(<"$work/err")"
done
# A backup that fails records no success; one whose success cannot be recorded fails too.
for failure in FAKE_FAIL FAKE_UPLOAD_FAIL FAKE_SUCCESS_FAIL; do
  : >"$work/calls"
  if (export "$failure=1"; create --s3 --record >/dev/null 2>"$work/err"); then die "a recorded backup succeeded with $failure"; fi
  [[ $failure == FAKE_SUCCESS_FAIL ]] || ! grep -q 'main.js backup succeeded' "$work/calls" || die "a failed backup recorded its success ($failure)"
done
grep -q 'its success could not be recorded' "$work/err" || die "the unrecorded success was not said: $(<"$work/err")"
# Recording goes with the S3 destination alone, after it, and nothing else is a subcommand.
for arguments in 'create --record --s3' 'create shipkeep.age --record' 'create --s3 --record extra' 'record started' 'record succeeded'; do
  : >"$work/calls"
  # shellcheck disable=SC2086 # the words are the input under test
  if PATH="$work/bin:$PATH" bash "$work/opt/backup.sh" $arguments >/dev/null 2>"$work/err"; then die "accepted: $arguments"; fi
  grep -q '^Usage: ' "$work/err" || die "refused $arguments for another reason: $(<"$work/err")"
  ! grep -q 'main.js' "$work/calls" || die "ran the control plane for: $arguments"
done

# The rotation of the key-encryption key (SPEC section 9): while the control plane is stopped, which
# starts again whatever happened, since it finds the key that opens the database.
rotate() { PATH="$work/bin:$PATH" bash "$work/opt/backup.sh" rotate-key "$@" >"$work/out" 2>"$work/err"; }
ran() { grep -v ' ps --quiet \|^inspect \|before_upgrade' "$work/calls" | sed 's/^compose --file [^ ]* //'; }
: >"$work/calls"
rotate || die "the key was not rotated: $(<"$work/err")"
[[ $(ran) == $'stop control-plane\nrun --rm --no-deps -T rotate-key\nup -d' ]] || die "the key was rotated otherwise: $(<"$work/calls")"
grep -q 'Make a backup now' "$work/err" || die 'the next backup was not asked for'
: >"$work/calls"
if FAKE_ROTATE_FAIL=1 rotate; then die 'a failed rotation was reported as done'; fi
[[ $(ran | tail -n 1) == 'up -d' ]] || die "a failed rotation left the control plane stopped: $(<"$work/calls")"
grep -q 'Run this again' "$work/err" || die "a failed rotation does not say what to do: $(<"$work/err")"
! grep -q 'Make a backup now' "$work/err" || die 'a failed rotation asked for a backup'
if FAKE_UP_FAIL=1 rotate; then die 'a control plane that did not start again was not reported'; fi
# The copy an upgrade can be undone with opens with the key of now alone.
: >"$work/calls"
if FAKE_COPIES=$'shipkeep_before_upgrade_20270101120000\n' rotate; then die 'the copy of an upgrade was made unreadable'; fi
[[ -z $(ran) ]] || die "something changed before the refusal: $(<"$work/calls")"
grep -qF 'dropdb --username=shipkeep_admin shipkeep_before_upgrade_20270101120000' "$work/err" || die "the copy was not named: $(<"$work/err")"
if rotate extra; then die 'an argument of rotate-key was accepted'; fi
grep -q '^Usage: ' "$work/err" || die 'rotate-key refused an argument for another reason'
# Never between the dump of a backup and the key of its archive.
exec 6<"$work/opt/compose.yml"
flock --shared 6
: >"$work/calls"
(exec 6<&-; rotate) &
waiting=$!
sleep 1
kill -0 "$waiting" 2>/dev/null || die 'the key was rotated during a backup'
[[ -z $(ran) ]] || die "the control plane was stopped during a backup: $(<"$work/calls")"
exec 6<&-
wait "$waiting" || die "the rotation did not go on after the backup: $(<"$work/err")"
grep -q 'rotate-key$' "$work/calls" || die 'the rotation that waited never ran'
# Stopped by a signal, to the script alone or to everything in the terminal that went away: what is
# left of the rotation goes, then the control plane starts again.
for stop in '-TERM ' '-HUP -'; do
  : >"$work/calls"
  PATH="$work/bin:$PATH" FAKE_ROTATE_SECONDS=2 FAKE_LEFT=$'0123456789ab\n' setsid \
    bash "$work/opt/backup.sh" rotate-key >"$work/out" 2>"$work/err" &
  waiting=$!
  for _ in {1..50}; do ! grep -q 'rotate-key$' "$work/calls" || break; sleep 0.1; done
  # shellcheck disable=SC2086 # a signal, and a process or its group
  kill ${stop% *} -- ${stop#* }"$waiting"
  if wait "$waiting"; then die "a rotation that was stopped ($stop) was reported as done"; fi
  [[ $(ran) == $'stop control-plane\nrun --rm --no-deps -T rotate-key\nps --quiet --filter label=com.docker.compose.project=shipkeep --filter label=com.docker.compose.service=rotate-key\nrm --force 0123456789ab\nup -d' ]] ||
    die "a rotation that was stopped ($stop) left something else: $(<"$work/calls")"
  grep -q 'run ./backup.sh rotate-key again to finish it' "$work/err" || die "it does not say how to finish: $(<"$work/err")"
done
# Nor between the database that a restore puts in place and its key.
: >"$work/calls"
printf 'AGE-SECRET-KEY-FAKE\n' >"$work/identity"
restore() { PATH="$work/bin:$PATH" bash "$work/opt/backup.sh" restore "$first" "$work/identity" --replace-this-installation >"$work/out" 2>"$work/err"; }
exec 6<"$work/opt/compose.yml"
flock --shared 6
(exec 6<&-; restore) &
waiting=$!
sleep 1
kill -0 "$waiting" 2>/dev/null || die "the restore did not wait for the one that holds the key: $(<"$work/err")"
! grep -q 'stop control-plane' "$work/calls" || die 'the control plane was stopped before the key was free'
exec 6<&-
wait "$waiting" || die "the restore did not go on: $(<"$work/err")"
[[ $(ran | tail -n 1) == 'up -d' ]] || die "the restore ended otherwise: $(<"$work/calls")"
grep -q 'backup restore-key' "$work/calls" || die 'the key was not restored'
! grep -q 'the key lock was free' "$work/calls" || die 'a rotation could run while the key was restored'
printf 'Key rotation checks passed.\n'

# The nightly backup (ADR 0037): the units the installer writes when it is given an S3 destination,
# and none without one. One process records the run around its dump; the heartbeat is
# ExecStartPost of a oneshot service, which systemd runs only once ExecStart exited 0.
(
  # shellcheck source=/dev/null
  . deploy/control-plane/install.sh
  service=$(backup_service /opt/shipkeep)
  [[ $(grep '^Exec\|^Type' <<<"$service") == $'Type=oneshot\nExecStart=/opt/shipkeep/backup.sh create --s3 --record\nExecStartPost=/opt/shipkeep/watch.sh heartbeat backup' ]] ||
    die "the backup service runs something else, or in another order, or its heartbeat whatever happened: $service"
  timer=$(backup_timer)
  grep -qxF 'OnCalendar=*-*-* 02:00:00 UTC' <<<"$timer" || die 'the backup does not run every night'
  grep -qxF 'RandomizedDelaySec=30min' <<<"$timer" || die 'the backups of several installations start at the same second'
  grep -qxF 'Persistent=true' <<<"$timer" || die 'a night the machine was off has no backup'
  for backup_s3 in 0 1; do
    # shellcheck disable=SC2034 # read by install_timers
    unit_directory=$work/units-$backup_s3 systemd_running=$work directory=/opt/shipkeep watch=0
    mkdir "$unit_directory"
    # shellcheck disable=SC2329
    systemctl() { printf '%s\n' "$*" >>"$unit_directory/systemctl"; }
    install_timers >/dev/null
    if ((backup_s3)); then
      cmp -s "$unit_directory/shipkeep-backup.service" <(backup_service /opt/shipkeep) || die 'the backup service was not written'
      cmp -s "$unit_directory/shipkeep-backup.timer" <(backup_timer) || die 'the backup timer was not written'
      grep -qxF 'enable --quiet --now shipkeep-backup.timer' "$unit_directory/systemctl" || die 'the backup timer was not started'
    else
      [[ ! -e $unit_directory/shipkeep-backup.service && ! -e $unit_directory/shipkeep-backup.timer ]] || die 'a backup timer was written without an S3 destination'
      ! grep -q backup "$unit_directory/systemctl" || die 'a backup timer was started without an S3 destination'
    fi
  done
)
# What ExecStartPost waits for: create --s3 exits 0 only once the archive is stored.
create --s3 >/dev/null 2>"$work/err" || die "a backup to S3 failed: $(<"$work/err")"
grep -q 'Backup stored as shipkeep-' "$work/err" || die 'the stored backup was not said'
for failure in FAKE_FAIL FAKE_UPLOAD_FAIL; do
  if (export "$failure=1"; create --s3 >/dev/null 2>"$work/err"); then die "a backup to S3 succeeded with $failure"; fi
  grep -q 'The backup was not stored' "$work/err" || die "the failure with $failure was not said: $(<"$work/err")"
done
# The heartbeat it then calls: one HTTPS request to the address of .env, and none without one.
cp deploy/control-plane/watch.sh "$work/opt/watch.sh"
cat >"$work/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CURL"
FAKE
chmod +x "$work/bin/curl"
heartbeat() { FAKE_CURL=$work/curl PATH="$work/bin:$PATH" bash "$work/opt/watch.sh" heartbeat backup; }
printf 'SHIPKEEP_HEARTBEAT_BACKUP_URL="https://hc-ping.example.com/backup-4e5f"\n' >"$work/opt/.env"
heartbeat >"$work/out" 2>&1 || die "the backup heartbeat failed: $(<"$work/out")"
[[ $(<"$work/curl") == *' -- https://hc-ping.example.com/backup-4e5f' && $(grep -c '' "$work/curl") == 1 ]] || die "the backup heartbeat was not called once: $(<"$work/curl")"
grep -q -- "--proto =https .*--max-time 10 " "$work/curl" || die 'the backup heartbeat may leave HTTPS or wait more than 10 seconds'
! grep -q 'hc-ping' "$work/out" || die 'the heartbeat address was printed'
rm -f "$work/curl"
printf 'SMTP_HOST=""\n' >"$work/opt/.env"
heartbeat >"$work/out" 2>&1 || die 'a backup heartbeat without an address failed'
[[ ! -e $work/curl ]] || die 'a backup heartbeat was called without an address'
printf 'Nightly backup checks passed.\n'

# The restore drill (ADR 0037), with Docker and a real PostgreSQL. Only backup.js of the control
# plane image is a stand-in: it opens the fake archives below as the real one opens age archives,
# and refuses one that another installation made, one under another name, and one that was changed
# (instance-backup.spec.ts covers the real ones). The drill restores into a throwaway PostgreSQL of
# the image compose.yml pins, runs ADR 0026's checks, and leaves nothing behind.
command -v docker >/dev/null || die 'The drill checks need Docker.'
drill=$work/drill
install -d "$drill/bin" "$drill/opt" "$drill/bucket" "$drill/tmp"
cp deploy/control-plane/backup.sh deploy/control-plane/compose.yml "$drill/opt/"
printf 'ghcr.io/shipkeepdev/shipkeep:1.2.3@sha256:%s\n' "$(printf 'a%.0s' {1..64})" >"$drill/opt/image"
database_image=$(sed -n 's/^    image: \(postgres:[^[:space:]]*\)$/\1/p' deploy/control-plane/compose.yml)
[[ -n $database_image ]] || die 'compose.yml pins no PostgreSQL image'
cat >"$drill/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# Docker itself, but for backup.js of the control plane image, and for the traces of an
# installation, which the test decides. A fake archive is a line naming the identity that made it,
# its name, its manifest and the SHA-256 of the rest, then a real pg_dump.
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_CALLS"
case "$*" in
  'volume inspect shipkeep_postgres-data' | 'volume inspect shipkeep_keys') [[ -n ${FAKE_INSTALLED:-} ]]; exit ;;
  'ps --all --quiet --filter label=com.docker.compose.project=shipkeep') [[ -z ${FAKE_CONTAINERS:-} ]] || echo c0ffee; exit 0 ;;
  run\ *' backup.js '*) ;;
  *) exec "$REAL_DOCKER" "$@" ;;
esac
call="$*"
read -r action name _ <<<"${call##* backup.js }"
case $action in
  list)
    find "$FAKE_BUCKET" -type f -printf '%f\n' | sort | while read -r file; do
      printf '2026-12-18T02:00:00.000Z  %12s  %s\n' 1000 "$file"
    done ;;
  download) cat -- "$FAKE_BUCKET/$name" ;;
  verify | restore-database)
    input=$(mktemp)
    trap 'rm -f -- "$input"' EXIT
    cat >"$input"
    identity=$(sed -n 1p "$input") header=$(sed -n 2p "$input")
    [[ $header == "fake-archive for=${identity#fake-identity } name=$name "* ]] ||
      { printf 'This archive was not made by the server of this identity, or under another name.\n' >&2; exit 1; }
    [[ $(tail -n +3 "$input" | sha256sum | cut -d' ' -f1) == "${header##* sha256=}" ]] ||
      { printf 'The archive was changed: it cannot be authenticated.\n' >&2; exit 1; }
    if [[ $action == verify ]]; then
      for field in version created_at migration; do
        value=${header#* "$field"=}
        printf '%s=%s\n' "$field" "${value%% *}"
      done
    else
      [[ -z ${FAKE_HANG:-} ]] || { : >"$FAKE_HANG"; sleep 60; }
      tail -n +3 "$input"
    fi ;;
  *) exit 2 ;;
esac
FAKE
chmod +x "$drill/bin/docker"
REAL_DOCKER=$(command -v docker)
export REAL_DOCKER
# A database of the shape of a Shipkeep one, as far as the checks go, with objects owned by and
# granted to a role that the throwaway PostgreSQL does not have, as an installation's are.
docker run --detach --name "$source_db" --network none --env POSTGRES_PASSWORD=drill-test --env POSTGRES_DB=shipkeep "$database_image" >/dev/null
for _ in $(seq 60); do
  docker exec "$source_db" pg_isready --quiet --host=127.0.0.1 --username=postgres --dbname=shipkeep && break
  sleep 1
done
docker exec --interactive "$source_db" psql --username=postgres --dbname=shipkeep --set=ON_ERROR_STOP=1 --quiet >/dev/null <<'SQL'
CREATE ROLE shipkeep_runtime NOLOGIN;
CREATE TABLE _prisma_migrations (migration_name text, finished_at timestamptz, rolled_back_at timestamptz);
INSERT INTO _prisma_migrations VALUES ('20261101000000_init', now(), NULL),
  ('20261201000000_drill_test', now(), NULL), ('20261215000000_rolled_back', NULL, now());
CREATE TABLE users (id int);
INSERT INTO users SELECT generate_series(1, 2);
CREATE TABLE audit_events (created_at timestamptz);
INSERT INTO audit_events VALUES (now() - interval '1 hour');
CREATE TABLE organizations (id int);
INSERT INTO organizations SELECT generate_series(1, 3);
CREATE TABLE nodes (id int);
INSERT INTO nodes VALUES (1);
CREATE TABLE applications (id int);
INSERT INTO applications SELECT generate_series(1, 4);
GRANT SELECT ON users TO shipkeep_runtime;
CREATE SCHEMA shipkeep_jobs AUTHORIZATION shipkeep_runtime;
ALTER TABLE applications OWNER TO shipkeep_runtime;
SQL
docker exec "$source_db" pg_dump --username=postgres --dbname=shipkeep --format=custom >"$drill/dump"
# Without its accounts: a database no installation has.
docker exec "$source_db" psql --username=postgres --dbname=shipkeep --quiet --command='DELETE FROM users' >/dev/null
docker exec "$source_db" pg_dump --username=postgres --dbname=shipkeep --format=custom >"$drill/dump-no-account"
docker rm --force --volumes "$source_db" >/dev/null
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
# The archive $2 of the dump $4 at the migration $3, made by the installation of the identity $1.
fake_archive() {
  printf 'fake-archive for=%s name=%s version=3 created_at=%s migration=%s sha256=%s\n' "$1" "$2" "$now" "$3" "$(sha256sum <"$4" | cut -d' ' -f1)"
  cat -- "$4"
}
printf 'fake-identity ours\n' >"$drill/identity"
good=shipkeep-20261218-020000-0a1b2c3d.age
fake_archive ours "$good" 20261201000000_drill_test "$drill/dump" >"$drill/$good"
drill_run() {
  : >"$drill/calls"
  (cd "$drill/opt" && FAKE_CALLS=$drill/calls FAKE_BUCKET=$drill/bucket TMPDIR=$drill/tmp PATH="$drill/bin:$PATH" bash backup.sh drill "$@") >"$drill/out" 2>&1
}
# Nothing of a run stays: no container, no volume, no file.
left_behind() {
  [[ -z $(docker ps --all --quiet --filter label=dev.shipkeep.drill) ]] || die "a drill left its container: $1"
  [[ -z $(docker volume ls --quiet --filter label=dev.shipkeep.drill) ]] || die "a drill left its volume: $1"
  [[ -z $(find "$drill/tmp" -mindepth 1 -print -quit) ]] || die "a drill left files: $1"
}

drill_run "$drill/identity" "$drill/$good" || die "the drill of a good archive failed: $(<"$drill/out")"
grep -qF "The drill passed: $good, created at $now, restores at migration 20261201000000_drill_test with 3 organizations, 2 accounts, 1 servers and 4 applications." "$drill/out" ||
  die "the drill did not say what the archive holds: $(<"$drill/out")"
grep -q -- '--network none .*backup.js verify' "$drill/calls" || die 'the archive was opened with a network'
grep -q "^run --detach --name shipkeep-drill-[0-9a-f]\{16\} .*--network none .*$database_image$" "$drill/calls" || die 'the throwaway PostgreSQL is not the pinned one, or has a network'
left_behind 'a good archive'
# Refused: an archive changed since, one another installation made, one under another name, and
# databases that do not match their manifest. Each stops there, and leaves nothing.
install -d "$drill/changed" "$drill/other" "$drill/renamed" "$drill/later" "$drill/empty"
cp "$drill/$good" "$drill/changed/$good"
printf 'X' | dd of="$drill/changed/$good" bs=1 seek=400 conv=notrunc status=none
fake_archive another-installation "$good" 20261201000000_drill_test "$drill/dump" >"$drill/other/$good"
cp "$drill/$good" "$drill/renamed/shipkeep-20261218-020000-ffffffff.age"
fake_archive ours "$good" 20261202000000_later_than_the_database "$drill/dump" >"$drill/later/$good"
fake_archive ours "$good" 20261201000000_drill_test "$drill/dump-no-account" >"$drill/empty/$good"
for case in "changed/$good|was refused" "other/$good|was refused" "renamed/shipkeep-20261218-020000-ffffffff.age|was refused" \
  "later/$good|is at migration 20261201000000_drill_test, the backup at 20261202000000_later_than_the_database" \
  "empty/$good|holds no account"; do
  file=${case%%|*} reason=${case#*|}
  if drill_run "$drill/identity" "$drill/$file"; then die "the drill passed with $file"; fi
  grep -qF "$reason" "$drill/out" || die "the drill of $file failed for another reason: $(<"$drill/out")"
  ! grep -q 'The drill passed' "$drill/out" || die "the drill of $file said it passed"
  left_behind "$file"
done
# Interrupted, as systemctl stop or Ctrl-C would: it still removes everything.
(cd "$drill/opt" && FAKE_HANG=$drill/hanging FAKE_CALLS=$drill/calls FAKE_BUCKET=$drill/bucket TMPDIR=$drill/tmp PATH="$drill/bin:$PATH" \
  exec setsid bash backup.sh drill "$drill/identity" "$drill/$good" >"$drill/out" 2>&1) &
stopped=$!
for _ in $(seq 120); do
  [[ -e $drill/hanging ]] && break
  sleep 0.5
done
[[ -e $drill/hanging ]] || die "the interrupted drill did not reach its restore: $(<"$drill/out")"
kill -TERM -- "-$stopped"
if wait "$stopped"; then die 'an interrupted drill reported success'; fi
left_behind 'an interrupted drill'

# From the S3 destination of drill.env: the newest archive by default, or the one named.
older=shipkeep-20261217-020000-99999999.age
fake_archive ours "$older" 20261201000000_drill_test "$drill/dump" >"$drill/bucket/$older"
cp "$drill/$good" "$drill/bucket/$good"
if drill_run "$drill/identity"; then die 'the drill ran without drill.env'; fi
grep -q 'drill.env' "$drill/out" || die "the drill without drill.env failed for another reason: $(<"$drill/out")"
printf 'SHIPKEEP_BACKUP_S3_BUCKET=shipkeep-backups\nSHIPKEEP_BACKUP_S3_ACCESS_KEY_ID=reader\nSHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY=never-printed\n' >"$drill/opt/drill.env"
chmod 0644 "$drill/opt/drill.env"
if drill_run "$drill/identity"; then die 'the drill read a drill.env that others can read'; fi
grep -q 'chmod 600 drill.env' "$drill/out" || die "a readable drill.env was refused for another reason: $(<"$drill/out")"
chmod 0600 "$drill/opt/drill.env"
drill_run "$drill/identity" || die "the drill of the newest archive failed: $(<"$drill/out")"
grep -qF "The drill passed: $good" "$drill/out" || die "the drill did not take the newest archive: $(<"$drill/out")"
grep -q -- "--env-file drill.env .*backup.js download $good" "$drill/calls" || die 'the archive was not fetched with the settings of drill.env'
drill_run "$drill/identity" "s3:$older" || die "the drill of a named archive failed: $(<"$drill/out")"
grep -qF "The drill passed: $older" "$drill/out" || die "the drill did not take the archive named: $(<"$drill/out")"
! grep -q 'never-printed' "$drill/out" "$drill/calls" || die 'the secret access key was printed'
left_behind 'the S3 destination'
# drill.env holds those settings only: nothing else reaches the container.
for line in 'NODE_OPTIONS=--require=/tmp/x.js' 'SHIPKEEP_BACKUP_S3_BUCKET' 'export SHIPKEEP_BACKUP_S3_BUCKET=x' 'SHIPKEEP_IMAGE=example.com/other:1' $'SHIPKEEP_BACKUP_S3_BUCKET=a\rb'; do
  printf '%s\n' "$line" >"$drill/opt/drill.env"
  if drill_run "$drill/identity"; then die "the drill read drill.env with: $line"; fi
  grep -q 'holds something other than SHIPKEEP_BACKUP_S3_' "$drill/out" || die "drill.env with $line was refused for another reason: $(<"$drill/out")"
done
rm "$drill/opt/drill.env"
# Never where an installation is: its directory, its volumes or its containers. Nothing starts.
for case in .env install-state FAKE_INSTALLED FAKE_CONTAINERS; do
  fake=''
  if [[ $case == FAKE_* ]]; then fake=$case; else : >"$drill/opt/$case"; fi
  if (if [[ -n $fake ]]; then export "$fake=1"; fi; drill_run "$drill/identity" "$drill/$good"); then die "the drill ran beside an installation ($case)"; fi
  grep -q 'run the drill on another machine' "$drill/out" || die "the drill beside an installation ($case) failed for another reason: $(<"$drill/out")"
  ! grep -q '^run \|^volume create' "$drill/calls" || die "the drill started something beside an installation ($case)"
  rm -f "$drill/opt/.env" "$drill/opt/install-state"
done
# Only from a release bundle, which names its image.
mv "$drill/opt/image" "$drill/image"
if drill_run "$drill/identity" "$drill/$good"; then die 'the drill ran without the image file'; fi
grep -q 'unpacked release bundle' "$drill/out" || die "the drill without its image failed for another reason: $(<"$drill/out")"
left_behind 'the checks before the drill'
printf 'Restore drill checks passed.\n'
