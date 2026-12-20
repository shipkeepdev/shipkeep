#!/usr/bin/env bash
# upgrade.sh, with Docker replaced by a stand-in that keeps databases as files: what an upgrade does in
# which order, and that every failure, and a power cut at every step, gives back the release, the
# database and the files of before. upgrade_real_test.sh runs it on real containers.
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
trap 'as_root rm -rf -- "$work"' EXIT
die() {
  printf 'FAILED: %s\n' "$1" >&2
  [[ ! -s $work/output ]] || sed 's/^/  | /' "$work/output" >&2
  exit 1
}

digest() { printf '%64s' "$1" | tr ' ' "$1"; }
old=example.com/shipkeep:0.1.0@sha256:$(digest a) new=example.com/shipkeep:0.2.0@sha256:$(digest b)
id=0190f5a8-7b1c-7e2d-8f3a-0000000000c1
install -d "$work/bin"
cat >"$work/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# Run as root by a script that writes for root alone: the test reads these files as another user.
umask 022
# The stand-in: $FAKE/databases holds one file per database, $FAKE/image the control plane that runs.
all="$*"
printf '%s%s\n' "${SHIPKEEP_HOLD:+[hold] }" "${all//"$FAKE_DIR"/DIR}" >>"$FAKE/calls"
# The script may have called this through `timeout`.
upgrade_process() {
  local process=$PPID
  while ! tr '\0' ' ' <"/proc/$process/cmdline" | grep -q '^bash [^ ]*/upgrade.sh '; do process=$(awk '/^PPid:/ {print $2}' "/proc/$process/status"); done
  printf '%s' "$process"
}
# A power cut: the script dies before this command does anything, or just after.
# FAKE_CUT is before:TEXT or after:TEXT, where | is the end of the command.
power_cut() { [[ $FAKE_CUT != "$1:"* || "$all|" != *"${FAKE_CUT#*:}"* ]] || { kill -KILL "$(upgrade_process)"; exit 1; }; }
trap 'power_cut after' EXIT
power_cut before
[[ -z ${FAKE_FAIL:-} || $all != *"$FAKE_FAIL"* ]] || exit 1
last_file() { grep -oE -- '--file [^ ]+/compose.yml' <<<"$all" | head -n 1 | cut -d' ' -f2; }
case $all in
  *' ps --all --quiet postgres' | *' ps --quiet postgres') echo aa01 ;;
  *' ps --all --quiet control-plane') echo aa02 ;;
  'inspect --format '*config_files*) printf '%s\n' "${FAKE_FILES:-$FAKE_DIR/compose.yml}" ;;
  'inspect --format '*)
    image=$(<"$FAKE/image") health=healthy
    [[ -f $FAKE/running ]] || { printf '%s exited none\n' "$image"; exit 0; }
    [[ $image != "${FAKE_SICK:-}" ]] || health=starting
    printf '%s running %s\n' "$image" "$health" ;;
  *' pull --quiet') ;;
  'run --rm --network none --entrypoint ls '*) printf '20261101000000_first\n%s' "$([[ $all == *:0.0.9@* ]] || printf '20261201000000_second\n')" ;;
  'volume inspect '*) printf '%s\n' "$FAKE" ;;
  *' stop --timeout 30 control-plane') rm -f "$FAKE/running" ;;
  *' logs '*) ;;
  *' up -d postgres') ;;
  *' up -d --no-deps --force-recreate '*) ;;
  *' up -d' | *' up -d control-plane')
    image=$(sed -n 's/^  image: \([a-z].*\)$/\1/p' "$(last_file)")
    printf '%s\n' "$image" >"$FAKE/image"
    [[ $image != *:0.2.0@* ]] || grep -qFx 'changed by 0.2.0' "$FAKE/databases/shipkeep" || printf 'changed by 0.2.0\n' >>"$FAKE/databases/shipkeep"
    [[ $image != "${FAKE_BROKEN:-}" ]] || exit 1
    : >"$FAKE/running" ;;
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
        [[ -f $FAKE/databases/$copy ]] || exit 1
        mv "$FAKE/databases/shipkeep" "$FAKE/databases/$aside" && mv "$FAKE/databases/$copy" "$FAKE/databases/shipkeep" ;;
      *'DROP DATABASE IF EXISTS '*)
        name=${all##*IF EXISTS } name=${name%% *}
        rm -f "$FAKE/databases/$name" ;;
      *'SELECT datname FROM pg_database'*) (cd "$FAKE/databases" && ls | grep '^shipkeep_before_upgrade_' || true) ;;
      *'SELECT 1') echo 1 ;;
      *) echo "unexpected SQL: $all" >&2; exit 1 ;;
    esac ;;
  *) echo "unexpected: $all" >&2; exit 1 ;;
esac
FAKE
cat >"$work/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$FAKE/calls"
FAKE
chmod +x "$work/bin/docker" "$work/bin/systemctl"
export PATH="$work/bin:$PATH" FAKE=$work/fake FAKE_DIR=$work/opt FAKE_CUT='' SHIPKEEP_UPGRADE_HEALTHY_SECONDS=2
export SHIPKEEP_UPGRADE_ASKED=$work/agent SHIPKEEP_UPGRADE_ANSWERS=$work/answers SHIPKEEP_UPGRADE_UNITS=$work/units SHIPKEEP_UPGRADE_SYSTEMD=$work

# The bundles of two releases: the second changes the Caddyfile too.
bundle() {
  bash deploy/control-plane/build-bundle.sh "$1" "$2" "$work/archives" >/dev/null
  mkdir -p "$work/$1"
  tar -xzf "$work/archives/shipkeep-control-plane_$1.tar.gz" -C "$work/$1" --strip-components 1
}
bundle 0.1.0 "$old"
bundle 0.2.0 "$new"
bundle 0.0.9 "example.com/shipkeep:0.0.9@sha256:$(digest c)"
printf '# of 0.2.0\n' >>"$work/0.2.0/Caddyfile"
tar -czf "$work/request.tar.gz" -C "$work" --transform 's/^0.2.0/shipkeep-control-plane/' 0.2.0

# An installation of 0.1.0 that runs, as its installer left it.
installed() {
  as_root rm -rf -- "$work/opt" "$work/fake" "$work/agent" "$work/answers" "$work/units"
  mkdir -p "$work/opt" "$work/fake/databases" "$work/agent" "$work/units"
  local file
  for file in compose.yml compose.single-machine.yml Caddyfile registry.yml backup.sh registry-gc.sh watch.sh upgrade.sh; do
    cp -p "$work/0.1.0/$file" "$work/opt/$file"
  done
  printf 'SHIPKEEP_DOMAIN=shipkeep.example.com\n' >"$work/opt/.env"
  printf 'data of 0.1.0\n' >"$work/fake/databases/shipkeep"
  printf '%s\n' "$old" >"$work/fake/image"
  : >"$work/fake/running"
  : >"$work/fake/calls"
  as_root bash "$work/opt/upgrade.sh" --enable >/dev/null || die 'the units were not written'
  : >"$work/fake/calls"
}
by_hand() { as_root bash "$work/0.2.0/upgrade.sh" --dir "$work/opt" >"$work/output" 2>&1; }
run_service() { as_root bash "$work/opt/upgrade.sh" --requested >"$work/output" 2>&1; }
ask() {
  cp "${1:-$work/request.tar.gz}" "$work/agent/bundle.tar.gz"
  printf 'id=%s\nversion=%s\nsha256=%s\n' "$id" "${2:-0.2.0}" "$(sha256sum "$work/agent/bundle.tar.gz" | cut -d' ' -f1)" >"$work/agent/request"
}
answered() { [[ -f $work/answers/result ]] && printf 'id=%s\nstate=%s\ncause=%s\n' "$id" "$1" "$2" | cmp -s - "$work/answers/result"; }
databases() { (cd "$work/fake/databases" && printf '%s ' *); }
# The release, the data and every file as before the upgrade, and nothing else left.
untouched() {
  [[ $(<"$work/fake/image") == "$old" && -f $work/fake/running ]] || die "$1: 0.1.0 does not run"
  [[ $(databases) == 'shipkeep ' && $(<"$work/fake/databases/shipkeep") == 'data of 0.1.0' ]] || die "$1: the data changed ($(databases))"
  local file
  for file in compose.yml compose.single-machine.yml Caddyfile registry.yml backup.sh registry-gc.sh watch.sh upgrade.sh; do
    cmp -s "$work/0.1.0/$file" "$work/opt/$file" || die "$1: $file was not put back"
    [[ $(stat -c %a "$work/0.1.0/$file") == $(stat -c %a "$work/opt/$file") ]] || die "$1: the mode of $file changed"
  done
  ! as_root test -e "$work/opt/upgrades/state" || die "$1: an upgrade is still under way"
}
upgraded() {
  [[ $(<"$work/fake/image") == "$new" && -f $work/fake/running ]] || die "$1: 0.2.0 does not run"
  [[ $(<"$work/fake/databases/shipkeep") == $'data of 0.1.0\nchanged by 0.2.0' ]] || die "$1: unexpected data"
  [[ $(databases) =~ ^shipkeep\ shipkeep_before_upgrade_[0-9]{14}\ $ ]] || die "$1: the copy was not kept ($(databases))"
  cmp -s "$work/0.2.0/compose.yml" "$work/opt/compose.yml" || die "$1: compose.yml is not that of 0.2.0"
  cmp -s "$work/0.2.0/Caddyfile" "$work/opt/Caddyfile" || die "$1: the Caddyfile is not that of 0.2.0"
  ! as_root test -e "$work/opt/upgrades/state" || die "$1: an upgrade is still under way"
}
line_of() { grep -n -m 1 -- "$1" "$work/fake/calls" | cut -d: -f1; }

# By hand, from the bundle: the images first, then the copy with the control plane stopped, then the new
# release on hold, and only then open.
installed
by_hand || die 'an upgrade by hand failed'
upgraded 'by hand'
pull=$(line_of ' pull --quiet') stop=$(line_of ' stop --timeout 30 control-plane') copy=$(line_of 'CREATE DATABASE')
hold=$(line_of '^\[hold\] .* up -d control-plane$') open=$(line_of '^compose .* up -d$') caddy=$(line_of 'force-recreate caddy')
((pull < stop && stop < copy && copy < hold && hold < open && open < caddy)) || die "unexpected order: $(<"$work/fake/calls")"
! grep -q 'force-recreate registry' "$work/fake/calls" || die 'the registry was created again without a reason'
grep -q '/units/shipkeep-upgrade.path\|enable --quiet --now shipkeep-upgrade.path' "$work/fake/calls" || die 'the units were not enabled'
grep -qxF "PathExists=$work/agent/request" "$work/units/shipkeep-upgrade.path" || die 'the path unit watches something else'
grep -qxF "ExecStart=$work/opt/upgrade.sh --requested" "$work/units/shipkeep-upgrade.service" || die 'the service runs something else'
# Again: refused, and nothing is stopped.
: >"$work/fake/calls"
if by_hand; then die 'the same release was installed twice'; fi
grep -q 'already runs 0.2.0' "$work/output" || die 'the same release was refused for another reason'
! grep -q ' stop ' "$work/fake/calls" || die 'the control plane was stopped for the same release'

# Asked by the agent.
installed
ask
run_service || die 'a requested upgrade failed'
upgraded 'on request'
answered succeeded '' || die "unexpected answer: $(<"$work/answers/result")"
[[ ! -e $work/agent/request ]] || die 'the request was left: the service would run again'
[[ $(stat -c %a "$work/answers/result") == 644 ]] || die 'the agent cannot read the answer'
# Run again without a request: nothing to do, and the copy stays its seven days.
: >"$work/fake/calls"
run_service || die 'a run without a request failed'
! grep -q ' stop \| up ' "$work/fake/calls" || die 'a run without a request changed something'
upgraded 'a later run'
mv "$work/fake/databases/"shipkeep_before_upgrade_* "$work/fake/databases/shipkeep_before_upgrade_20200101000000"
run_service || die 'removing an old copy failed'
[[ $(databases) == 'shipkeep ' ]] || die 'an old copy was not removed'

# Every failure gives everything back, and says which.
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
  answered rolled_back "$cause" || die "$what: unexpected answer: $(<"$work/answers/result")"
}
fails migration_failed 'a migration that fails' "FAKE_BROKEN=$new"
fails check_failed 'a release that never answers' "FAKE_SICK=$new"
fails copy_failed 'a copy that fails' 'FAKE_FAIL=CREATE DATABASE'

# Refused before anything is stopped.
refuses() {
  local cause=$1 what=$2
  if run_service; then die "$what: accepted"; fi
  ! grep -q ' stop \| up ' "$work/fake/calls" || die "$what: something was stopped or started"
  untouched "$what"
  answered refused "$cause" || die "$what: unexpected answer: $(cat "$work/answers/result" 2>/dev/null)"
}
installed && ask && FAKE_FAIL=' pull ' refuses pull_failed 'images that cannot be downloaded'
installed && ask && FAKE_SIZE=9000000000000000 refuses no_room 'a disk without room'
installed && ask && FAKE_FILES="$work/opt/compose.yml,$work/opt/mine.yml" refuses other_files 'another Compose file'
installed && ask && rm "$work/fake/running"
if run_service; then die 'a stopped control plane was upgraded'; fi
answered refused not_running || die 'a stopped control plane was not said'
installed && ask "$work/archives/shipkeep-control-plane_0.0.9.tar.gz" 0.0.9 && refuses older_release 'an older release'
installed && ask "$work/request.tar.gz" 0.3.0 && refuses invalid_bundle 'a bundle of another version'
installed && ask && printf 'x' >>"$work/agent/bundle.tar.gz" && refuses invalid_bundle 'a bundle changed after its check'
# A file changed by hand stops a request, not a person, who is told.
installed && ask && printf '# mine\n' >>"$work/opt/Caddyfile"
if run_service; then die 'a file changed by hand was replaced on request'; fi
answered refused files_changed || die 'the changed file was not the reason'
grep -q Caddyfile "$work/output" || die 'the changed file was not named'
by_hand || die 'an upgrade by hand failed beside a changed file'
grep -q 'changed by hand.*Caddyfile' "$work/output" || die 'the changed file was not said'
as_root grep -rqF '# mine' "$work/opt/upgrades/" || die 'the changed file was not kept'

# Hostile requests: nothing of them is followed or obeyed, and the request does not stay.
hostile() {
  if run_service; then die "$1: accepted"; fi
  untouched "$1"
  [[ ! -e $work/agent/request && ! -L $work/agent/request ]] || die "$1: the request was left"
  [[ ! -e $work/answers/result ]] || die "$1: answered: $(<"$work/answers/result")"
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
  as_root test -e "$work/opt/upgrades/state" || die "cut $when: nothing was recorded"
  if [[ $expected == upgraded ]]; then
    run_service || die "cut $when: the next run failed"
    upgraded "cut $when"
    answered succeeded ''
  else
    if run_service; then die "cut $when: going back was said to be a success"; fi
    untouched "cut $when"
    answered rolled_back interrupted
  fi || die "cut $when: unexpected answer: $(cat "$work/answers/result")"
}
for when in before after; do
  for step in ' stop --timeout 30 control-plane' 'CREATE DATABASE' ' up -d control-plane'; do cut_short "$when:$step" untouched; done
  # From its opening on, the release was checked.
  for step in ' up -d|' ' --force-recreate caddy'; do cut_short "$when:$step" upgraded; done
  # While it goes back, after a failure.
  for step in ' up -d postgres' 'RENAME TO shipkeep|' 'DROP DATABASE' ' up -d|'; do
    cut_short "$when:$step" untouched "FAKE_BROKEN=$new"
  done
done
printf 'Upgrade checks passed.\n'
