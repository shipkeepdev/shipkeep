#!/usr/bin/env bash
# upgrade.sh, with Docker replaced by a stand-in that keeps databases as files: what an upgrade does in
# which order, that every failure and a power cut at every step give back the release, the database and
# the files of before, and that nothing written once a release is open is ever taken back by itself.
# upgrade_real_test.sh runs it on real containers.
# shellcheck disable=SC2030,SC2031 # each case sets the stand-ins up in a subshell, on purpose
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
# The script refuses to run as anyone but root: sudo in CI, a user namespace elsewhere.
as_root() {
  local name
  local -a settings=()
  if ((EUID == 0)); then
    "$@"
  elif sudo -n true 2>/dev/null; then
    # sudo keeps none of them, and some versions cannot be asked to.
    for name in PATH "${!FAKE@}" "${!SHIPKEEP_UPGRADE_@}"; do settings+=("$name=${!name}"); done
    sudo -n env "${settings[@]}" "$@"
  else
    unshare --map-root-user "$@"
  fi
}
trap 'as_root rm -rf -- "${work:?}"' EXIT
die() {
  printf 'FAILED: %s\n' "$1" >&2
  [[ ! -s $work/output ]] || sed 's/^/  | /' "$work/output" >&2
  exit 1
}

digest() { printf '%64s' "$1" | tr ' ' "$1"; }
old=example.com/shipkeep:0.1.0@sha256:$(digest a) new=example.com/shipkeep:0.2.0@sha256:$(digest b)
id=0190f5a8-7b1c-7e2d-8f3a-0000000000c1
install -d "$work/bin"

# A power cut: the script dies before a command does anything, or just after. FAKE_CUT is before:TEXT or
# after:TEXT, where | is the end of the command, and only its first match counts. Sourced by each
# stand-in, with the command it stands for in $all.
cat >"$work/bin/cuts" <<'FAKE'
# The script may have called this through `timeout`.
upgrade_process() {
  local process=$PPID
  while ! tr '\0' ' ' <"/proc/$process/cmdline" | grep -qE '^bash [^ ]*/(upgrade\.sh|shipkeep-upgrade) '; do process=$(awk '/^PPid:/ {print $2}' "/proc/$process/status"); done
  printf '%s' "$process"
}
power_cut() {
  [[ ${FAKE_CUT:-} == "$1:"* && "$all|" == *"${FAKE_CUT#*:}"* ]] || return 0
  kill "-${FAKE_SIGNAL:-KILL}" "$(upgrade_process)"
  exit 1
}
trap 'power_cut after' EXIT
power_cut before
# FAKE_FAIL makes the commands that hold a text fail; with FAKE_ONCE, only the first one after
# FAKE_SKIP others.
if [[ -n ${FAKE_FAIL:-} && "$all|" == *"$FAKE_FAIL"* ]]; then
  printf . >>"$FAKE/failures"
  count=$(wc -c <"$FAKE/failures") skip=${FAKE_SKIP:-0}
  if ((count == skip + 1)) || [[ -z ${FAKE_ONCE:-} ]]; then exit 1; fi
fi
FAKE
for name in install mv; do
  # shellcheck disable=SC2016 # the stand-in's own variables
  printf '#!/usr/bin/env bash\nall="%s $*"\n. "${0%%/*}/cuts"\n%s "$@"\n' "$name" "$(command -v "$name")" >"$work/bin/$name"
done
cat >"$work/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# Run as root by a script that writes for root alone: the test reads these files as another user.
umask 022
# The stand-in: $FAKE/databases holds one file per database, $FAKE/image the control plane that runs.
all="$*"
printf '%s%s\n' "${SHIPKEEP_HOLD:+[hold] }" "${all//"$FAKE_DIR"/DIR}" >>"$FAKE/calls"
. "${0%/*}/cuts"
compose_file() { grep -oE -- '--file [^ ]+/compose.yml' <<<"$all" | head -n 1 | cut -d' ' -f2; }
case $all in
  'ps --all --quiet --no-trunc --filter label=com.docker.compose.project=shipkeep --filter label=com.docker.compose.service=postgres --filter label=com.docker.compose.oneoff=False') echo aa01 ;;
  'ps --all --quiet --no-trunc --filter label=com.docker.compose.project=shipkeep --filter label=com.docker.compose.service=control-plane --filter label=com.docker.compose.oneoff=False') echo aa02 ;;
  'inspect --format '*config_files*) printf '%s\n' "${FAKE_FILES:-$FAKE_DIR/compose.yml}" ;;
  'inspect --format '*)
    image=$(<"$FAKE/image") held=$(<"$FAKE/held") health=healthy
    [[ -f $FAKE/running ]] || { printf '%s exited none %s\n' "$image" "$held"; exit 0; }
    # One that never answers, or that answers on hold and not once it is open.
    [[ $image != "${FAKE_SICK:-}" && "$image $held" != "${FAKE_SHUT:-} open" ]] || health=starting
    printf '%s running %s %s\n' "$image" "$health" "$held" ;;
  *' pull --quiet') ;;
  'run --rm --network none --entrypoint ls '*) printf '20261101000000_first\n%s' "$([[ $all == *:0.2.1@* ]] || printf '20261201000000_second\n')" ;;
  'volume inspect '*) printf '%s\n' "$FAKE" ;;
  *' stop --timeout 30 control-plane migrate database-role') rm -f "$FAKE/running" ;;
  *' logs '*) ;;
  *' up -d postgres') ;;
  *' up -d --no-deps --force-recreate '*) ;;
  *' up -d' | *' up -d control-plane')
    image=$(sed -n 's/^  image: \([a-z].*\)$/\1/p' "$(compose_file)")
    printf '%s\n' "$image" >"$FAKE/image"
    [[ ${SHIPKEEP_HOLD:-} == upgrade ]] && echo held >"$FAKE/held" || echo open >"$FAKE/held"
    [[ $image != *:0.2.0@* ]] || grep -qFx 'changed by 0.2.0' "$FAKE/databases/shipkeep" || printf 'changed by 0.2.0\n' >>"$FAKE/databases/shipkeep"
    [[ $image != "${FAKE_BROKEN:-}" ]] || exit 1
    : >"$FAKE/running"
    # The control plane runs, and another container does not start.
    [[ -z ${FAKE_NEIGHBOUR:-} || $all != *' up -d' ]] || exit 1 ;;
  *' exec -T postgres psql '*)
    [[ $all != *pg_terminate_backend* ]] || { echo 0; exit 0; }
    case $all in
      *'max(migration_name)'*) echo 20261201000000_second ;;
      *'pg_database_size'*) echo "${FAKE_SIZE:-1000}" ;;
      *"SELECT count(*) FROM pg_database WHERE datname = '"*)
        name=${all##*datname = \'} name=${name%\'*}
        [[ -f $FAKE/databases/$name ]] && echo 1 || echo 0 ;;
      *'CREATE DATABASE '*)
        name=${all##*CREATE DATABASE } name=${name%% *}
        [[ ! -f $FAKE/running ]] || { echo 'ERROR: database is being accessed by other users' >&2; exit 1; }
        cp "$FAKE/databases/shipkeep" "$FAKE/databases/$name" ;;
      *'RENAME TO shipkeep')
        [[ ! -f $FAKE/running ]] || exit 1
        # One transaction: both names, or neither.
        read -r aside copy < <(sed -E 's/.*shipkeep RENAME TO ([a-z0-9_]+) --command=ALTER DATABASE ([a-z0-9_]+) RENAME TO shipkeep$/\1 \2/' <<<"$all")
        [[ -f $FAKE/databases/$copy && ! -e $FAKE/databases/$aside ]] || exit 1
        mv "$FAKE/databases/shipkeep" "$FAKE/databases/$aside" && mv "$FAKE/databases/$copy" "$FAKE/databases/shipkeep" ;;
      *'DROP DATABASE IF EXISTS '*)
        name=${all##*IF EXISTS } name=${name%% *}
        rm -f "$FAKE/databases/${name:?}" ;;
      *'SELECT datname FROM pg_database'*) (cd "$FAKE/databases" && ls | grep '_upgrade_' || true) ;;
      *'SELECT 1') echo 1 ;;
      *) echo "unexpected SQL: $all" >&2; exit 1 ;;
    esac ;;
  *) echo "unexpected: $all" >&2; exit 1 ;;
esac
FAKE
# systemd: it runs the service with nothing of the caller's environment, which the script has dropped.
cat >"$work/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$FAKE/calls"
[[ $* == --version ]] && { echo "systemd ${FAKE_SYSTEMD_VERSION:-255} (255.4-1ubuntu8)"; exit 0; }
[[ $* == 'start shipkeep-upgrade.service' ]] || exit 0
. "$FAKE_SERVICE"
"$SHIPKEEP_UPGRADE_PROGRAM" --requested --dir "$FAKE_DIR"
FAKE
printf '#!/usr/bin/env bash\nexec sleep 60\n' >"$work/bin/journalctl"
chmod +x "$work/bin/docker" "$work/bin/systemctl" "$work/bin/journalctl" "$work/bin/install" "$work/bin/mv"
export PATH="$work/bin:$PATH" FAKE=$work/fake FAKE_DIR=$work/opt FAKE_SERVICE=$work/service FAKE_CUT='' SHIPKEEP_UPGRADE_HEALTHY_SECONDS=2
export SHIPKEEP_UPGRADE_ASKED=$work/agent SHIPKEEP_UPGRADE_ANSWERS=$work/answers SHIPKEEP_UPGRADE_UNITS=$work/units
export SHIPKEEP_UPGRADE_PROGRAM=$work/libexec/shipkeep-upgrade SHIPKEEP_UPGRADE_SYSTEMD=$work SHIPKEEP_UPGRADE_LOCK_SECONDS=5
for name in "${!SHIPKEEP_UPGRADE_@}"; do printf 'export %s=%q\n' "$name" "${!name}"; done >"$FAKE_SERVICE"

files=(compose.yml compose.single-machine.yml Caddyfile registry.yml backup.sh registry-gc.sh watch.sh)
# The bundles of some releases: 0.2.0 changes the Caddyfile too, and 0.2.1 does not know the database.
bundle() {
  bash deploy/control-plane/build-bundle.sh "$1" "$2" "$work/archives" >/dev/null
  mkdir -p "$work/$1"
  tar -xzf "$work/archives/shipkeep-control-plane_$1.tar.gz" -C "$work/$1" --strip-components 1
}
bundle 0.1.0 "$old"
bundle 0.2.0 "$new"
bundle 0.0.9 "example.com/shipkeep:0.0.9@sha256:$(digest c)"
bundle 0.2.1 "example.com/shipkeep:0.2.1@sha256:$(digest d)"
printf '# of 0.2.0\n' >>"$work/0.2.0/Caddyfile"
tar -czf "$work/request.tar.gz" -C "$work" --transform 's/^0.2.0/shipkeep-control-plane/' 0.2.0

# An installation of 0.1.0 that runs, as its installer left it, or as the betas did, without a service.
installed() {
  local folder
  for folder in opt fake agent answers units libexec; do as_root rm -rf -- "${work:?}/$folder"; done
  mkdir -p "$work/opt" "$work/fake/databases" "$work/agent" "$work/units"
  local file
  for file in "${files[@]}"; do cp -p "$work/0.1.0/$file" "$work/opt/$file"; done
  printf 'SHIPKEEP_DOMAIN=shipkeep.example.com\n' >"$work/opt/.env"
  printf 'data of 0.1.0\n' >"$work/fake/databases/shipkeep"
  printf '%s\n' "$old" >"$work/fake/image"
  echo open >"$work/fake/held"
  : >"$work/fake/running"
  : >"$work/fake/calls"
  [[ ${1:-} != as-a-beta ]] || return 0
  as_root bash "$work/0.1.0/upgrade.sh" --enable --dir "$work/opt" >/dev/null || die 'the service was not set up'
  : >"$work/fake/calls"
}
by_hand() { as_root bash "$work/0.2.0/upgrade.sh" --dir "$work/opt" >"$work/output" 2>&1; }
run_service() { as_root "$SHIPKEEP_UPGRADE_PROGRAM" --requested --dir "$work/opt" >"$work/output" 2>&1; }
put_back() { printf '%s\n' "${1:-go back}" | as_root "$SHIPKEEP_UPGRADE_PROGRAM" --go-back --dir "$work/opt" >"$work/output" 2>&1; }
ask() {
  cp "${1:-$work/request.tar.gz}" "$work/agent/bundle.tar.gz"
  printf 'id=%s\nversion=%s\nsha256=%s\n' "$id" "${2:-0.2.0}" "$(sha256sum "$work/agent/bundle.tar.gz" | cut -d' ' -f1)" >"$work/agent/request"
}
answered() { [[ -f $work/answers/result ]] && printf 'id=%s\nstate=%s\ncause=%s\n' "$id" "$1" "$2" | cmp -s - "$work/answers/result"; }
databases() { (cd "$work/fake/databases" && printf '%s ' *); }
said() { cat "$work/answers/result" 2>/dev/null || printf 'nothing'; }
under_way() { as_root test -e "$work/opt/upgrades/state"; }
# The release, the data and every file as before the upgrade, whatever was set aside.
untouched() {
  [[ $(<"$work/fake/image") == "$old" && -f $work/fake/running && $(<"$work/fake/held") == open ]] || die "$1: 0.1.0 does not run"
  [[ $(databases) =~ ^shipkeep\ (shipkeep_(before|failed)_upgrade_[0-9]{14}\ )?$ ]] || die "$1: unexpected databases: $(databases)"
  [[ $(<"$work/fake/databases/shipkeep") == 'data of 0.1.0' ]] || die "$1: the data changed"
  local file
  for file in "${files[@]}"; do
    cmp -s "$work/0.1.0/$file" "$work/opt/$file" || die "$1: $file was not put back"
    [[ $(stat -c %a "$work/0.1.0/$file") == $(stat -c %a "$work/opt/$file") ]] || die "$1: the mode of $file changed"
  done
  ! under_way || die "$1: an upgrade is still under way"
}
upgraded() {
  [[ $(<"$work/fake/image") == "$new" && -f $work/fake/running && $(<"$work/fake/held") == open ]] || die "$1: 0.2.0 does not run"
  [[ $(<"$work/fake/databases/shipkeep") == $'data of 0.1.0\nchanged by 0.2.0' ]] || die "$1: unexpected data"
  [[ $(databases) =~ ^shipkeep\ shipkeep_before_upgrade_[0-9]{14}\ $ ]] || die "$1: the copy was not kept ($(databases))"
  local file
  for file in "${files[@]}"; do cmp -s "$work/0.2.0/$file" "$work/opt/$file" || die "$1: $file is not that of 0.2.0"; done
  ! under_way || die "$1: an upgrade is still under way"
}
line_of() { grep -n -m 1 -- "$1" "$work/fake/calls" | cut -d: -f1; }

# Versions, as semantic versioning orders them.
(
  # shellcheck source=/dev/null
  source deploy/control-plane/upgrade.sh
  set +e
  while read -r first second; do
    older "$first" "$second" || die "$first is not older than $second"
    ! older "$second" "$first" || die "$second is older than $first"
  done <<<'0.1.0-beta.3 0.1.0-beta.4
0.1.0-beta.9 0.1.0-beta.10
0.1.0-alpha.8 0.1.0-beta.1
0.1.0-beta.10 0.1.0
0.1.0 0.1.1-beta.1
0.9.0 0.10.0'
  ! older 0.1.0 0.1.0
) || exit 1

# By hand, from the bundle, on an installation of before upgrade.sh: the service first, which does the
# work; then the images, the copy with the control plane stopped, the new release on hold, and only
# then open.
installed as-a-beta
by_hand || die 'an upgrade by hand failed'
upgraded 'by hand'
start=$(line_of '^systemctl start shipkeep-upgrade.service') enable=$(line_of '^systemctl enable --quiet --now shipkeep-upgrade.path shipkeep-upgrade.timer')
pull=$(line_of ' pull --quiet') stop=$(line_of ' stop --timeout 30 control-plane') copy=$(line_of 'CREATE DATABASE')
hold=$(line_of '^\[hold\] .* up -d control-plane$') open=$(line_of '^compose .* up -d$') caddy=$(line_of 'force-recreate caddy')
((enable < start && start < pull && pull < stop && stop < copy && copy < hold && hold < open && open < caddy)) || die "unexpected order: $(<"$work/fake/calls")"
! grep -q 'force-recreate registry' "$work/fake/calls" || die 'the registry was created again without a reason'
grep -qxF "PathExists=$work/agent/request" "$work/units/shipkeep-upgrade.path" || die 'the path unit watches something else'
grep -qxF "ExecStart=$work/libexec/shipkeep-upgrade --requested --dir $work/opt" "$work/units/shipkeep-upgrade.service" || die 'the service runs something else'
# A run a signal stops starts again a minute later, to finish what was cut short; an exit never does.
grep -qxF 'Restart=on-abnormal' "$work/units/shipkeep-upgrade.service" && grep -qxF 'RestartSec=1min' "$work/units/shipkeep-upgrade.service" ||
  die 'a killed upgrade would leave the control plane closed until someone acts'
# An older systemd refuses Restart= on a oneshot service: the unit leaves it out there.
FAKE_SYSTEMD_VERSION=239 as_root bash "$work/libexec/shipkeep-upgrade" --enable --dir "$work/opt" >"$work/output" 2>&1 || die 'enable failed on an older systemd'
! grep -q '^Restart=' "$work/units/shipkeep-upgrade.service" || die 'an older systemd would refuse the unit'
as_root bash "$work/libexec/shipkeep-upgrade" --enable --dir "$work/opt" >"$work/output" 2>&1 || die 'enable failed'
[[ ! -e $work/opt/upgrade.sh ]] || die 'the script is among the files an upgrade replaces'
# Again: refused, and nothing is stopped.
: >"$work/fake/calls"
if by_hand; then die 'the same release was installed twice'; fi
! grep -q ' stop ' "$work/fake/calls" || die 'the control plane was stopped for the same release'
# A service that cannot begin: the command says so instead of waiting, and leaves nothing behind that
# the timer would install one night.
installed
as_root install -d -m 0700 "$work/opt/upgrades"
printf 'phase=unknown\n' | as_root tee "$work/opt/upgrades/state" >/dev/null
if by_hand; then die 'a service that cannot begin was said to be a success'; fi
! as_root test -e "$work/opt/upgrades/by-hand" || die 'a request nobody took was left for later'
! grep -q ' stop \| up ' "$work/fake/calls" || die 'a service that cannot begin changed something'
# On a system without systemd, the command does the work itself.
installed as-a-beta
(
  export SHIPKEEP_UPGRADE_SYSTEMD=$work/none
  by_hand
) || die 'an upgrade without systemd failed'
upgraded 'without systemd'
[[ ! -e $work/units/shipkeep-upgrade.path ]] || die 'units were written without systemd'

# Asked by the agent.
installed
ask
run_service || die 'a requested upgrade failed'
upgraded 'on request'
answered succeeded '' || die "unexpected answer: $(said)"
[[ ! -e $work/agent/request ]] || die 'the request was left: the service would run again'
[[ $(stat -c %a "$work/answers/result") == 644 ]] || die 'the agent cannot read the answer'
# The agent restarted meanwhile and asks for the same thing again: its answer stands.
: >"$work/fake/calls"
ask
run_service || die 'a request asked twice failed'
answered succeeded '' || die "a request asked twice changed its answer: $(said)"
! grep -q ' stop \| up ' "$work/fake/calls" || die 'a request asked twice changed something'
[[ ! -e $work/agent/request ]] || die 'a request asked twice was left'
# Run again without a request: nothing to do, and the copy stays its seven days.
run_service || die 'a run without a request failed'
! grep -q ' stop \| up ' "$work/fake/calls" || die 'a run without a request changed something'
upgraded 'a later run'
mv "$work/fake/databases/"shipkeep_before_upgrade_* "$work/fake/databases/shipkeep_before_upgrade_20200101000000"
cp "$work/fake/databases/shipkeep" "$work/fake/databases/shipkeep_failed_upgrade_20200101000000"
cp "$work/fake/databases/shipkeep" "$work/fake/databases/shipkeep_before_upgrade_mine"
run_service || die 'removing old copies failed'
[[ $(databases) == 'shipkeep shipkeep_before_upgrade_mine ' ]] || die "old copies were not removed, or too much was: $(databases)"

# Every failure before the release opens gives everything back, and says which.
fails() {
  local cause=$1 what=$2
  installed
  ask
  if (
    shift 2
    # shellcheck disable=SC2163 # NAME=value
    export "$@"
    run_service
  ); then die "$what: reported as a success"; fi
  untouched "$what"
  answered rolled_back "$cause" || die "$what: unexpected answer: $(said)"
}
fails migration_failed 'a migration that fails' "FAKE_BROKEN=$new"
fails check_failed 'a release that never answers' "FAKE_SICK=$new"
fails copy_failed 'a copy that fails' 'FAKE_FAIL=CREATE DATABASE'
fails copy_failed 'a control plane that does not stop' 'FAKE_FAIL= stop --timeout' FAKE_ONCE=1
fails copy_failed 'a file of the release that cannot be written' "FAKE_FAIL=$work/opt/registry.yml.new|" FAKE_ONCE=1
fails copy_failed 'a disk that fills up' "FAKE_FAIL=$work/opt/upgrades/state.new $work/opt/upgrades/state|" FAKE_ONCE=1 FAKE_SKIP=1

# Going back that fails half-way changes no data, says so, and is finished by the next run.
stuck() {
  local what=$1
  installed
  ask
  if (
    shift
    # shellcheck disable=SC2163 # NAME=value
    export "FAKE_BROKEN=$new" FAKE_ONCE=1 "$@"
    run_service
  ); then die "$what: reported as a success"; fi
  answered failed migration_failed || die "$what: unexpected answer: $(said)"
  under_way || die "$what: the upgrade was forgotten"
  grep -qFx 'data of 0.1.0' "$work/fake/databases/"shipkeep_before_upgrade_* 2>/dev/null ||
    [[ $(<"$work/fake/databases/shipkeep") == 'data of 0.1.0' ]] || die "$what: the copy was lost: $(databases)"
  ! grep -qFx 'changed by 0.2.0' "$work/fake/databases/"shipkeep_before_upgrade_* 2>/dev/null || die "$what: the copy was changed"
  run_service || die "$what: the next run did not finish"
  untouched "$what, then again"
  answered rolled_back interrupted || die "$what: unexpected answer after the next run: $(said)"
}
stuck 'a database that nobody can tell is there' "FAKE_FAIL=datname = 'shipkeep_before"
stuck 'a file of before that cannot be put back' "FAKE_FAIL= $work/opt/compose.yml.new|" FAKE_SKIP=1
stuck 'a rename that fails' 'FAKE_FAIL=RENAME TO shipkeep|'
stuck 'a PostgreSQL that does not start' 'FAKE_FAIL= up -d postgres'

# Once a release is open, people use it: whatever fails then, nothing they wrote is taken back.
installed
ask
(
  export FAKE_NEIGHBOUR=1
  run_service
) || die 'another container that does not start undid an upgrade'
upgraded 'another container that does not start'
answered succeeded '' || die "unexpected answer: $(said)"
installed
ask
if (
  export "FAKE_SHUT=$new"
  run_service
); then die 'a release that did not open was said to be a success'; fi
answered failed start_failed || die "unexpected answer: $(said)"
printf 'written by people\n' >>"$work/fake/databases/shipkeep"
if (
  export "FAKE_SHUT=$new"
  run_service
); then die 'a release that still does not open was said to be a success'; fi
grep -q -- '--go-back' "$work/output" || die 'the way back was not said'
run_service || die 'a release that opens at last was said to have failed'
[[ $(<"$work/fake/databases/shipkeep") == $'data of 0.1.0\nchanged by 0.2.0\nwritten by people' && $(<"$work/fake/image") == "$new" ]] || die 'what people wrote was taken back'
answered succeeded '' || die "unexpected answer: $(said)"

# Going back later is asked for, with the words, and what was written since is set aside.
if put_back 'yes'; then die 'the release of before was put back without the words'; fi
[[ $(<"$work/fake/image") == "$new" ]] || die 'a refusal to go back changed something'
put_back || die 'going back failed'
untouched 'going back later'
[[ $(<"$work/fake/databases/"shipkeep_failed_upgrade_*) == $'data of 0.1.0\nchanged by 0.2.0\nwritten by people' ]] || die 'what was written since was lost'
if put_back; then die 'there was nothing to go back from'; fi
untouched 'going back twice'

# Refused before anything is stopped.
refuses() {
  local cause=$1 what=$2
  if run_service; then die "$what: accepted"; fi
  ! grep -q ' stop \| up ' "$work/fake/calls" || die "$what: something was stopped or started"
  untouched "$what"
  answered refused "$cause" || die "$what: unexpected answer: $(said)"
}
installed && ask && FAKE_FAIL=' pull ' refuses pull_failed 'images that cannot be downloaded'
installed && ask && FAKE_SIZE=9000000000000000 refuses no_room 'a disk without room'
installed && ask && FAKE_FILES="$work/opt/compose.yml,$work/opt/mine.yml" refuses other_files 'another Compose file'
installed && ask && FAKE_FAIL="$work/opt/upgrades/state.new" refuses no_room 'progress that cannot be written'
installed && ask && rm "$work/fake/running"
if run_service; then die 'a stopped control plane was upgraded'; fi
answered refused not_running || die "a stopped control plane was not said: $(said)"
installed && ask "$work/archives/shipkeep-control-plane_0.0.9.tar.gz" 0.0.9 && refuses older_release 'an older version'
installed && ask "$work/archives/shipkeep-control-plane_0.2.1.tar.gz" 0.2.1 && refuses older_release 'a release that does not know the database'
installed && ask "$work/request.tar.gz" 0.3.0 && refuses invalid_bundle 'a bundle of another version'
installed && ask && printf 'x' >>"$work/agent/bundle.tar.gz" && refuses invalid_bundle 'a bundle changed after its check'
# A file changed by hand stops a request, not a person, who is told.
installed && ask && printf '# mine\n' >>"$work/opt/Caddyfile"
if run_service; then die 'a file changed by hand was replaced on request'; fi
answered refused files_changed || die "the changed file was not the reason: $(said)"
grep -q Caddyfile "$work/output" || die 'the changed file was not named'
by_hand || die 'an upgrade by hand failed beside a changed file'
grep -q 'changed by hand.*Caddyfile' "$work/output" || die 'the changed file was not said'
as_root grep -rqF '# mine' "$work/opt/upgrades/" || die 'the changed file was not kept'
# A backup under way, which holds the lock, is waited for, then nothing changes.
installed && ask
as_root install -d -m 0700 "$work/opt/upgrades"
as_root flock --shared "$work/opt/upgrades/lock" sleep 30 &
holder=$!
sleep 1
if (
  export SHIPKEEP_UPGRADE_LOCK_SECONDS=1
  run_service
); then die 'an upgrade ran beside a backup'; fi
untouched 'beside a backup'
[[ -e $work/agent/request ]] || die 'the request was lost while a backup ran'
kill "$holder" 2>/dev/null || true
wait "$holder" 2>/dev/null || true

# Hostile requests: nothing of them is followed or obeyed, and the request does not stay.
hostile() {
  if run_service; then die "$1: accepted"; fi
  untouched "$1"
  [[ ! -e $work/agent/request && ! -L $work/agent/request ]] || die "$1: the request was left"
  [[ ! -e $work/answers/result ]] || die "$1: answered: $(said)"
}
installed && ask && printf 'secret of root\n' >"$work/secret" && ln -sf "$work/secret" "$work/agent/request" && hostile 'a request that is a link'
! grep -q 'secret of root' "$work/output" || die 'a linked file was printed'
installed && ask && ln -sf "$work/secret" "$work/agent/bundle.tar.gz" && hostile 'a bundle that is a link'
installed && ask && rm "$work/agent/request" && mkfifo "$work/agent/request" && hostile 'a request that is a pipe'
# shellcheck disable=SC2016 # $(…) is the input under test
for line in 'id=../../etc' 'id=$(touch /tmp/x)' 'version=0.2.0;reboot' 'version=../0.2.0' 'PATH=/tmp' 'sha256=x'; do
  installed && ask && sed -i "/^${line%%=*}=/d" "$work/agent/request" && printf '%s\n' "$line" >>"$work/agent/request"
  hostile "the line $line"
done
installed && ask && head -c 600 /dev/zero | tr '\0' a >>"$work/agent/request" && hostile 'a request that is too long'
# An archive with a link in place of a file, or without one.
mkdir -p "$work/evil" && cp -r "$work/0.2.0" "$work/evil/shipkeep-control-plane" && ln -sf "$work/secret" "$work/evil/shipkeep-control-plane/backup.sh"
tar -czf "$work/evil.tar.gz" -C "$work/evil" shipkeep-control-plane
installed && ask "$work/evil.tar.gz" && refuses invalid_bundle 'a bundle that holds a link'
rm "$work/evil/shipkeep-control-plane/backup.sh" && tar -czf "$work/evil.tar.gz" -C "$work/evil" shipkeep-control-plane
installed && ask "$work/evil.tar.gz" && refuses invalid_bundle 'a bundle that misses a file'

# A power cut before or after each command that changes something: the next run ends it, on one side or
# the other, never between. What was checked is opened; the rest goes back.
cut_short() {
  local when=$1 expected=$2
  installed
  ask
  if (
    export FAKE_CUT=$when
    # shellcheck disable=SC2163 # NAME=value
    [[ -z ${3:-} ]] || export "$3"
    run_service
  ); then die "cut $when: the run did not stop"; fi
  under_way || die "cut $when: nothing was recorded"
  # An interrupted upgrade that is finished, on either side, is no failure of the run that does it.
  run_service || die "cut $when: the next run failed"
  "$expected" "cut $when"
  if [[ $expected == upgraded ]]; then answered succeeded ''; else answered rolled_back interrupted; fi || die "cut $when: unexpected answer: $(said)"
}
for when in before after; do
  for step in ' stop --timeout 30 control-plane' 'CREATE DATABASE' ' up -d control-plane' \
    "mv -- $work/opt/compose.yml.new" "mv -- $work/opt/watch.sh.new" "mv -- $work/opt/.release-files.new"; do
    cut_short "$when:$step" untouched
  done
  # From its opening on, the release was checked.
  for step in ' up -d|' ' --force-recreate caddy'; do cut_short "$when:$step" upgraded; done
  # While it goes back, after a failure.
  for step in "install -m 644 -- $work/opt/upgrades/" ' up -d postgres' 'RENAME TO shipkeep|' ' up -d|'; do
    cut_short "$when:$step" untouched "FAKE_BROKEN=$new"
  done
done
# The first upgrade of a beta, by hand, has the same net, and the same command finishes it.
installed as-a-beta
if (
  export FAKE_CUT='after:CREATE DATABASE'
  by_hand
); then die 'a first upgrade cut short was said to be a success'; fi
under_way || die 'a first upgrade cut short was not recorded'
run_service || die 'the service did not finish a first upgrade cut short'
untouched 'a first upgrade cut short'
installed as-a-beta
if (
  export FAKE_CUT='before: up -d|'
  by_hand
); then die 'an opening cut short was said to be a success'; fi
by_hand || die 'the same command did not finish an opening cut short'
upgraded 'an opening finished by hand'

# Asked to stop, it goes back first, at once.
installed
ask
if (
  export FAKE_SIGNAL=TERM FAKE_CUT='after: up -d control-plane'
  run_service
); then die 'a stopped upgrade was said to be a success'; fi
untouched 'asked to stop'
answered rolled_back interrupted || answered rolled_back migration_failed || die "asked to stop: unexpected answer: $(said)"
printf 'Upgrade checks passed.\n'
