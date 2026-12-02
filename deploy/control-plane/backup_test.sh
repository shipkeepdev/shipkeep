#!/usr/bin/env bash
# backup.sh create, with Docker replaced by a stand-in: the name a file archive gets (#580), what
# the archive binds, and what a refusal leaves.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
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
  *' exec -T postgres psql '*) printf '20261127120000_registry_grants\n' ;;
  *' exec -T postgres pg_dump '*) printf 'PGDMP fake dump\n' ;;
  *' backup create '*)
    cat >/dev/null
    [[ -z ${FAKE_FAIL:-} ]] || exit 1
    printf 'archive named %s\n' "${*: -1}" ;;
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
