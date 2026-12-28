#!/usr/bin/env bash
# Checks of the control plane installer that need no root: input boundaries, refusals, the
# settings file read back by Docker Compose from a real container, and the release bundle.
set -euo pipefail
cd "$(dirname "$0")/../.."
((EUID != 0)) || { printf 'Run these checks as a regular user: they rely on the sudo refusal.\n' >&2; exit 1; }
installer=deploy/control-plane/install.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
secret='S3cret-never-printed'
long=$(printf 'a%.0s' {1..300})
die() {
  printf 'FAILED: %s\n' "$1" >&2
  exit 1
}

# Invalid options stop before the sudo check and before any question, also under bash -x.
refuse() {
  local expected=$1
  shift
  if printf '%s\n' "$secret" | bash -x "$installer" "$@" >"$work/output" 2>&1; then die "accepted: $*"; fi
  grep -q -- "$expected" "$work/output" || die "no '$expected' for: $*"
  ! grep -q -- "$secret" "$work/output" || die "the password was printed for: $*"
  # Only the line that turns tracing off may be traced.
  (($(grep -c '^+' "$work/output") <= 1)) || die "the run was traced for: $*"
}
# shellcheck disable=SC2016
for directory in relative/path /opt/../etc /opt/./shipkeep / /opt/shipkeep/ /opt//shipkeep '/opt/ship keep' '/opt/$(id)' "/opt/shipkeep'" $'/opt/shipkeep\nx' "/opt/$long"; do
  refuse 'Invalid directory' --dir "$directory"
done
# shellcheck disable=SC2016
for domain in shipkeep 1.2.3.4 Shipkeep.Example.com a..example.com -a.example.com a-.example.com '$(id).example.com' "example.com'" $'example.com\nx' 'a b.example.com' ../example.com 'example.com;id' "${long:0:64}.example.com" "${long:0:63}.${long:0:63}.${long:0:63}.${long:0:60}.com"; do
  refuse 'Invalid domain' --domain "$domain"
done
# shellcheck disable=SC2016
for host in 'smtp host' '$(id)' "smtp.example.com'" -smtp.example.com 'smtp.example.com;id' $'smtp.example.com\nx' "$long"; do
  refuse 'Invalid SMTP host' --smtp-host "$host"
done
for port in 0 65536 465x -1 999999 '4 65'; do
  refuse 'Invalid SMTP port' --smtp-port "$port"
done
for address in shipkeep 'a@b c' "a@example.com'" 'a b@example.com' $'a@example.com\nBcc: b@example.com' "$long@example.com" 'a@example.com>'; do
  refuse 'Invalid sender address' --smtp-from "$address"
done
for address in owner 'owner@' '@example.com' 'a b@example.com' "owner@example.com'" $'owner@example.com\n--dir' 'owner@example.com;id' "$long@example.com" owner..ops@example.com owner@localhost; do
  refuse 'Invalid email address' --email "$address"
done
refuse 'Invalid SMTP user' --smtp-user $'user\nname'
refuse 'Invalid SMTP user' --smtp-user "$long"
refuse 'Unknown option' --image example.com/other:1
refuse 'Missing option value' --domain
# A resumed run takes its settings from the interrupted one, never from options.
refuse 'Invalid --resume' --resume no
refuse 'Invalid --resume' --resume "yes;id"
refuse 'Give --resume yes with --dir only' --resume yes --domain shipkeep.example.com
refuse 'Give --resume yes with --dir only' --resume yes --smtp-user ''
refuse 'Run with sudo' --resume yes --dir /opt/shipkeep
# Except the builds' size of a single machine, which a run refused for it changes on resuming (#572).
refuse 'Run with sudo' --resume yes --dir /opt/shipkeep --build-disk 20
# A migration of the single machine's server part (#569) takes its settings from the installation,
# and only the builds' size as an option.
refuse 'Invalid --migrate' --migrate no
refuse 'Invalid --migrate' --migrate "yes;id"
refuse 'Give --migrate yes with --dir only' --migrate yes --domain shipkeep.example.com
refuse 'Give --migrate yes with --dir only' --migrate yes --resume yes
refuse 'Give --migrate yes with --dir only' --migrate yes --single-machine yes
refuse 'Give --migrate yes with --dir only' --migrate yes --smtp-user ''
refuse 'Run with sudo' --migrate yes --dir /opt/shipkeep
refuse 'Run with sudo' --migrate yes --dir /opt/shipkeep --build-disk 20
refuse 'Invalid --build-disk' --migrate yes --build-disk 4
# shellcheck disable=SC2016
for size in 0 4 4097 05 10G -1 1e3 ' 10' $'10\n' '$(id)' 99999; do
  refuse 'Invalid --build-disk' --build-disk "$size"
done
for answer in no n; do
  refuse 'The builds run on a server' --single-machine "$answer" --build-disk 20 --domain shipkeep.example.com --email owner@example.com
done
# Email is optional, but its settings come together: a port or a sender without a host is a mistake.
refuse 'Give --smtp-host' --smtp-port 465
refuse 'Give --smtp-host' --smtp-from shipkeep@example.com
refuse 'Give --smtp-host' --smtp-user user@example.com
# The password of the first account is never an option.
refuse 'Unknown option' --password "$secret-long-enough"
# Without a terminal, standard input holds the password only: it is never read as the answer to
# the single-machine question, which must then come as an option.
refuse 'Without a terminal, give --single-machine yes or no, --domain and --email' --domain shipkeep.example.com --email owner@example.com
refuse 'Without a terminal, give --single-machine yes or no, --domain and --email' --single-machine no --email owner@example.com
refuse 'Without a terminal, give --single-machine yes or no, --domain and --email' --single-machine no --domain shipkeep.example.com
# Valid options go as far as the sudo check, and no further without root.
refuse 'Run with sudo' --single-machine no --dir /opt/shipkeep --domain shipkeep.example.com --email owner@example.com --smtp-host smtp.example.com --smtp-port 465 --smtp-from shipkeep@example.com --smtp-user user@example.com
# So does an installation without email, which is the ordinary one, on one machine or two.
refuse 'Run with sudo' --single-machine yes --organization 'Acme Corp' --domain shipkeep.example.com --email owner@example.com
refuse 'Run with sudo' --single-machine yes --build-disk 20 --organization 'Acme Corp' --domain shipkeep.example.com --email owner@example.com
refuse 'Run with sudo' --single-machine no --domain shipkeep.example.com --email owner@example.com
# The nightly backup to S3 and the heartbeats (ADR 0037): optional, checked as strictly as the rest.
# shellcheck disable=SC2016
for bucket in Shipkeep ab -bucket bucket- 'my bucket' '$(id)' 'bucket;id' $'bucket\nx' "${long:0:64}"; do
  refuse 'Invalid --backup-s3-bucket' --backup-s3-bucket "$bucket"
done
# shellcheck disable=SC2016
for endpoint in http://s3.example.com https://user:pass@s3.example.com 'https://s3.example.com/?x=1' 'https://s3.example.com/#x' 's3.example.com' 'https://$(id).example.com' "https://s3.example.com'" $'https://s3.example.com\nx' 'https://s3.example.com/ x' "https://$long$long$long$long$long$long$long.com"; do
  refuse 'Invalid --backup-s3-endpoint' --backup-s3-bucket backups --backup-s3-endpoint "$endpoint"
done
for region in EU-West 'eu west' 'eu;west' "${long:0:33}"; do
  refuse 'Invalid --backup-s3-region' --backup-s3-bucket backups --backup-s3-region "$region"
done
for prefix in shipkeep / ../ shipkeep/../ ./ a//b/ 'ship keep/' 'a/b/c/d/e/f/g/h/i/'; do
  refuse 'Invalid --backup-s3-prefix' --backup-s3-bucket backups --backup-s3-prefix "$prefix"
done
# shellcheck disable=SC2016
for id in 'key id' '$(id)' $'key\nid' 'key;id' "$long"; do
  refuse 'Invalid --backup-s3-access-key-id' --backup-s3-bucket backups --backup-s3-access-key-id "$id"
done
# shellcheck disable=SC2016
for url in http://hc-ping.example.com/abc 'https://hc-ping.example.com/a b' 'https://hc-ping.example.com/$(id)' "https://hc-ping.example.com/a'b" 'https://hc-ping.example.com/a"b' 'https://hc-ping.example.com/a#b' 'https://hc-ping.example.com/a\b' $'https://hc-ping.example.com/a\nb' 'https://user@hc-ping.example.com/' 'hc-ping.example.com/abc' 'https://-x.example.com/' "https://hc-ping.example.com/$long$long$long$long$long$long$long"; do
  refuse 'Invalid --heartbeat-watch-url' --heartbeat-watch-url "$url"
  refuse 'Invalid --heartbeat-backup-url' --backup-s3-bucket backups --backup-s3-access-key-id KEY --heartbeat-backup-url "$url"
done
# The backup's settings mean nothing without its bucket, its heartbeat nothing without the backup,
# and the bucket nothing without an access key.
refuse 'Give --backup-s3-bucket' --backup-s3-endpoint https://s3.example.com
refuse 'Give --backup-s3-bucket' --backup-s3-access-key-id KEY
refuse 'Give --backup-s3-bucket' --backup-s3-prefix shipkeep/
refuse 'Give --backup-s3-bucket' --heartbeat-backup-url https://hc-ping.example.com/abc
refuse 'Give --backup-s3-access-key-id' --backup-s3-bucket backups
# A resumed run or a migration takes them from the installation.
refuse 'Give --resume yes with --dir only' --resume yes --backup-s3-bucket backups --backup-s3-access-key-id KEY
refuse 'Give --resume yes with --dir only' --resume yes --heartbeat-watch-url https://hc-ping.example.com/abc
refuse 'Give --resume yes with --dir only' --resume yes --backup-s3-region eu-central-1
refuse 'Give --migrate yes with --dir only' --migrate yes --heartbeat-watch-url https://hc-ping.example.com/abc
refuse 'Give --migrate yes with --dir only' --migrate yes --backup-s3-prefix shipkeep/
# Valid ones go as far as the sudo check. The secret of the access key is never an option.
refuse 'Run with sudo' --single-machine no --domain shipkeep.example.com --email owner@example.com \
  --backup-s3-bucket shipkeep-backups --backup-s3-access-key-id 003a1b2c3d4e5f60000000001 --backup-s3-endpoint https://s3.eu-central-003.backblazeb2.com \
  --backup-s3-region eu-central-003 --backup-s3-prefix cloud/nightly/ \
  --heartbeat-backup-url 'https://hc-ping.example.com/0a1b2c3d-4e5f-6789-abcd-ef0123456789' \
  --heartbeat-watch-url 'https://status.example.com/api/push/Ab12Cd34?status=up&msg=OK&ping='
refuse 'Unknown option' --backup-s3-secret-access-key "$secret"

# The remaining checks call the installer's own functions.
# shellcheck source=/dev/null
. "$installer"
refused() { ! ("$@") 2>"$work/output"; }

# A question without a terminal reads no line: the line would be a password. A password shaped like
# an answer (here a valid DNS name) is neither taken nor printed back. The line comes from a file
# whose offset the subshell shares, so a line read there is gone for the read below.
printf '%s\n' 'a.password.shaped.like.a.name' >"$work/line"
for question in 'domain DNS valid_domain Invalid --domain' 'organization Name valid_organization Invalid --organization' 'smtp_from Sender valid_address Invalid --smtp-from'; do
  read -r name label check error option <<<"$question"
  printf -v "$name" '%s' ''
  exec 3<"$work/line"
  refused ask "$name" "$label" "$check" "$error" "$option" <&3 || die "$name was read without a terminal"
  grep -qF -- "Without a terminal, give $option" "$work/output" || die "$name was refused without naming $option: $(cat "$work/output")"
  ! grep -q 'password.shaped' "$work/output" || die "the line read for $name was printed"
  IFS= read -r left <&3 || left=''
  exec 3<&-
  [[ $left == a.password.shaped.like.a.name ]] || die "the line was read for $name"
done

# shellcheck source=/dev/null
. deploy/docker-repository-test.sh
check_docker_repository "$installer" "$work/apt"

mkdir "$work/fresh" "$work/installed" "$work/linked"
assert_no_installation "$work/fresh"
: >"$work/installed/.env"
ln -s /nonexistent "$work/linked/.env"
refused assert_no_installation "$work/installed" || die 'an existing settings file was accepted'
grep -q 'Existing installation' "$work/output" || die 'an existing settings file was refused without saying why'
grep -q -- '--resume yes' "$work/output" || die 'the refusal did not say how to finish an interrupted installation'
refused assert_no_installation "$work/linked" || die 'a dangling link was accepted'
# A run stopped before .env started nothing: its other files are replaced by the next run.
mkdir "$work/interrupted"
: >"$work/interrupted/.env.new"
: >"$work/interrupted/install-state"
: >"$work/interrupted/compose.yml"
assert_no_installation "$work/interrupted" || die 'a run stopped before its settings file cannot be retried'

# A directory that someone other than root can change is refused, and so is anything below it.
refused assert_root_directory "$work/fresh" || die 'a directory of a regular user was accepted'
grep -q 'must belong to root' "$work/output" || die 'a directory of a regular user was refused without saying why'
refused assert_root_directory "$work/absent/deeper" || die 'a path below a directory of a regular user was accepted'
refused assert_root_directory /tmp/shipkeep-absent || die 'a path below a world-writable directory was accepted'
# The cases that need root-owned system directories. Inside some sandboxes root's files appear to
# belong to nobody, and nothing can pass there.
if [[ $(stat -c %u / /usr | tr -d '\n') == 00 ]]; then
  assert_root_directory /usr
  assert_root_directory /usr/shipkeep-absent/deeper
  # A home directory is not writable by others, and still is not root's.
  if [[ -d $HOME && $(stat -c %u "$HOME") != 0 ]]; then
    refused assert_root_directory "$HOME/shipkeep-absent" || die 'a path below a home directory was accepted'
  fi
  refused assert_root_directory /etc/passwd || die 'a file was accepted as the directory'
  grep -q 'is not a directory' "$work/output" || die 'a file was refused without saying why'
  # /bin is a link to usr/bin on a merged-/usr system such as the CI runner.
  link=$(find / -maxdepth 1 -type l -print -quit)
  if [[ -n $link ]]; then
    refused assert_root_directory "$link/shipkeep" || die 'a link above the directory was accepted'
    grep -q 'is a link' "$work/output" || die 'a link above the directory was refused without saying why'
    refused assert_root_directory "$link" || die 'a link was accepted as the directory'
  else
    printf 'Skipped: no link in / to check with.\n' >&2
  fi
else
  printf 'Skipped: root does not own / and /usr here.\n' >&2
fi

# An address the installer accepts is one the control plane accepts: a refusal after the stack
# is started would leave an installation without its first account.
for address in owner@example.com First.Last+tag@sub.example.co o_wner%x-y@a-b.example.com "${long:0:64}@example.com"; do
  valid_address "$address" || die "refused the address $address"
done
for address in owner..ops@example.com .owner@example.com owner.@example.com owner@example owner@-a.example.com owner@a-.example.com owner@a..example.com owner@.example.com owner@example.com. "o'hara@example.com" "${long:0:65}@example.com" 'owner@exam ple.com' owner@@example.com; do
  ! valid_address "$address" || die "accepted the address $address"
done

# The password of the first account: 15 to 128 characters on one line, asked without echo.
passphrase='a passphrase with spaces, 15+'
valid_owner_password "$passphrase" || die 'a passphrase was refused'
valid_owner_password 'exactly15chars!' || die 'fifteen characters were refused'
valid_owner_password "${long:0:128}" || die 'the longest password was refused'
for bad in '' short 'fourteen chars' "${long:0:129}" "$long$long" $'two lines of a\npassword here' $'a tab\tin the password!'; do
  ! valid_owner_password "$bad" || die "accepted the password: ${bad:0:20}"
done
# Characters are counted as the control plane counts them, whatever their size in bytes: two
# bytes (é), three (€), four (an emoji). Fifteen and 128 pass; fourteen and 129 do not.
repeat() { local out='' i; for ((i = 0; i < $2; i++)); do out+=$1; done; printf '%s' "$out"; }
for character in é € 😀; do
  valid_owner_password "$(repeat "$character" 15)" || die "refused fifteen times $character"
  valid_owner_password "$(repeat "$character" 128)" || die "refused 128 times $character"
  ! valid_owner_password "$(repeat "$character" 14)" || die "accepted fourteen times $character"
  ! valid_owner_password "$(repeat "$character" 129)" || die "accepted 129 times $character"
done
valid_owner_password 'un mot de passe accentué' || die 'a passphrase with an accent was refused'
# Only UTF-8 text: the control plane refuses anything else, and must not see it after the stack
# is started. Stray continuation bytes would also make the count above wrong.
valid_owner_password $'\xef\xbb\xbfa long passphrase \xed\x9f\xbf\xee\x80\x80\xf4\x8f\xbf\xbf' || die 'valid UTF-8 at the edges of its ranges was refused'
for bad in "abcdefghijklmno$(repeat $'\x80' 114)" $'a passphrase in latin-1: \xe9t\xe9' $'a long passphrase \xc0\xa9' $'a long passphrase \xc1\xbf' \
  $'a long passphrase \xe0\x9f\xbf' $'a long passphrase \xf0\x8f\xbf\xbf' $'a long passphrase \xed\xa0\x80' $'a long passphrase \xf4\x90\x80\x80' \
  $'a long passphrase \xf5\x80\x80\x80' $'a long passphrase \xff' $'a long passphrase \xe2\x82' $'a long \xe2\x82passphrase'; do
  ! valid_owner_password "$bad" || die "accepted a password that is not UTF-8: $(printf '%q' "${bad:0:24}")"
done
# From a pipe the line is read once, kept in the variable, and shown nowhere.
owner_password=''
ask_owner_password <<<"$passphrase" 2>"$work/output"
[[ $owner_password == "$passphrase" ]] || die 'the password was not read from the pipe'
! grep -q -- "$passphrase" "$work/output" || die 'the password was shown while it was asked'
grep -q 'input hidden' "$work/output" || die 'the password question does not say the input is hidden'
refused ask_owner_password <<<'short' || die 'a short password from a pipe was accepted'
grep -q '15 to 128 characters' "$work/output" || die 'a short password was refused without saying why'
refused ask_owner_password </dev/null || die 'a missing password was accepted'
# A file saved with CRLF line ends gives the same password; a CR inside the line is refused.
# (In a subshell: a refusal ends the installer's run, and would end these checks without a word.)
crlf=$(
  ask_owner_password < <(printf '%s\r\n' "$passphrase") 2>/dev/null
  printf '%s' "$owner_password"
) || die 'a password line ending with CRLF was refused'
[[ $crlf == "$passphrase" ]] || die 'a password line ending with CRLF was not read as the control plane reads it'
# A CR at the very end of the input is a line end too (old Mac files), as the command reads it:
# a password never holds a CR, so it cannot be cut short. Both sides must agree on the password.
crlf=$(
  ask_owner_password < <(printf '%s\r' "$passphrase") 2>/dev/null
  printf '%s' "$owner_password"
) || die 'a password line ending with CR and no LF was refused'
[[ $crlf == "$passphrase" ]] || die 'a password line ending with CR and no LF was not read as the control plane reads it'
refused ask_owner_password < <(printf 'a passphrase with\r a CR inside\n') || die 'a password with a CR inside was accepted'
grep -q 'without tabs or other control characters' "$work/output" || die 'a password with a control character was refused without saying why'
refused ask_owner_password < <(printf '%s\r\r\n' "$passphrase") || die 'a password ending with two CRs was accepted'
# A last line without its line end is read whole, and so are bytes above ASCII.
owner_password=''
ask_owner_password < <(printf 'un mot de passe accentué €') 2>/dev/null
[[ $owner_password == 'un mot de passe accentué €' ]] || die 'a piped password was changed on the way'
# Only that line is taken: the next one stays for the next question.
owner_password='' next=''
{
  ask_owner_password 2>/dev/null
  IFS= read -r next
} < <(printf '%s\nthe next answer\n' "$passphrase")
[[ $owner_password == "$passphrase" && $next == 'the next answer' ]] || die 'the password question read more than its line'
# A NUL byte cannot be kept in a variable: the line is refused, never shortened into another
# password. (Text saved as UTF-16 is full of them.)
refused ask_owner_password < <(printf 'a passphrase with\0 a NUL byte in it\n') || die 'a password with a NUL byte was accepted'
grep -q 'NUL byte' "$work/output" || die 'a password with a NUL byte was refused without saying why'
! grep -q 'a passphrase with' "$work/output" || die 'a refused password was shown'
refused ask_owner_password < <(printf 'p\0a\0s\0s\0p\0h\0r\0a\0s\0e\0 \0l\0o\0n\0g\0 \0e\0n\0o\0u\0g\0h\0\n\0') || die 'a UTF-16 password was accepted'
# A line that is not UTF-8 is refused with its own reason, not as a length.
refused ask_owner_password < <(printf 'a passphrase in latin-1: \351t\351\n') || die 'a Latin-1 password was accepted'
grep -q 'not UTF-8 text' "$work/output" || die 'a Latin-1 password was refused without saying why'
# A line longer than any secret is refused as soon as it is too long: the reader stops there
# instead of taking in whatever is sent (5000 bytes here, 4097 read).
rest=''
{
  refused ask_owner_password || die 'an endless password line was accepted'
  IFS= read -r rest || true
} < <(printf '%s\n' "$(repeat a 5000)")
[[ ${#rest} == 903 ]] || die "the password question kept reading a line that was already too long (${#rest} bytes left)"

# The installer starts from its own variables. A name inherited from the environment would stay
# exported once assigned, and reach every child process with the password; and Docker Compose
# would prefer an inherited variable to the settings file the installer writes.
(
  export owner_password=inherited smtp_password=inherited admin_password=inherited app_password=inherited
  export SHIPKEEP_IMAGE=example.com/other:1 SHIPKEEP_DOMAIN=other.example.com POSTGRES_ADMIN_PASSWORD=x POSTGRES_APP_PASSWORD=x
  export SMTP_HOST=other.example.com SMTP_PORT=25 SMTP_FROM=other@example.com SMTP_FROM_NAME=Other SMTP_USER=other SMTP_PASSWORD=other
  export COMPOSE_FILE=/elsewhere.yml COMPOSE_ENV_FILES=/elsewhere.env COMPOSE_PROJECT_NAME=other COMPOSE_PROFILES=other
  export COMPOSE_DISABLE_ENV_FILE=1 COMPOSE_REMOVE_ORPHANS=1
  export backup_secret=inherited SHIPKEEP_MONITOR_TOKEN=inherited SHIPKEEP_BACKUP_S3_BUCKET=other SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY=x
  export SHIPKEEP_HEARTBEAT_WATCH_URL=https://other.example.com SHIPKEEP_LOG_DRIVER=none SHIPKEEP_REGISTRY_READ_ONLY=true
  own_variables
  # What the installer then does with these names.
  # shellcheck disable=SC2034
  owner_password=$passphrase smtp_password=$secret admin_password=$secret app_password=$secret backup_secret=$secret
  env >"$work/child-environment"
)
! grep -q -- "$passphrase\|$secret" "$work/child-environment" || die 'a password reached the environment of child processes'
! grep -Eq '^(owner_password|smtp_password|admin_password|app_password|backup_secret|SHIPKEEP_[A-Z0-9_]*|POSTGRES_ADMIN_PASSWORD|POSTGRES_APP_PASSWORD|SMTP_HOST|SMTP_PORT|SMTP_FROM|SMTP_FROM_NAME|SMTP_USER|SMTP_PASSWORD|COMPOSE_[A-Z_]*)=' "$work/child-environment" || die 'an inherited variable would override the settings of the installation'

# The account is created by the control plane's command line: the address is an argument, the
# password is not. It goes on standard input, where no other process can read it.
(
  # Stands in for Docker: the installer's compose function calls it.
  # shellcheck disable=SC2329
  docker() {
    printf '%s\n' "$@" >"$work/account-arguments"
    cat >"$work/account-input"
  }
  # The installer's create_first_account reads these.
  # shellcheck disable=SC2034
  owner_email=owner@example.com owner_password=$passphrase
  create_first_account
)
grep -Fxq -- 'owner@example.com' "$work/account-arguments" || die 'the address did not reach the command'
grep -Fxq -- '--email' "$work/account-arguments" || die 'the command was not given --email'
! grep -q -- "$passphrase" "$work/account-arguments" || die 'the password was passed as an argument'
! grep -q -- '^-e$\|^--env' "$work/account-arguments" || die 'a variable was passed to the command'
[[ $(<"$work/account-input") == "$passphrase" ]] || die 'the password did not reach standard input'
tr '\n' ' ' <"$work/account-arguments" | grep -q 'compose --file compose.yml run --rm --no-deps -T control-plane node main.js account create --email owner@example.com' || die 'unexpected account command'
# A refusal by the control plane is the installer's failure too.
(
  # shellcheck disable=SC2329
  docker() {
    cat >/dev/null
    return 1
  }
  # shellcheck disable=SC2034
  owner_email=owner@example.com owner_password=$passphrase
  ! create_first_account
) || die 'a refused account creation was reported as done'

# ADR 0021 on one machine: the server installer's system, a Compose that reads !override, and an
# Engine that keeps ports published on 127.0.0.1 to this machine.
printf 'ID=ubuntu\nVERSION_ID="24.04"\n' >"$work/noble"
printf 'ID=debian\nVERSION_ID="12"\n' >"$work/bookworm"
printf 'ID=ubuntu\nVERSION_ID="22.04"\n' >"$work/jammy"
ubuntu_noble "$work/noble" || die 'Ubuntu 24.04 was refused'
for file in bookworm jammy missing; do
  refused ubuntu_noble "$work/$file" || die "accepted the system of $file"
done
for version in 2.24.4 v2.24.4 2.24.10 2.25.0 2.40.3 v5.7.0 2.24.4-desktop.1 3.0.0; do
  compose_reads_override "$version" || die "Compose $version was refused"
done
for version in 2.24.3 v2.24.3 2.9.99 1.29.2 2.24 '' v 'x2.30.0' '2.30.0;id' '99999.0.0'; do
  refused compose_reads_override "$version" || die "Compose '$version' was accepted"
done
for version in 28.0.0 28.5.1 29.1.3 30.0.0-rc.1; do
  engine_keeps_loopback "$version" || die "Docker Engine $version was refused"
done
for version in 27.5.1 20.10.24 26.1.4-ce '' '28' '28.0.0;id'; do
  refused engine_keeps_loopback "$version" || die "Docker Engine '$version' was accepted"
done
for version in 29.0.0 29.1.3 v29.0.0 30.0.0-rc.1; do
  engine_accepts_mark "$version" || die "Docker Engine $version was refused the mark"
done
for version in 28.5.2 28.99.99 27.5.1 '' '29' '29.0.0;id'; do
  refused engine_accepts_mark "$version" || die "Docker Engine '$version' was accepted for the mark"
done

# Organization ids are tenant ids: UUIDv7, ordered by time.
for _ in 1 2 3 4 5 6 7 8; do
  generated=$(new_uuid7)
  [[ $generated =~ ^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] || die "not a UUIDv7: $generated"
done
stamp=${generated:0:8}${generated:9:4}
# Within a minute of now. A second ahead is allowed: a CI runner's clock was seen stepping back
# 0.8 s between the id and this check, which says nothing about the id.
now=$(date +%s%3N)
((10#$now - 16#$stamp < 60000 && 16#$stamp <= 10#$now + 1000)) || die "the UUIDv7 does not hold the current time: $generated"

# install-state: what --resume yes reads back, and nothing else.
state=$work/state
mkdir "$state"
read_back() (
  # shellcheck disable=SC2034
  directory=$state single=0 compose_files='-f compose.yml' domain='' owner_email='' organization='' organization_id='' started=0 account_done=0 organization_done=0 server_done=0 sends_email=0
  read_state "$state/install-state"
  printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\n' "$single" "$compose_files" "$domain" "$owner_email" "$organization" "$organization_id" "$started" "$account_done" "$organization_done" "$server_done" "$sends_email"
)
uuid=0190a8f2-1c2d-7e3f-8a9b-0c1d2e3f4a5b
printf 'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=smtp\norganization=Acme Corp\nstarted\naccount\norganization_id=%s\norganization_created\n' "$uuid" >"$state/install-state"
[[ $(read_back) == "1|-f compose.yml -f compose.single-machine.yml|shipkeep.example.com|owner@example.com|Acme Corp|$uuid|1|1|1|0|1" ]] || die "install-state was not read back: $(read_back)"
printf 'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=none\n' >"$state/install-state"
[[ $(read_back) == '0|-f compose.yml|shipkeep.example.com|owner@example.com||||0|0|0|0|0' || $(read_back) == '0|-f compose.yml|shipkeep.example.com|owner@example.com|||0|0|0|0|0' ]] || die "a separate install-state was not read back: $(read_back)"
# A separate machine that runs an agent (ADR 0028) recorded its first organization too.
printf 'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=none\norganization=Acme Corp\n' >"$state/install-state"
[[ $(read_back) == '0|-f compose.yml|shipkeep.example.com|owner@example.com|Acme Corp||0|0|0|0|0' ]] || die "a separate install-state with an agent was not read back: $(read_back)"
# shellcheck disable=SC2016
for bad in 'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\n' \
  'mode=separate\ndomain=shipkeep.example.com\n' \
  'mode=separate\nmode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\n' \
  'mode=separate\ndomain=$(id).example.com\nemail=owner@example.com\n' \
  'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nCOMPOSE_FILE=/etc/x.yml\n' \
  'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=sometimes\n' \
  'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\norganization_id=../../etc\n' \
  'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\norganization_created=yes\n' \
  'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nstarted;id\n'; do
  # shellcheck disable=SC2059
  printf "$bad" >"$state/install-state"
  refused read_back || die "accepted the install-state: $bad"
done
printf 'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\n' >"$work/real-state"
rm -f "$state/install-state"
ln -s "$work/real-state" "$state/install-state"
refused read_back || die 'accepted an install-state that is a link'
rm -f "$state/install-state"
refused read_back || die 'resumed without an install-state'
{ printf 'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\n'; repeat 'started\n' 600 | sed 's/\\n/\n/g'; } >"$state/install-state"
refused read_back || die 'accepted an oversized install-state'

# The builds' size a single machine was given (#572): the last one recorded, refused elsewhere.
recorded_size() (
  # shellcheck disable=SC2034
  directory=$state single=0 compose_files='-f compose.yml' domain='' owner_email='' organization='' organization_id='' started=0 account_done=0 organization_done=0 server_done=0 sends_email=0 recorded_build_disk=''
  read_state "$state/install-state"
  printf '%s\n' "$recorded_build_disk"
)
printf 'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=none\norganization=Acme Corp\nbuild_disk=20\nstarted\nbuild_disk=8\n' >"$state/install-state"
[[ $(recorded_size) == 8 ]] || die "the last recorded builds' size was not read back: $(recorded_size)"
# shellcheck disable=SC2016
for bad in 'mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nbuild_disk=20\n' \
  'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\norganization=Acme Corp\nbuild_disk=4\n' \
  'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\norganization=Acme Corp\nbuild_disk=$(id)\n' \
  'mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\norganization=Acme Corp\nbuild_disk\n'; do
  # shellcheck disable=SC2059
  printf "$bad" >"$state/install-state"
  refused recorded_size || die "accepted the install-state: $bad"
done

# The nightly backup and the host check (ADR 0037) are recorded, so that a resumed run writes their
# units too; nothing else is read from those lines.
timers_of() (
  # shellcheck disable=SC2034
  directory=$state single=0 compose_files='-f compose.yml' domain='' owner_email='' organization='' organization_id='' started=0 account_done=0 organization_done=0 server_done=0 sends_email=0 backup_s3=0 watch=0
  read_state "$state/install-state"
  printf '%s|%s\n' "$backup_s3" "$watch"
)
base_state='mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=none\n'
# shellcheck disable=SC2059
printf "${base_state}backup=s3\nwatch\n" >"$state/install-state"
[[ $(timers_of) == '1|1' ]] || die "the backup and the host check were not read back: $(timers_of)"
# shellcheck disable=SC2059
printf "$base_state" >"$state/install-state"
[[ $(timers_of) == '0|0' ]] || die "an installation without them got them: $(timers_of)"
# shellcheck disable=SC2016
for bad in 'backup=yes' 'backup' 'backup=s3;id' 'watch=yes' 'watch=https://hc-ping.example.com/x' 'backup=$(id)'; do
  # shellcheck disable=SC2059
  printf "${base_state}%s\n" "$bad" >"$state/install-state"
  refused timers_of || die "accepted the install-state line: $bad"
done

# The units of the nightly backup and of the host check: as root, from the installation's
# directory, after Docker. The backup records its run around its dump in one process (ADR 0037,
# section 8): its start before the dump, then, once the archive is stored, the success of that run
# alone; a start it cannot record does not stop the backup, but fails the command at the end.
# systemd runs ExecStartPost of a oneshot service only once ExecStart exited 0: the heartbeat says
# that the backup worked and was recorded.
service=$(backup_service /opt/shipkeep)
grep -qxF 'Type=oneshot' <<<"$service" || die 'the backup is not a oneshot service'
grep -qxF 'WorkingDirectory=/opt/shipkeep' <<<"$service" || die 'the backup runs elsewhere'
grep -qxF 'After=docker.service' <<<"$service" || die 'the backup may run before Docker'
[[ $(grep '^Exec' <<<"$service") == $'ExecStart=/opt/shipkeep/backup.sh create --s3 --record\nExecStartPost=/opt/shipkeep/watch.sh heartbeat backup' ]] || die "the backup runs something else, or in another order: $service"
# Each runs a script of the installation with fixed words: no shell, nothing from .env.
! grep -q '^Exec.*[;&|$`]' <<<"$service" || die "the backup unit holds shell syntax: $service"
timer=$(backup_timer)
for line in 'OnCalendar=*-*-* 02:00:00 UTC' 'RandomizedDelaySec=30min' 'Persistent=true' 'WantedBy=timers.target'; do
  grep -qxF -- "$line" <<<"$timer" || die "the backup timer lacks $line"
done
service=$(watch_service /opt/shipkeep)
[[ $(grep '^Exec' <<<"$service") == 'ExecStart=/opt/shipkeep/watch.sh' ]] || die "the host check runs something else: $service"
grep -qxF 'WorkingDirectory=/opt/shipkeep' <<<"$service" || die 'the host check runs elsewhere'
grep -qxF 'Type=oneshot' <<<"$service" || die 'the host check is not a oneshot service'
grep -qxF 'OnCalendar=*:0/5' <<<"$(watch_timer)" || die 'the host check does not run every 5 minutes'
# An installation made before them gets the same units by hand, as the documentation writes them.
documented() {
  # shellcheck disable=SC2016 # $dir is the documentation's own variable, replaced here
  awk -v start="cat >/etc/systemd/system/$2 <<$3" '$0 == start { on = 1; next } on && $0 == "EOF" { exit } on' "$1" | sed 's|\$dir|/opt/shipkeep|g'
}
[[ $(documented docs/INSTALL.md shipkeep-backup.service EOF) == "$(backup_service /opt/shipkeep)" ]] || die 'INSTALL.md writes another backup service than the installer'
[[ $(documented docs/INSTALL.md shipkeep-backup.timer "'EOF'") == "$(backup_timer)" ]] || die 'INSTALL.md writes another backup timer than the installer'
[[ $(documented docs/OPERATIONS.md shipkeep-watch.service EOF) == "$(watch_service /opt/shipkeep)" ]] || die 'OPERATIONS.md writes another host check service than the installer'
[[ $(documented docs/OPERATIONS.md shipkeep-watch.timer "'EOF'") == "$(watch_timer)" ]] || die 'OPERATIONS.md writes another host check timer than the installer'
# Without systemd, the heartbeat follows a backup that worked and was recorded there too.
grep -qxF '0 2 * * * cd /opt/shipkeep && ./backup.sh create --s3 --record && ./watch.sh heartbeat backup' docs/INSTALL.md || die 'INSTALL.md shows no crontab line for the nightly backup'
# Written where systemd reads them, and started: the registry's collection always, the backup with
# an S3 destination, the host check with its heartbeat. Absent without them.
timers_written() (
  # shellcheck disable=SC2034
  unit_directory=$work/units/$1 systemd_running=$work/units directory=/opt/shipkeep backup_s3=$2 watch=$3
  mkdir -p "$unit_directory"
  # shellcheck disable=SC2329
  systemctl() { printf '%s\n' "$*" >>"$unit_directory/systemctl"; }
  install_timers >"$unit_directory/output"
  find "$unit_directory" -name 'shipkeep-*' -printf '%f\n' | sort | tr '\n' ' '
)
[[ $(timers_written none 0 0) == 'shipkeep-registry-gc.service shipkeep-registry-gc.timer ' ]] || die "unexpected units without a backup or a heartbeat: $(timers_written none 0 0)"
[[ $(timers_written backup 1 0) == 'shipkeep-backup.service shipkeep-backup.timer shipkeep-registry-gc.service shipkeep-registry-gc.timer ' ]] || die 'the backup units were not written'
[[ $(timers_written watch 0 1) == 'shipkeep-registry-gc.service shipkeep-registry-gc.timer shipkeep-watch.service shipkeep-watch.timer ' ]] || die 'the host check units were not written'
[[ $(timers_written both 1 1) == 'shipkeep-backup.service shipkeep-backup.timer shipkeep-registry-gc.service shipkeep-registry-gc.timer shipkeep-watch.service shipkeep-watch.timer ' ]] || die 'the units of both were not written'
cmp -s "$work/units/both/shipkeep-watch.service" <(watch_service /opt/shipkeep) || die 'the host check unit is not the one shown'
cmp -s "$work/units/both/shipkeep-backup.timer" <(backup_timer) || die 'the backup timer is not the one shown'
cmp -s "$work/units/both/shipkeep-backup.service" <(backup_service /opt/shipkeep) || die 'the backup unit is not the one shown'
# A unit written before, such as one that recorded no run, is replaced whole when the units are
# written again (--resume yes).
mkdir -p "$work/units/older"
printf '[Service]\nExecStart=/opt/shipkeep/backup.sh create --s3\n' >"$work/units/older/shipkeep-backup.service"
timers_written older 1 0 >/dev/null
cmp -s "$work/units/older/shipkeep-backup.service" <(backup_service /opt/shipkeep) || die 'an older backup unit was not replaced'
grep -qxF 'enable --quiet --now shipkeep-watch.timer' "$work/units/both/systemctl" || die 'the host check timer was not started'
grep -qxF 'enable --quiet --now shipkeep-backup.timer' "$work/units/both/systemctl" || die 'the backup timer was not started'
! grep -q 'watch\|backup' "$work/units/none/systemctl" || die 'a timer was started without its setting'
[[ $(stat -c %a "$work/units/both/shipkeep-watch.service") == 644 ]] || die 'the units are not written with mode 0644'
# Without systemd, it says what to run instead, and writes nothing.
(
  # shellcheck disable=SC2034
  unit_directory=$work/units/absent systemd_running=$work/no-systemd directory=/opt/shipkeep backup_s3=1 watch=1
  install_timers
) >"$work/output"
grep -qF 'run /opt/shipkeep/watch.sh from that directory every 5 minutes' "$work/output" || die "no systemd: the host check was not explained: $(<"$work/output")"
grep -qF 'run /opt/shipkeep/backup.sh create --s3 --record from that directory every night, then /opt/shipkeep/watch.sh heartbeat backup when it succeeded.' "$work/output" || die "no systemd: the backup was not explained: $(<"$work/output")"
[[ ! -e $work/units/absent ]] || die 'units were written without systemd'

# watch.sh, the host check (ADR 0037), with Docker, df and curl replaced: the heartbeat is called
# once everything passed, and only then; its address never reaches the output.
watch=$work/watch
mkdir -p "$watch/opt" "$watch/bin"
cp deploy/control-plane/watch.sh "$watch/opt/watch.sh"
: >"$watch/opt/compose.yml"
cat >"$watch/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# The answers of an installation whose containers are fine; FAKE_* make one of them fail.
printf '%s\n' "$*" >>"$FAKE_CALLS"
case "$*" in
  *' ps --all --quiet postgres') printf 'pg1\n' ;;
  *config_files*) printf '%s/compose.yml\n' "$(cd "$FAKE_OPT" && pwd -P)" ;;
  'info --format {{.DockerRootDir}}') printf '/var/lib/docker\n' ;;
  *.Mounts*) printf '/var/lib/docker/volumes/shipkeep_postgres-data/_data\n' ;;
  *' config --services') printf 'postgres\nkek\ncontrol-plane\n%s' "${FAKE_EXTRA_SERVICE:-}" ;;
  *' ps --all --quiet') printf 'pg1\nkek1\ncp1\n' ;;
  *' pg1') printf 'postgres running 0 %s unless-stopped\n' "${FAKE_PG_HEALTH:-healthy}" ;;
  *' kek1') printf 'kek exited %s none no\n' "${FAKE_KEK_CODE:-0}" ;;
  *' cp1') printf 'control-plane %s 0 healthy unless-stopped\n' "${FAKE_CP_STATUS:-running}" ;;
  *) printf 'unexpected: %s\n' "$*" >&2; exit 1 ;;
esac
FAKE
cat >"$watch/bin/df" <<'FAKE'
#!/usr/bin/env bash
case ${*: -1} in
  /var/lib/docker) printf 'Use%%\n %s%%\n' "${FAKE_ROOT_USE:-41}" ;;
  */shipkeep_postgres-data/_data) printf 'Use%%\n %s%%\n' "${FAKE_DATA_USE:-41}" ;;
  *) exit 1 ;;
esac
FAKE
cat >"$watch/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$FAKE_CURL"
exit "${FAKE_CURL_STATUS:-0}"
FAKE
chmod +x "$watch/bin/docker" "$watch/bin/df" "$watch/bin/curl"
watch_url='https://hc-ping.example.com/0a1b2c3d?status=up&msg=OK'
backup_url='https://hc-ping.example.com/backup-4e5f'
# The settings as the installer writes them: double quotes, and its escapes.
{ env_line SHIPKEEP_HEARTBEAT_WATCH_URL "$watch_url"; env_line SHIPKEEP_HEARTBEAT_BACKUP_URL "$backup_url"; } >"$watch/opt/.env"
run_watch() {
  rm -f "$watch/curl"
  FAKE_CALLS=$watch/calls FAKE_OPT=${fake_opt:-$watch/opt} FAKE_CURL=$watch/curl PATH="$watch/bin:$PATH" \
    bash "$watch/opt/watch.sh" "$@" >"$watch/output" 2>&1
}
run_watch || die "a host check of a fine installation failed: $(<"$watch/output")"
[[ $(tail -n 1 "$watch/curl") == "$watch_url" ]] || die 'the heartbeat was not called, or at another address'
grep -qxF -- '=https' "$watch/curl" || die 'the heartbeat may leave HTTPS'
grep -A1 -xF -- '--max-time' "$watch/curl" | grep -qxF 10 || die 'the heartbeat has no 10-second limit'
grep -qxF -- '--max-redirs' "$watch/curl" || die 'the heartbeat may follow a redirect'
! grep -qE -- '^(-d|--data.*|-F|--form.*|-X|--request|-H|--header)$' "$watch/curl" || die 'the heartbeat sends data'
! grep -qF 'hc-ping' "$watch/output" || die 'the heartbeat address was printed'
# Any failure: no heartbeat, an error, and the reason in the output.
for case in FAKE_ROOT_USE=80 FAKE_DATA_USE=93 FAKE_PG_HEALTH=unhealthy FAKE_PG_HEALTH=starting FAKE_CP_STATUS=restarting FAKE_CP_STATUS=exited FAKE_KEK_CODE=1 FAKE_EXTRA_SERVICE=registry; do
  if (export "${case?}"; run_watch); then die "a host check passed with $case"; fi
  [[ ! -e $watch/curl ]] || die "the heartbeat was called with $case"
  grep -q 'no heartbeat sent' "$watch/output" || die "the failure with $case was not said: $(<"$watch/output")"
done
grep -qF 'registry: no container.' "$watch/output" || die 'a service without its container was not named'
(export FAKE_ROOT_USE=79; run_watch) || die 'a disk 79 % full failed the check'
# Docker that does not answer: no heartbeat either.
if fake_opt=/nonexistent run_watch; then die 'a host check passed without the installation'; fi
[[ ! -e $watch/curl ]] || die 'the heartbeat was called without the installation'
# A heartbeat that is not delivered fails the check, so that the journal says it.
if (export FAKE_CURL_STATUS=28; run_watch); then die 'an undelivered heartbeat was reported as sent'; fi
grep -q 'not delivered (curl exit status 28)' "$watch/output" || die "the undelivered heartbeat was not said: $(<"$watch/output")"
# The backup's heartbeat, which shipkeep-backup.service calls once the backup worked.
run_watch heartbeat backup || die "the backup heartbeat failed: $(<"$watch/output")"
[[ $(tail -n 1 "$watch/curl") == "$backup_url" ]] || die 'the backup heartbeat was not called, or at another address'
# Unset, nothing is called, and nothing fails: the timer exists only when the address was given,
# and an operator who empties it turns the heartbeat off.
printf 'SHIPKEEP_HEARTBEAT_WATCH_URL=""\nSMTP_HOST=""\n' >"$watch/opt/.env"
run_watch || die "a host check without a heartbeat address failed: $(<"$watch/output")"
[[ ! -e $watch/curl ]] || die 'a heartbeat was called without an address'
run_watch heartbeat backup || die 'a backup heartbeat without an address failed'
[[ ! -e $watch/curl ]] || die 'a backup heartbeat was called without an address'
# The other forms Docker Compose reads, the last line winning; anything else is refused, never
# read another way.
for form in "SHIPKEEP_HEARTBEAT_WATCH_URL=$watch_url" "SHIPKEEP_HEARTBEAT_WATCH_URL='$watch_url'" "SHIPKEEP_HEARTBEAT_WATCH_URL=$watch_url  # the monitor" $'SHIPKEEP_HEARTBEAT_WATCH_URL=https://old.example.com/x\n'"SHIPKEEP_HEARTBEAT_WATCH_URL=$watch_url"; do
  printf '%s\n' "$form" >"$watch/opt/.env"
  run_watch || die "the form $form was not read: $(<"$watch/output")"
  [[ $(tail -n 1 "$watch/curl") == "$watch_url" ]] || die "the form $form was read as another address: $(tail -n 1 "$watch/curl")"
done
# shellcheck disable=SC2016
for form in 'SHIPKEEP_HEARTBEAT_WATCH_URL=http://hc-ping.example.com/x' 'SHIPKEEP_HEARTBEAT_WATCH_URL="https://hc-ping.example.com/$HOME"' 'SHIPKEEP_HEARTBEAT_WATCH_URL="https://hc-ping.example.com/\"x"' 'SHIPKEEP_HEARTBEAT_WATCH_URL=https://hc-ping.example.com/a b' 'SHIPKEEP_HEARTBEAT_WATCH_URL=hc-ping.example.com/x' 'SHIPKEEP_HEARTBEAT_WATCH_URL="https://hc-ping.example.com/x'; do
  printf '%s\n' "$form" >"$watch/opt/.env"
  if run_watch; then die "the form $form was accepted"; fi
  [[ ! -e $watch/curl ]] || die "the heartbeat was called for $form"
  grep -q 'is not an https:// address' "$watch/output" || die "the form $form was refused for another reason: $(<"$watch/output")"
  ! grep -qF 'hc-ping' "$watch/output" || die "the refused address was printed: $form"
done
# Only these two commands.
for arguments in 'heartbeat watch' 'heartbeat' 'heartbeat backup now' 'check'; do
  # shellcheck disable=SC2086 # the arguments are words on purpose
  if run_watch $arguments; then die "watch.sh accepted: $arguments"; fi
  grep -q 'Usage' "$watch/output" || die "watch.sh refused $arguments for another reason"
done

# The secret of the S3 destination's access key: the next line of standard input, after the
# passwords, shown nowhere, and refused empty or as anything but one line.
backup_secret=''
ask_backup_secret <<<"$secret" 2>"$work/output"
[[ $backup_secret == "$secret" ]] || die 'the secret access key was not read from the pipe'
! grep -q -- "$secret" "$work/output" || die 'the secret access key was shown'
grep -q 'input hidden' "$work/output" || die 'the secret question does not say the input is hidden'
refused ask_backup_secret </dev/null || die 'a missing secret access key was accepted'
refused ask_backup_secret <<<'' || die 'an empty secret access key was accepted'
refused ask_backup_secret < <(printf 'sec\0ret\n') || die 'a secret access key with a NUL byte was accepted'
refused ask_backup_secret < <(printf 'sec\tret\n') || die 'a secret access key with a tab was accepted'
backup_secret='' next=''
{
  ask_backup_secret 2>/dev/null
  IFS= read -r next
} < <(printf '%s\nthe next line\n' "$secret")
[[ $backup_secret == "$secret" && $next == 'the next line' ]] || die 'the secret question read more than its line'

# Room for the builds' filesystem, as the server installer will ask (#572), with df and mountpoint
# replaced: $1 is the size of /var/lib in GiB, $2 what is free there, $3 --build-disk.
room_for() (
  local lib_gib=$1 lib_free=$2
  # shellcheck disable=SC2034 # read by assert_build_disk_room
  build_disk_image=$work/no-builds.img build_disk_mount=$work/no-builds
  # shellcheck disable=SC2329
  df() { case $1 in --output=size) printf 'Size\n%s\n' $((lib_gib * 1073741824)) ;; --output=avail) printf 'Avail\n%s\n' "${free_bytes:-$((lib_free * 1073741824))}" ;; esac; }
  # shellcheck disable=SC2329
  mountpoint() { [[ -n ${own_mount:-} ]]; }
  assert_build_disk_room "${3:-}"
)
room_for 100 25 || die 'a disk with room for a fifth and 5 GiB was refused'
refused room_for 460 77 92 || die 'a given size without its room was accepted'
grep -qF 'need 92 GiB of their own and 5 GiB to spare on /var/lib: free some space, or pass a smaller --build-disk' "$work/output" || die "the refusal does not say what to do: $(<"$work/output")"
grep -qF 'Nothing was changed' "$work/output" || die 'the refusal does not say nothing changed'
room_for 460 77 20 || die 'a given size that fits was refused'
refused room_for 100 24 20 || die 'a disk short of 5 GiB to spare was accepted'
# Without a size, the server installer makes a smaller one on a short disk, of 5 GiB at least.
room_for 460 77 || die 'a disk with room for a smaller size was refused'
room_for 20 10 || die 'a disk with room for the smallest size was refused'
refused room_for 20 9 || die 'a disk without room for the smallest size was accepted'
grep -qF 'need 5 GiB of their own and 5 GiB to spare on /var/lib: free some space. Nothing' "$work/output" || die "the refusal offers a smaller size than the smallest: $(<"$work/output")"
own_mount=yes room_for 460 1 || die 'a filesystem the operator mounted for the builds was checked'
: >"$work/no-builds.img"
room_for 460 1 || die 'an existing builds filesystem was checked'
rm -f -- "$work/no-builds.img"
# An image an interrupted run left counts as free, as the server installer counts it; a link
# in its place counts for nothing, even to a file of that size.
head -c 1048576 /dev/zero >"$work/no-builds.img.new"
short=$((25 * 1073741824 - $(stat -c '%b * %B' "$work/no-builds.img.new")))
free_bytes=$short room_for 100 0 20 || die 'the space of an interrupted image was not counted'
mv -- "$work/no-builds.img.new" "$work/no-builds.real"
free_bytes=$short refused room_for 100 0 20 || die 'a disk short of its last MiB was accepted'
ln -s "$work/no-builds.real" "$work/no-builds.img.new"
free_bytes=$short refused room_for 100 0 20 || die 'a link in place of an interrupted image was counted'
rm -f -- "$work/no-builds.img.new" "$work/no-builds.real"
# The same sizes as the server installer's, which makes the filesystem.
# shellcheck source=/dev/null # its own function, in a subshell
server_build_disk_gib() ( . deploy/install.sh && build_disk_gib "$@" )
for case in "$((460 * 1073741824)) " "$((30 * 1073741824)) " "$((100 * 1073741824)) 5" "0 4096"; do
  read -r bytes given <<<"$case"
  [[ $(build_disk_gib "$bytes" "${given:-}") == $(server_build_disk_gib "$bytes" "${given:-}") ]] || die "the installers size the builds differently for $case"
done

# A single machine is checked with the other requirements, before the questions and any change.
# shellcheck disable=SC2016 # the installer's line, as written
check_line=$(grep -n '^    assert_build_disk_room "$build_disk"$' "$installer" | cut -d: -f1)
ask_line=$(grep -n '^  ask domain ' "$installer" | cut -d: -f1)
[[ $check_line =~ ^[0-9]+$ && $ask_line =~ ^[0-9]+$ ]] || die 'the room for the builds is not checked on a single machine'
((check_line < ask_line)) || die 'the room for the builds is checked after the questions'

# On resuming: the size given now, else the recorded one, recorded when it changed.
resume_size() (
  # shellcheck disable=SC2034
  directory=$state single=$1 server_done=0 build_disk=$2 recorded_build_disk=$3
  # shellcheck disable=SC2329
  assert_build_disk_room() { printf 'checked %s\n' "$1" >>"$work/resume-calls"; }
  : >"$work/resume-calls"
  : >"$state/install-state"
  resume_build_disk
  printf 'size %s\n' "$build_disk" >>"$work/resume-calls"
)
resume_size 1 20 '' && [[ $(<"$work/resume-calls") == $'checked 20\nsize 20' && $(<"$state/install-state") == build_disk=20 ]] || die "a size given on resuming was not checked and recorded: $(<"$work/resume-calls")"
resume_size 1 '' 20 && [[ $(<"$work/resume-calls") == $'checked 20\nsize 20' && ! -s $state/install-state ]] || die "the recorded size was not kept: $(<"$work/resume-calls")"
resume_size 1 '' '' && [[ $(<"$work/resume-calls") == $'checked \nsize ' && ! -s $state/install-state ]] || die "the default size was not checked: $(<"$work/resume-calls")"
refused resume_size 0 20 '' || die 'a separate installation took --build-disk on resuming'

# The steps a resumed run takes, with the commands of Docker and of the server installer replaced:
# $1 is the state left by the interrupted run, the other arguments set the stand-ins' answers.
resume_with() (
  local account_status=$2 server_state=$3 organization_status=$4
  # shellcheck disable=SC2034
  directory=$state here="$work/Release Files" single=0 compose_files='-f compose.yml' domain='' owner_email='' organization='' organization_id='' started=0 account_done=0 organization_done=0 server_done=0 sends_email=0 owner_password='' writing=0
  # shellcheck disable=SC2034 # the timers say what to run instead of writing units
  backup_s3=0 watch=0 systemd_running=$work/no-systemd
  printf '%b' "$1" >"$state/install-state"
  read_state "$state/install-state"
  : >"$work/resume-calls"
  # shellcheck disable=SC2329
  compose() { printf 'compose %s\n' "$*" >>"$work/resume-calls"; }
  # shellcheck disable=SC2329
  ask_owner_password() { owner_password=asked; }
  # shellcheck disable=SC2329
  create_first_account() { printf 'account\n' >>"$work/resume-calls"; return "$account_status"; }
  # shellcheck disable=SC2329
  create_organization() { printf 'organization %s\n' "$organization_id" >>"$work/resume-calls"; return "$organization_status"; }
  # shellcheck disable=SC2329
  enable_upgrades() { printf 'upgrades\n' >>"$work/resume-calls"; }
  # shellcheck disable=SC2329
  this_server_installed() { return "$server_state"; }
  # shellcheck disable=SC2329
  add_this_server() { printf 'server %s\n' "$organization_id" >>"$work/resume-calls"; }
  # shellcheck disable=SC2329
  https_answers() { return 0; }
  # shellcheck disable=SC2329
  controlplane_slice() { printf 'slice\n' >>"$work/resume-calls"; }
  trap unfinished EXIT
  : >"$state/.env"
  finish
)
single_state='mode=single\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=smtp\norganization=Acme Corp\nstarted\n'

# Stopped after the account was committed: the account is kept, never created a second time.
resume_with "$single_state" 3 1 0 >"$work/resume-output" 2>&1 || die "a resume over an existing account failed: $(<"$work/resume-output")"
grep -q 'already exists: it is kept' "$work/resume-output" || die 'the existing account was not said to be kept'
grep -qx account "$state/install-state" || die 'the kept account was not recorded'
chosen=$(sed -n 's/^organization_id=//p' "$state/install-state")
[[ $chosen =~ ^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] || die "no UUIDv7 organization id was chosen and recorded: $chosen"
[[ $(<"$work/resume-calls") == "slice"$'\n'"compose up -d"$'\n'"upgrades"$'\n'"account"$'\n'"organization $chosen"$'\n'"server $chosen" ]] || die "unexpected resumed steps: $(<"$work/resume-calls")"
[[ $(tail -n 3 "$state/install-state") == "organization_id=$chosen"$'\n'"organization_created"$'\n'"server" ]] || die 'the resumed steps were not recorded in order'
grep -q 'Other people sign up by themselves' "$work/resume-output" || die 'a resumed installation that sends email said it sends none'
grep -q 'Shipkeep is running at https://shipkeep.example.com' "$work/resume-output" || die 'the resumed run did not finish'
# Another refusal of the account stops the run before the organization.
resume_with "$single_state" 1 1 0 >"$work/resume-output" 2>&1 && die 'a refused account was reported as done'
! grep -q '^organization' "$work/resume-calls" || die 'the run went on after a refused account'

# Stopped after the organization id was recorded: the same id is used again, so that the command
# finds the organization the first run committed.
resume_with "${single_state}account\norganization_id=$uuid\n" 0 1 0 >"$work/resume-output" 2>&1 || die "a resume with a recorded organization id failed: $(<"$work/resume-output")"
[[ $(<"$work/resume-calls") == "slice"$'\n'"compose up -d"$'\n'"upgrades"$'\n'"organization $uuid"$'\n'"server $uuid" ]] || die "the recorded organization id was not reused: $(<"$work/resume-calls")"

# The server installer finished before the run stopped: its installation is recorded, not repeated.
resume_with "${single_state}account\norganization_id=$uuid\norganization_created\n" 0 0 0 >"$work/resume-output" 2>&1 || die "a resume over a finished server install failed: $(<"$work/resume-output")"
[[ $(<"$work/resume-calls") == "slice"$'\n'"compose up -d"$'\n'"upgrades" ]] || die "the server installer ran again: $(<"$work/resume-calls")"
grep -qx server "$state/install-state" || die 'the finished server install was not recorded'
# An installation that is not this one's stops the run, with what to do.
resume_with "${single_state}account\norganization_id=$uuid\norganization_created\n" 0 2 0 >"$work/resume-output" 2>&1 && die 'an installation of another control plane was accepted'
grep -q 'Starting over' "$work/resume-output" || die 'the foreign installation was refused without saying what to do'
! grep -qx server "$state/install-state" || die 'a foreign installation was recorded'
# A failed step is not recorded, and the message gives the exact command, quoted for the shell.
grep -q -- "sudo bash $work/Release\\\\ Files/install.sh --dir $state --resume yes" "$work/resume-output" || die "the failure did not say how to finish: $(<"$work/resume-output")"
# It is said from a trap, which also runs once `set -e` has ended main: what main keeps to itself is
# gone then, and reading it would replace the message by an error.
# shellcheck disable=SC2016 # the names in the function's text, as written
for name in $(declare -f unfinished | grep -oE '\$\{?[a-z_]+' | tr -d '${' | sort -u); do
  ! declare -f main | grep -E '^ *local ' | grep -qw -- "$name" || die "the message of an interrupted run reads $name, which is local to main"
done
resume_with "${single_state}account\n" 0 1 1 >"$work/resume-output" 2>&1 && die 'a failed organization was reported as done'
! grep -qx organization_created "$state/install-state" || die 'a failed organization was recorded'
# A separate machine that runs an agent (ADR 0028): the organization and the agent, no slice.
separate_state='mode=separate\ndomain=shipkeep.example.com\nemail=owner@example.com\nemail_mode=none\n'
resume_with "${separate_state}organization=Acme Corp\nstarted\naccount\n" 0 1 0 >"$work/resume-output" 2>&1 || die "a separate resume with an agent failed: $(<"$work/resume-output")"
chosen=$(sed -n 's/^organization_id=//p' "$state/install-state")
[[ $(<"$work/resume-calls") == "compose up -d"$'\n'"upgrades"$'\n'"organization $chosen"$'\n'"server $chosen" ]] || die "unexpected separate steps: $(<"$work/resume-calls")"
grep -q 'This machine runs an agent of the organization Acme Corp' "$work/resume-output" || die 'the agent of a separate machine was not said'
# Its unfinished agent is removed as the agent part, not as a server's.
resume_with "${separate_state}organization=Acme Corp\nstarted\naccount\norganization_id=$uuid\norganization_created\n" 0 2 0 >"$work/resume-output" 2>&1 && die 'an unfinished agent of a separate machine was accepted'
grep -q 'Remove its agent part' "$work/resume-output" || die "the separate machine was told to remove a server part: $(<"$work/resume-output")"
# Without an agent (another system than Ubuntu 24.04), neither.
resume_with "${separate_state}started\naccount\n" 0 1 0 >"$work/resume-output" 2>&1 || die "a separate resume without an agent failed: $(<"$work/resume-output")"
[[ $(<"$work/resume-calls") == "compose up -d"$'\n'"upgrades" ]] || die "a machine without an agent got one: $(<"$work/resume-calls")"
! grep -q 'runs an agent' "$work/resume-output" || die 'an agent was said on a machine without one'
! grep -q 'watch.sh\|backup.sh' "$work/resume-output" || die 'a resumed run without a backup or a heartbeat set up their timers'
# A resumed run writes the units of the backup and of the host check again (ADR 0037).
resume_with "${separate_state}backup=s3\nwatch\nstarted\naccount\n" 0 1 0 >"$work/resume-output" 2>&1 || die "a resume with a backup and a host check failed: $(<"$work/resume-output")"
grep -qF "run $state/backup.sh create --s3 --record from that directory every night" "$work/resume-output" || die 'a resumed run forgot the nightly backup'
grep -qF "run $state/watch.sh from that directory every 5 minutes" "$work/resume-output" || die 'a resumed run forgot the host check'
grep -qF 'sudo ./backup.sh keygen backup-identity.txt' "$work/resume-output" || die 'the backup key to create was not said'

# The single machine's migration (#569) runs the server installer of the image with --migrate yes,
# the machine's role and the agent of the image, the builds' size when given, and no join token.
migrate_with() (
  # shellcheck disable=SC2034
  single=1 domain=shipkeep.example.com build_disk=$1 test_work=$work
  : >"$work/migrate-calls"
  # shellcheck disable=SC2329
  compose() {
    case "$*" in
      *'server ca-fingerprint') printf 'sha256:%s\n' "$(printf 'c%.0s' {1..64})" ;;
      *manifest.json) printf '{"installer":"%s","amd64":"%s","arm64":"%s"}\n' "$(printf '1%.0s' {1..64})" "$(printf '2%.0s' {1..64})" "$(printf '3%.0s' {1..64})" ;;
      *) return 1 ;;
    esac
  }
  # shellcheck disable=SC2329
  # The function under test has a work variable of its own.
  mktemp() { command mktemp -d "$test_work/cp-install.XXXXXX"; }
  # The image's files, as image_file checks them: a stand-in installer that records how it ran.
  # Its lines expand when it runs, not here.
  # shellcheck disable=SC2329,SC2016
  image_file() {
    case $2 in
      install-*) printf '%s\n' 'printf "%s\n" "$*" >>"$CALLS"; if read -r line; then printf "stdin %s\n" "$line" >>"$CALLS"; fi' >"$3" ;;
      agent-*) : >"$3" ;;
    esac
  }
  CALLS=$work/migrate-calls migrate_this_server
)
migrate_with '' >"$work/migrate-output" 2>&1 || die "the migration failed: $(<"$work/migrate-output")"
[[ $(<"$work/migrate-calls") == "--migrate yes --control-plane shipkeep.example.com:7443 --ca-fingerprint sha256:$(printf 'c%.0s' {1..64}) --origin https://shipkeep.example.com --amd64-sha256 $(printf '2%.0s' {1..64}) --arm64-sha256 $(printf '3%.0s' {1..64}) --local-control-plane 127.0.0.1:3000 --agent-file $work/cp-install."??????"/agent" ]] ||
  die "the server installer did not run as a migration of this single machine: $(<"$work/migrate-calls")"
migrate_with 20 >"$work/migrate-output" 2>&1 || die "the migration with a builds size failed: $(<"$work/migrate-output")"
grep -q -- ' --build-disk 20$' "$work/migrate-calls" || die "the builds size was not passed: $(<"$work/migrate-calls")"
! grep -q '^stdin' "$work/migrate-calls" || die 'the migration was given something to read: no join token is asked for'
[[ -z $(find "$work" -maxdepth 1 -name 'cp-install.*' -print -quit) ]] || die 'the image files were left behind'

# What an earlier run of the server installer left, read from a tree that stands in for /.
server=$work/server
# $1 is 0 for a separate machine, and by default 1, a single machine.
installed() (
  # shellcheck disable=SC2034
  domain=shipkeep.example.com organization_id=$uuid single=${1:-1}
  status=0
  this_server_installed "$server" || status=$?
  printf '%s' "$status"
)
mkdir -p "$server/etc/shipkeep" "$server/var/lib/shipkeep" "$server/etc/systemd/system"
[[ $(installed) == 1 ]] || die 'a machine without a server installation was not seen as such'
printf "control_plane:\n  address: 'shipkeep.example.com:7443'\n  connect: '127.0.0.1:7443'\n  route:\n    host: 'shipkeep.example.com'\n    upstream: '127.0.0.1:3000'\n" >"$server/etc/shipkeep/agent.yaml"
: >"$server/etc/systemd/system/shipkeep-agent.service"
: >"$server/etc/shipkeep/join-token"
# The server installer stopped before enabling its services: unfinished, not done.
[[ $(installed) == 2 ]] || die 'an unfinished server installation was taken as done'
mkdir -p "$server/etc/systemd/system/multi-user.target.wants"
for unit in shipkeep-agent shipkeep-caddy; do
  ln -s "/etc/systemd/system/$unit.service" "$server/etc/systemd/system/multi-user.target.wants/$unit.service"
done
[[ $(installed) == 2 ]] || die 'a server installation without its egress proxy was taken as done'
ln -s /etc/systemd/system/shipkeep-egress.service "$server/etc/systemd/system/multi-user.target.wants/shipkeep-egress.service"
[[ $(installed) == 0 ]] || die 'an installation waiting to enroll was not recognized'
printf '{"node_id":"n","organization_id":"%s"}' "$uuid" >"$server/var/lib/shipkeep/credentials.json"
[[ $(installed) == 0 ]] || die 'an enrolled installation was not recognized'
printf '{"organization_id":"0190a8f2-1c2d-7e3f-8a9b-ffffffffffff"}' >"$server/var/lib/shipkeep/credentials.json"
[[ $(installed) == 2 ]] || die 'an agent of another organization was accepted'
printf '{"organization_id":"%s"}' "$uuid" >"$server/var/lib/shipkeep/credentials.json"
sed -i 's/shipkeep.example.com:7443/other.example.com:7443/' "$server/etc/shipkeep/agent.yaml"
[[ $(installed) == 2 ]] || die 'an agent of another control plane was accepted'
rm "$server/etc/shipkeep/agent.yaml"
ln -s "$work/real-state" "$server/etc/shipkeep/agent.yaml"
[[ $(installed) == 2 ]] || die 'an agent configuration that is a link was accepted'
rm "$server/etc/shipkeep/agent.yaml"
[[ $(installed) == 2 ]] || die 'a unit without its configuration was accepted'
# A separate machine: the agent alone, with the control-plane-only role, and no route.
separate_installed() { installed 0; }
rm -rf "$server"
mkdir -p "$server/etc/shipkeep" "$server/var/lib/shipkeep" "$server/etc/systemd/system/multi-user.target.wants"
[[ $(separate_installed) == 1 ]] || die 'a separate machine without an agent was not seen as such'
printf "control_plane:\n  address: 'shipkeep.example.com:7443'\n  connect: '127.0.0.1:7443'\nnode:\n  role: control-plane-only\n" >"$server/etc/shipkeep/agent.yaml"
: >"$server/etc/systemd/system/shipkeep-agent.service"
: >"$server/etc/shipkeep/join-token"
[[ $(separate_installed) == 2 ]] || die 'an agent not enabled yet was taken as done'
ln -s /etc/systemd/system/shipkeep-agent.service "$server/etc/systemd/system/multi-user.target.wants/shipkeep-agent.service"
[[ $(separate_installed) == 0 ]] || die 'the agent of a separate machine was not recognized'
sed -i 's/role: control-plane-only/role: server/' "$server/etc/shipkeep/agent.yaml"
[[ $(separate_installed) == 2 ]] || die 'a server installation was taken for the agent of a separate machine'
sed -i 's/role: server/role: control-plane-only/' "$server/etc/shipkeep/agent.yaml"
[[ $(installed 1) == 2 ]] || die 'an agent without Caddy or route was taken for a single machine'
# Without an agent (another system, or an older Docker), the separate form is the control plane
# alone, and --organization creates nothing.
(
  # shellcheck disable=SC2034
  agent=1 organization='Acme Corp'
  without_agent 'This system is not Ubuntu 24.04 with systemd' 2>"$work/without"
  [[ $agent == 0 && -z $organization ]] || die 'a machine without an agent kept its organization'
  grep -q 'installed without an agent of its own' "$work/without" || die 'the missing agent was not said'
) || exit 1
# The agent pins Docker API 1.47.
for version in 1.47 1.48 1.100; do docker_api_for_agent "$version" || die "refused the Docker API $version"; done
for version in '' 1.46 1.9 2 v1.47 '1.47 ' $'1.47\n' 1.47.0; do
  refused docker_api_for_agent "$version" || die "accepted the Docker API $version"
done

# A run stopped before its settings file says to run again, not to resume.
(
  # shellcheck disable=SC2034
  directory=$work/no-settings writing=1 here=$work
  mkdir -p "$directory"
  unfinished
) 2>"$work/early-stop"
grep -q 'Run the installer again' "$work/early-stop" || die 'a run stopped before .env did not say to run again'
! grep -q -- '--resume' "$work/early-stop" || die 'a run stopped before .env pointed at --resume'

# Only the pinned signing key is installed, whatever else the downloaded file holds.
keys=$work/keys
mkdir -m 0700 "$keys"
for name in first second; do
  gpg --homedir "$keys" --batch --quiet --passphrase '' --quick-generate-key "$name@example.com" ed25519 sign never 2>/dev/null
  gpg --homedir "$keys" --batch --quiet --armor --export "$name@example.com" >"$work/$name.asc"
done
first=$(gpg --homedir "$keys" --batch --with-colons --list-keys first@example.com 2>/dev/null | awk -F: '$1=="fpr" {print $10; exit}')
second=$(gpg --homedir "$keys" --batch --with-colons --list-keys second@example.com 2>/dev/null | awk -F: '$1=="fpr" {print $10; exit}')
[[ ${#first} == 40 && ${#second} == 40 && $first != "$second" ]] || die 'no test keys'
cat "$work/first.asc" "$work/second.asc" >"$work/first-then-second.asc"
cat "$work/second.asc" "$work/first.asc" >"$work/second-then-first.asc"
gpg --homedir "$keys" --batch --quiet --armor --export first@example.com second@example.com >"$work/one-block.asc"
single_signing_key "$work/first.asc" "$work/first.gpg" "$first" || die 'the expected key alone was refused'
# apt is given gpg's own export of that key, never the downloaded bytes.
! grep -q 'BEGIN PGP' "$work/first.gpg" || die 'the downloaded file was installed as it came'
[[ $(gpg --homedir "$keys" --batch --show-keys --with-colons "$work/first.gpg" | grep -c '^pub:') == 1 ]] || die 'the installed keyring does not hold one key'
gpg --homedir "$keys" --batch --show-keys --with-colons "$work/first.gpg" | grep -q "^fpr:.*:$first:" || die 'the installed keyring holds another key'
gpgconf --homedir "$keys" --kill all
for file in second.asc first-then-second.asc second-then-first.asc one-block.asc image missing.asc; do
  refused single_signing_key "$work/$file" "$work/refused.gpg" "$first" || die "accepted the key file $file"
  [[ ! -s $work/refused.gpg ]] || die "a keyring was written from $file"
done

digest=$(printf 'a%.0s' {1..64})
reference=ghcr.io/shipkeepdev/shipkeep:1.2.3@sha256:$digest
printf '%s\n' "$reference" >"$work/image"
read_image "$work/image"
[[ $image == "$reference" ]] || die 'the image reference was not read'
ln -s "$work/image" "$work/image-link"
printf '%s\n' "ghcr.io/shipkeepdev/shipkeep:1.2.3" >"$work/image-tag-only"
printf '%s\n' "ghcr.io/shipkeepdev/shipkeep:1.2.3@sha256:$(printf '0%.0s' {1..64})" >"$work/image-dry-run"
printf '%s\nmore\n' "$reference" >"$work/image-two-lines"
# shellcheck disable=SC2016
printf '%s\n' 'ghcr.io/$(id)/shipkeep:1.2.3@sha256:'"$digest" >"$work/image-injection"
for file in missing image-link image-tag-only image-dry-run image-two-lines image-injection; do
  refused read_image "$work/$file" || die "accepted the image file $file"
done

# Every value must reach a container exactly as it was typed, whatever characters it holds.
# shellcheck disable=SC2016,SC1003
values=(plain 'pa$$word$HOME${X}' 'pa ss #word' "it's" 'say "hi"' 'back\slash' 'trail\' "a\\'b" 'a\nb' ' lead trail ' '`id`!&|<>*?~()[]{}' 'pässwörd€' '${POSTGRES_ADMIN_PASSWORD}' '\' '\"' '\$HOME' '$' '"' '' "'" '#start' 'k=v:@%+/,;')
probe=$(sed -n 's/^    image: \(caddy:.*\)$/\1/p' deploy/control-plane/compose.yml)
[[ -n $probe ]] || die 'no image to run the probe with'
mkdir "$work/values"
{
  printf 'services:\n  probe:\n    image: %s\n    network_mode: none\n    environment:\n' "$probe"
  # shellcheck disable=SC2016
  for index in "${!values[@]}"; do printf '      V%s: ${V%s:-}\n' "$index" "$index"; done
} >"$work/values/compose.yml"
{
  printf 'POSTGRES_ADMIN_PASSWORD="must-not-be-substituted"\n'
  for index in "${!values[@]}"; do env_line "V$index" "${values[index]}"; done
} >"$work/values/.env"
docker compose --project-directory "$work/values" run --rm --no-deps -T probe env >"$work/values/seen"
for index in "${!values[@]}"; do
  grep -Fxq -- "V$index=${values[index]}" "$work/values/seen" || die "the value number $index did not reach the container unchanged"
done

# The settings file holds everything the compose file requires.
mkdir "$work/settings"
# The installer's write_env reads these.
# shellcheck disable=SC2034
image=$reference domain=shipkeep.example.com admin_password=$digest app_password=$digest
# shellcheck disable=SC2034
smtp_host=smtp.example.com smtp_port=465 smtp_from=shipkeep@example.com smtp_user=user@example.com smtp_password=$secret
# shellcheck disable=SC2034 # no backup to S3 and no heartbeat: none of their lines
backup_bucket='' heartbeat_backup='' heartbeat_watch=''
write_env "$work/settings/.env"
# The bundle's compose.yml names the image of its release, so the settings do not (ADR 0028, section 3).
! grep -q SHIPKEEP_IMAGE "$work/settings/.env" || die 'the settings name an image, which an upgrade would leave behind'
release=$(bash deploy/control-plane/build-bundle.sh 1.2.3 "$reference" "$work/release")
tar -xzf "$release" -C "$work/release" --strip-components 1
# It never writes through something that is already there.
refused write_env "$work/settings/.env" || die 'an existing settings file was overwritten'
ln -s "$work/settings/elsewhere" "$work/settings/.env.new"
refused write_env "$work/settings/.env.new" || die 'the settings were written through a link'
[[ ! -e $work/settings/elsewhere ]] || die 'the settings followed a link'
cp "$work/release/compose.yml" "$work/release/Caddyfile" "$work/release/registry.yml" "$work/settings/"
docker compose --project-directory "$work/settings" config --format json >"$work/settings/config.json"
grep -qF "\"image\": \"$reference\"" "$work/settings/config.json" || die 'the control plane does not run the image of the bundle'
# Only upgrade.sh puts a control plane on hold.
grep -qF '"SHIPKEEP_HOLD": ""' "$work/settings/config.json" || die 'the control plane starts on hold'
[[ $(grep -c '' "$work/settings/.env") == 9 ]] || die 'unexpected settings file'
# An installation without email (ADR 0020) leaves the mail settings empty: the compose file
# accepts that, hands the control plane an empty host, and keeps the default port.
mkdir "$work/no-email"
# shellcheck disable=SC2034
smtp_host='' smtp_port='' smtp_from='' smtp_user='' smtp_password=''
write_env "$work/no-email/.env"
cp "$work/release/compose.yml" "$work/release/Caddyfile" "$work/release/registry.yml" "$work/no-email/"
docker compose --project-directory "$work/no-email" config --format json >"$work/no-email/config.json"
grep -q '"SMTP_HOST": ""' "$work/no-email/config.json" || die 'an installation without email does not hand an empty SMTP host'
grep -q '"SMTP_PORT": "465"' "$work/no-email/config.json" || die 'an installation without email lost the default SMTP port'
# The registry (ADR 0030) trusts the control plane's token endpoint for the installation's name,
# reads the key the control plane writes, and starts once the control plane is healthy.
grep -q '"REGISTRY_AUTH_TOKEN_REALM": "https://shipkeep.example.com/api/v1/registry/token"' "$work/no-email/config.json" || die 'the registry does not name the token endpoint'
grep -q '"REGISTRY_AUTH_TOKEN_SERVICE": "shipkeep.example.com"' "$work/no-email/config.json" || die 'the registry does not name the installation'
grep -q '"REGISTRY_JWKS_FILE": "/var/lib/shipkeep-registry/jwks.json"' "$work/no-email/config.json" || die 'the control plane does not write the registry key'
! grep -q "$secret" "$work/no-email/.env" || die 'a mail password was written for an installation without email'
for name in SMTP_HOST SMTP_PORT SMTP_FROM SMTP_USER SMTP_PASSWORD; do
  grep -Fxq -- "$name=\"\"" "$work/no-email/.env" || die "an installation without email does not leave $name empty"
done
# The example file stands for that installation too.
cp deploy/control-plane/.env.example "$work/no-email/.env.example"
grep -Eq '^SMTP_HOST=$' "$work/no-email/.env.example" || die 'the example settings still require a mail server'
# Without a monitoring token the control plane gets an empty one, and has no component health; its
# containers' logs are rotated (ADR 0037).
grep -q '"SHIPKEEP_MONITOR_TOKEN": ""' "$work/no-email/config.json" || die 'the control plane does not get the monitoring token setting'
# Each service's but the pause container's, which writes none and must not change (#623), and the
# two extension fields that give it to them.
services=$(docker compose --project-directory "$work/no-email" config --services | grep -c '')
[[ $(grep -c '"driver": "local"' "$work/no-email/config.json") == $((services - 1 + 2)) ]] || die "the containers' logs are not all rotated"
# Metrics and logs are kept 30 days, as the documentation says and as the control plane reads them
# (ADR 0024, ADR 0029): neither has that by default.
[[ $(grep -c '"-retentionPeriod=30d"' "$work/no-email/config.json") == 2 ]] || die 'metrics or logs are not kept 30 days'
# Every image comes from Docker Hub or GitHub. Google's registries refuse the IPv6 addresses of some
# hosting providers, where one image there stopped the whole installation.
docker compose --project-directory "$work/no-email" config --images | sort -u >"$work/images"
! grep -vE '^(ghcr\.io/)?([a-z0-9-]+/)?[a-z0-9-]+(:|@)' "$work/images" || die 'an image comes from another registry than Docker Hub and GitHub'
for name in SHIPKEEP_MONITOR_TOKEN SHIPKEEP_HEARTBEAT_BACKUP_URL SHIPKEEP_HEARTBEAT_WATCH_URL SHIPKEEP_LOG_DRIVER; do
  grep -q "^$name=" deploy/control-plane/.env.example || die "the example settings do not show $name"
done
# The nightly backup and the heartbeats, given to the installer, reach the settings file and, for
# the backup, the container that moves archives; the secret of the access key only there.
mkdir "$work/backups"
# shellcheck disable=SC2034
backup_bucket=shipkeep-backups backup_endpoint=https://s3.eu-central-003.backblazeb2.com backup_region=eu-central-003 backup_prefix='' backup_key_id=003a1b2c3d4e5f60000000001 backup_secret="$secret"
# shellcheck disable=SC2034
heartbeat_backup='https://hc-ping.example.com/backup-4e5f' heartbeat_watch='https://status.example.com/api/push/Ab12?status=up&msg=OK&ping='
write_env "$work/backups/.env"
cp "$work/release/compose.yml" "$work/release/Caddyfile" "$work/release/registry.yml" "$work/backups/"
docker compose --project-directory "$work/backups" --profile backup config --format json >"$work/backups/config.json"
for pair in SHIPKEEP_BACKUP_S3_BUCKET=shipkeep-backups SHIPKEEP_BACKUP_S3_PREFIX=shipkeep/ SHIPKEEP_BACKUP_S3_REGION=eu-central-003 \
  SHIPKEEP_BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID=003a1b2c3d4e5f60000000001 "SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY=$secret"; do
  grep -qF "\"${pair%%=*}\": \"${pair#*=}\"" "$work/backups/config.json" || die "the container that moves archives does not get ${pair%%=*}"
done
[[ $(grep -c -- "$secret" "$work/backups/config.json") == 1 ]] || die 'the secret access key reaches another container than the one that moves archives'
grep -qxF 'SHIPKEEP_HEARTBEAT_WATCH_URL="https://status.example.com/api/push/Ab12?status=up&msg=OK&ping="' "$work/backups/.env" || die 'the heartbeat of the host check was not written'
grep -qxF 'SHIPKEEP_HEARTBEAT_BACKUP_URL="https://hc-ping.example.com/backup-4e5f"' "$work/backups/.env" || die 'the heartbeat of the backup was not written'
[[ $(grep -c '' "$work/backups/.env") == 17 ]] || die 'unexpected settings file with a backup and heartbeats'

# The bundle holds the installer as it is in the repository, and the reference it was given.
archive=$(bash deploy/control-plane/build-bundle.sh 1.2.3 "$reference" "$work/bundle")
[[ $archive == "$work/bundle/shipkeep-control-plane_1.2.3.tar.gz" ]] || die 'unexpected archive name'
tar -tzf "$archive" | sort >"$work/listing"
printf 'shipkeep-control-plane/%s\n' '' .env.example Caddyfile LICENSE NOTICE backup.sh compose.single-machine.yml compose.yml image install.sh registry-gc.sh registry.yml upgrade.sh watch.sh | cmp -s - "$work/listing" || die 'unexpected bundle content'
tar -xzf "$archive" -C "$work"
cmp -s "$installer" "$work/shipkeep-control-plane/install.sh" || die 'the bundled installer differs'
[[ -x $work/shipkeep-control-plane/install.sh ]] || die 'the bundled installer is not executable'
[[ -x $work/shipkeep-control-plane/watch.sh ]] || die 'the bundled host check is not executable'
[[ -x $work/shipkeep-control-plane/upgrade.sh ]] || die 'the bundled upgrade is not executable'
grep -qxF "  image: $reference" "$work/shipkeep-control-plane/compose.yml" || die 'the bundled compose.yml does not name its image'
! grep -v '^ *#' "$work/shipkeep-control-plane/compose.yml" | grep -q SHIPKEEP_IMAGE || die 'the bundled compose.yml still asks for an image'
read_image "$work/shipkeep-control-plane/image"
[[ $image == "$reference" ]] || die 'the bundle does not carry its image reference'
bash deploy/control-plane/build-bundle.sh 1.2.3 "$reference" "$work/again" >/dev/null
cmp -s "$archive" "$work/again/shipkeep-control-plane_1.2.3.tar.gz" || die 'the bundle is not reproducible'
refused bash deploy/control-plane/build-bundle.sh ../1.2.3 "$reference" "$work/bad" || die 'accepted a version with a path'
refused bash deploy/control-plane/build-bundle.sh 1.2.4 "$reference" "$work/bad" || die 'accepted a tag that is not the version'
refused bash deploy/control-plane/build-bundle.sh 1.2.3 ghcr.io/shipkeepdev/shipkeep:1.2.3 "$work/bad" || die 'accepted a reference without a digest'
[[ ! -e $work/bad ]] || die 'a refused bundle left files behind'
# Single machine (ADR 0021): the answers and the slug of the first organization.
for answer in yes no y n; do valid_yes_no "$answer" || die "refused the answer $answer"; done
for answer in '' Yes oui 'yes ' $'yes\n' maybe; do refused valid_yes_no "$answer" || die "accepted the answer $answer"; done
valid_organization 'Atelier Nord' || die 'refused an organization name'
valid_organization "$(printf 'a%.0s' {1..80})" || die 'refused 80 characters'
# shellcheck disable=SC2016
for name in '' ' Atelier' 'Atelier ' "$(printf 'a%.0s' {1..81})" $'Atelier\nNord' $'Atelier\tNord' 'Café'; do
  refused valid_organization "$name" || die "accepted the organization name $name"
done
[[ $(organization_slug 'Atelier Nord') == atelier-nord ]] || die 'slug of Atelier Nord'
[[ $(organization_slug '  ACME -- Corp!!  ') == acme-corp ]] || die "slug of ACME: $(organization_slug '  ACME -- Corp!!  ')"
[[ $(organization_slug '42 Labs') == org-42-labs ]] || die 'a slug must start with a letter'
[[ $(organization_slug "$(printf 'ab-%.0s' {1..30})") =~ ^[a-z][a-z0-9-]{0,39}$ ]] || die 'a long slug'
[[ $(organization_slug "$(printf 'ab-%.0s' {1..30})") != *- ]] || die 'a slug ends with a hyphen'
printf 'cgroup2 /sys/fs/cgroup cgroup2 rw,nsdelegate,memory_recursiveprot 0 0\n' >"$work/mounts"
cgroup2_recursiveprot "$work/mounts" || die 'memory_recursiveprot not found'
printf 'cgroup2 /sys/fs/cgroup cgroup2 rw,nsdelegate 0 0\n' >"$work/mounts"
refused cgroup2_recursiveprot "$work/mounts" || die 'accepted cgroup v2 without memory_recursiveprot'
printf 'MemTotal:        4028292 kB\n' >"$work/meminfo"
[[ $(memory_total_bytes "$work/meminfo") == 4124971008 ]] || die 'memory misread'
# The same values as the server installer, which writes the agent's half of the reservation.
grep -qxF 'reserved_memory_bytes=1073741824' deploy/install.sh || die 'the installers reserve different memory'
grep -qxF 'minimum_memory_bytes=3221225472' deploy/install.sh || die 'the installers need different memory'
# Refused single-machine answers stop before anything is asked or changed.
for options in '--single-machine maybe' "--single-machine yes --organization $(printf 'a%.0s' {1..81})"; do
  # shellcheck disable=SC2086 # the options are words on purpose
  if bash "$installer" $options </dev/null >"$work/output" 2>&1; then die "accepted $options"; fi
  grep -Eq 'single-machine|organization name' "$work/output" || die "refused $options for another reason: $(cat "$work/output")"
done
# The registry's garbage collection (ADR 0030): registry-gc.sh, with the read-only switch of
# compose.yml, frees what retention deleted, keeps what a tag names, and leaves the registry
# writable. Token authentication is left out: it is not what this checks.
gc=$work/gc
mkdir "$gc"
registry_image=$(sed -n 's/^    image: \(registry:.*\)$/\1/p' deploy/control-plane/compose.yml)
readonly_switch=$(grep -F 'REGISTRY_STORAGE_MAINTENANCE_READONLY:' deploy/control-plane/compose.yml)
[[ -n $registry_image && -n $readonly_switch ]] || die 'the registry service has no image or no read-only switch'
sed '/^auth:/,$d' deploy/control-plane/registry.yml >"$gc/registry.yml"
printf 'services:\n  registry:\n    image: %s\n    environment:\n%s\n    volumes:\n      - ./registry.yml:/etc/distribution/config.yml:ro\n      - data:/var/lib/registry\n    ports: ["127.0.0.1::5000"]\nvolumes:\n  data:\n' \
  "$registry_image" "$readonly_switch" >"$gc/compose.yml"
cp deploy/control-plane/registry-gc.sh "$gc/"
gc_compose() { (cd "$gc" && docker compose "$@"); }
# The test registry goes, with its volume, even when a check fails.
trap 'gc_compose down -v >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
gc_compose up -d --wait >/dev/null
registry_url() { printf 'http://%s' "$(gc_compose port registry 5000)"; }
# A registry nothing was pushed to yet: there is nothing to collect, and it stays writable.
(cd "$gc" && bash registry-gc.sh >"$gc/output" 2>&1) || die "the collection of an empty registry failed: $(cat "$gc/output")"
grep -qF 'nothing to collect' "$gc/output" || die "the collection of an empty registry said: $(cat "$gc/output")"
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST "$(registry_url)/v2/acme/app/blobs/uploads/") == 202 ]] || die 'the collection of an empty registry left it read-only'
upload() {
  local data=$1 digest location
  digest="sha256:$(printf '%s' "$data" | sha256sum | cut -d' ' -f1)"
  location=$(curl -fsS -D - -o /dev/null -X POST "$(registry_url)/v2/acme/app/blobs/uploads/" | sed -n 's/^[Ll]ocation: //p' | tr -d '\r')
  [[ $location == http* ]] || location="$(registry_url)$location"
  [[ $location == *\?* ]] && location="$location&digest=$digest" || location="$location?digest=$digest"
  curl -fsS -o /dev/null -X PUT -H 'content-type: application/octet-stream' --data-binary "$data" "$location"
  printf '{"digest":"%s","size":%d}' "$digest" "${#data}"
}
push_image() {
  local config layer manifest
  config=$(upload "{\"seed\":\"$1\"}")
  layer=$(upload "layer of $1")
  manifest="{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"config\":${config%\}},\"mediaType\":\"application/vnd.oci.image.config.v1+json\"},\"layers\":[${layer%\}},\"mediaType\":\"application/vnd.oci.image.layer.v1.tar+gzip\"}]}"
  curl -fsS -o /dev/null -X PUT -H 'content-type: application/vnd.oci.image.manifest.v1+json' --data-binary "$manifest" "$(registry_url)/v2/acme/app/manifests/$1"
  printf 'sha256:%s' "$(printf '%s' "$manifest" | sha256sum | cut -d' ' -f1)"
}
blobs() { gc_compose exec -T registry find /var/lib/registry/docker/registry/v2/blobs -name data | wc -l; }
push_image 1 >/dev/null
push_image 2 >/dev/null
# Tag 3 names the manifest of tag 2, as a release a rollback copied does.
manifest=$(curl -fsS -H 'accept: application/vnd.oci.image.manifest.v1+json' "$(registry_url)/v2/acme/app/manifests/2")
curl -fsS -o /dev/null -X PUT -H 'content-type: application/vnd.oci.image.manifest.v1+json' --data-binary "$manifest" "$(registry_url)/v2/acme/app/manifests/3"
[[ $(blobs) == 6 ]] || die 'the test images were not pushed'
# What retention does: it removes tags, never a manifest.
for tag in 1 2; do
  curl -fsS -o /dev/null -X DELETE "$(registry_url)/v2/acme/app/manifests/$tag" || die "the tag $tag was not deleted"
done
(cd "$gc" && bash registry-gc.sh >"$gc/output" 2>&1) || die "the garbage collection failed: $(cat "$gc/output")"
# The manifest no tag names goes with its layers; the one tag 3 still names stays.
[[ $(blobs) == 3 ]] || die "the garbage collection left $(blobs) blobs, not 3"
[[ $(curl -fsS "$(registry_url)/v2/acme/app/tags/list") == '{"name":"acme/app","tags":["3"]}' ]] || die 'the kept tag is gone'
[[ $(curl -fsS -H 'accept: application/vnd.oci.image.manifest.v1+json' "$(registry_url)/v2/acme/app/manifests/3") == "$manifest" ]] || die 'the kept image is not served'
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST "$(registry_url)/v2/acme/app/blobs/uploads/") == 202 ]] || die 'the registry is still read-only'
# A second collection while one runs is refused, and leaves the registry as it was.
if (cd "$gc" && flock registry-gc.lock bash registry-gc.sh >"$gc/output" 2>&1); then die 'two collections ran at once'; fi
grep -qF 'Another collection is running.' "$gc/output" || die "the second collection failed for another reason: $(cat "$gc/output")"
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST "$(registry_url)/v2/acme/app/blobs/uploads/") == 202 ]] || die 'a refused collection changed the registry'
# A Docker in front of the real one: GC_TEST=unwritable fails making the registry writable again,
# GC_TEST=hang holds the collection until a signal stops it.
mkdir "$gc/bin"
cat >"$gc/bin/docker" <<EOF2
#!/usr/bin/env bash
case \${GC_TEST:-} in
unwritable) [[ \${SHIPKEEP_REGISTRY_READ_ONLY:-} != false ]] || exit 1 ;;
hang) [[ " \$* " != *' garbage-collect '* ]] || { : >"$gc/collecting"; exec sleep 60; } ;;
esac
exec $(command -v docker) "\$@"
EOF2
chmod +x "$gc/bin/docker"
# A run that cannot make the registry writable again fails, even when the collection worked.
if (cd "$gc" && GC_TEST=unwritable PATH="$gc/bin:$PATH" bash registry-gc.sh >"$gc/output" 2>&1); then die 'a run that left the registry read-only succeeded'; fi
grep -qF 'could not be made writable again' "$gc/output" || die "the run failed for another reason: $(cat "$gc/output")"
gc_compose up -d --wait >/dev/null
# A run stopped by a signal, as systemctl stop sends it to every process of the unit, still makes
# the registry writable again.
(cd "$gc" && GC_TEST=hang PATH="$gc/bin:$PATH" exec setsid bash registry-gc.sh >"$gc/output" 2>&1) &
stopped=$!
for _ in $(seq 100); do
  [[ -e $gc/collecting ]] && break
  sleep 0.1
done
[[ -e $gc/collecting ]] || die "the collection did not start: $(cat "$gc/output")"
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST "$(registry_url)/v2/acme/app/blobs/uploads/") != 202 ]] || die 'the registry takes pushes while it collects'
kill -TERM -- "-$stopped"
if wait "$stopped"; then die 'a stopped collection reported success'; fi
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST "$(registry_url)/v2/acme/app/blobs/uploads/") == 202 ]] || die "a stopped collection left the registry read-only: $(cat "$gc/output")"
gc_compose down -v >/dev/null 2>&1 || true
trap 'rm -rf -- "$work"' EXIT
# It collects only once the registry refuses pushes.
awk '/SHIPKEEP_REGISTRY_READ_ONLY=true/ { readonly = NR } /garbage-collect/ { collect = NR } END { exit !(readonly && collect && readonly < collect) }' \
  deploy/control-plane/registry-gc.sh || die 'the collection runs while the registry takes pushes'
# The units that run it daily: as root, from the installation's directory, after Docker.
service=$(registry_gc_service /opt/shipkeep)
grep -qxF 'WorkingDirectory=/opt/shipkeep' <<<"$service" || die 'the collection runs elsewhere'
grep -qxF 'ExecStart=/opt/shipkeep/registry-gc.sh' <<<"$service" || die 'the collection runs something else'
grep -qxF 'After=docker.service' <<<"$service" || die 'the collection may run before Docker'
grep -qxF 'OnCalendar=*-*-* 03:30:00 UTC' <<<"$(registry_gc_timer)" || die 'the collection does not run at 03:30 UTC'
# The upgrade from an earlier release writes the same units by hand (INSTALL.md, Upgrade).
documented_unit() {
  awk -v start="cat >/etc/systemd/system/shipkeep-registry-gc.$1 <<$2" '$0 == start { on = 1; next } on && $0 == "EOF" { exit } on' docs/INSTALL.md
}
# shellcheck disable=SC2016 # $dir is the documentation's own variable, replaced here
[[ $(documented_unit service EOF | sed 's|\$dir|/opt/shipkeep|g') == "$(registry_gc_service /opt/shipkeep)" ]] || die 'INSTALL.md writes another collection service than the installer'
[[ $(documented_unit timer "'EOF'") == "$(registry_gc_timer)" ]] || die 'INSTALL.md writes another collection timer than the installer'
# The registry receives only nothing or one bounded bearer token (#543): the Caddyfile, run by the
# Caddy that Compose pins. There is no registry or API behind it here, so what passes answers 502.
caddy_test=shipkeep-caddyfile-test-$$
docker run -d --rm --name "$caddy_test" -e SHIPKEEP_DOMAIN=http://localhost:8080 -e SHIPKEEP_REGISTRY_MAX_BLOB=2GiB \
  -v "$PWD/deploy/control-plane/Caddyfile:/etc/caddy/Caddyfile:ro" \
  --entrypoint timeout "$probe" 120 caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
answer() {
  local path=$1
  shift
  docker exec "$caddy_test" wget -q -S -O /dev/null "$@" "http://localhost:8080$path" 2>&1 |
    sed -n 's/^ *HTTP\/[0-9.]* \([0-9]*\).*/\1/p' | head -1
}
for _ in $(seq 1 30); do [[ -n $(answer /v2/) ]] && break; sleep 1; done
segment() { printf 'A%.0s' $(seq "$1"); }
ours="Bearer $(segment 110).$(segment 470).$(segment 86)"
[[ $(answer /v2/) == 502 ]] || die 'a request without a token did not reach the registry'
[[ $(answer /v2/acme/app/manifests/1 --header "Authorization: $ours") == 502 ]] || die 'a token of ours did not reach the registry'
[[ $(answer /v2/ --header "Authorization: bearer ${ours#Bearer }") == 502 ]] || die 'a token with a lowercase scheme did not reach the registry'
[[ $(answer /v2/ --header "Authorization: Bearer $(segment 513).$(segment 470).$(segment 86)") == 401 ]] || die 'an oversized token header reached the registry'
[[ $(answer /v2/ --header 'Authorization: Bearer {"protected":"x","payload":"x","signature":"x"}') == 401 ]] || die 'a JSON token reached the registry'
[[ $(answer /v2/ --header 'Authorization: Basic dXNlcjpwYXNz') == 401 ]] || die 'basic credentials reached the registry'
[[ $(answer /v2/ --header "Authorization: $ours" --header "Authorization: $ours") == 401 ]] || die 'two tokens reached the registry'
[[ $(answer /api/v1/ready --header "Authorization: Bearer $(segment 600).x.y") == 502 ]] || die 'the filter reaches beyond the registry'
# A blob is one request (ADR 0037): appending to an upload is refused before the registry.
appended=$(docker exec "$caddy_test" sh -c "printf 'PATCH /v2/acme/app/blobs/uploads/x HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: $ours\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' | nc localhost 8080" | sed -n '1s/^HTTP\/1\.1 \([0-9]*\).*/\1/p')
[[ $appended == 405 ]] || die 'an upload was appended to'
[[ $(answer /v2/acme/app/blobs/uploads/x --header "Authorization: $ours") == 502 ]] || die 'an upload was not read'
docker rm -f "$caddy_test" >/dev/null 2>&1 || true

# --rejoin (#892): the agent of a machine restored onto enrolls again in the restored installation.
refuse 'Invalid --rejoin' --rejoin not-an-organization
refuse 'Give --rejoin with --dir only' --rejoin 0190f5a8-7b1c-7e2d-8f3a-00000000aa01 --domain shipkeep.example.com
rejoin_root=$work/rejoin before=0190f5a8-7b1c-7e2d-8f3a-00000000aa01 after=0190f5a8-7b1c-7e2d-8f3a-00000000aa02
old_pin=sha256:$(printf 'a%.0s' {1..64}) new_pin=sha256:$(printf 'b%.0s' {1..64})
rejoined() (
  # shellcheck disable=SC2034 # read by the installer's functions
  agent_root=$rejoin_root rejoin_seconds=4 directory=$rejoin_root
  # shellcheck disable=SC2329 # stand-ins of the installer's commands
  compose() {
    case "$*" in
      *'server ca-fingerprint') printf '%s\n' "$new_pin" ;;
      *"join-token --organization $after") printf '%s\n' "$(printf 'T%.0s' {1..43})" ;;
      *) return 1 ;;
    esac
  }
  # shellcheck disable=SC2329
  systemctl() {
    printf '%s\n' "$*" >>"$rejoin_root/calls"
    # The agent spends its token at its start.
    if [[ $1 == start && -f $rejoin_root/etc/shipkeep/join-token ]]; then
      printf '{"organization_id": "%s"}\n' "$after" >"$rejoin_root/var/lib/shipkeep/credentials.json"
      rm -f -- "$rejoin_root/etc/shipkeep/join-token"
    fi
  }
  # shellcheck disable=SC2329
  agent_file() { install -m 0600 -- "$1" "$2"; }
  rejoin_this_machine "$1"
)
rm -rf -- "$rejoin_root"
mkdir -p "$rejoin_root/etc/shipkeep" "$rejoin_root/var/lib/shipkeep"
printf "control_plane:\n  address: 'shipkeep.example.com:7443'\n  ca_fingerprint: '%s'\n  join_token_file: /etc/shipkeep/join-token\nnode:\n  role: control-plane-only\n" "$old_pin" >"$rejoin_root/etc/shipkeep/agent.yaml"
printf '{"organization_id": "%s"}\n' "$before" >"$rejoin_root/var/lib/shipkeep/credentials.json"
cp "$rejoin_root/etc/shipkeep/agent.yaml" "$work/agent-before.yaml"
# An organization the installation does not know: nothing changes, nothing stops.
refused rejoined 0190f5a8-7b1c-7e2d-8f3a-00000000aa09 || die 'an unknown organization was joined'
grep -q 'No join token for that organization' "$work/output" || die "the unknown organization was not said: $(<"$work/output")"
cmp -s "$work/agent-before.yaml" "$rejoin_root/etc/shipkeep/agent.yaml" && [[ ! -e $rejoin_root/calls ]] || die 'a refused rejoin changed something'
# Stopped once its credentials of before are gone: the next run goes on, and nothing is refused.
(
  # shellcheck disable=SC2329 # the stop of a run cut short there
  dd() { exit 1; }
  # shellcheck disable=SC2030,SC2031 # the stand-in stays in this subshell
  if rejoined "$after" >"$work/output" 2>&1; then exit 1; fi
) || die 'a rejoin cut short said it had joined'
[[ ! -e $rejoin_root/var/lib/shipkeep/credentials.json ]] || die 'the credentials of before were kept'
: >"$rejoin_root/calls"
rejoined "$after" >"$work/output" 2>&1 || die "the agent did not join: $(<"$work/output")"
[[ ! -e $(echo "$rejoin_root"/var/lib/shipkeep-cp-rejoin.*) ]] || die 'a draft folder was left'
[[ $(<"$rejoin_root/calls") == $'stop shipkeep-agent\nstart shipkeep-agent' ]] || die "unexpected service calls: $(<"$rejoin_root/calls")"
grep -qxF "  ca_fingerprint: '$new_pin'" "$rejoin_root/etc/shipkeep/agent.yaml" || die 'the new authority is not pinned'
diff <(grep -v ca_fingerprint "$work/agent-before.yaml") <(grep -v ca_fingerprint "$rejoin_root/etc/shipkeep/agent.yaml") >/dev/null || die 'another setting of the agent changed'
[[ $(stat -c %a "$rejoin_root/etc/shipkeep/agent.yaml") == 600 ]] || die 'the settings are readable by others'
grep -qxF "organization_id=$after" "$rejoin_root/install-state" || die 'the organization was not recorded'
[[ ! -e $rejoin_root/etc/shipkeep/join-token.new && ! -e $rejoin_root/etc/shipkeep/agent.yaml.new ]] || die 'a draft was left in the folder of the agent'
# Again: enrolled already, nothing stops.
: >"$rejoin_root/calls"
rejoined "$after" >"$work/output" 2>&1 || die "a second rejoin failed: $(<"$work/output")"
grep -q 'enrolled in this installation already' "$work/output" || die "a second rejoin did not say it was done: $(<"$work/output")"
[[ ! -s $rejoin_root/calls ]] || die 'a second rejoin stopped the agent'
rm -rf -- "$rejoin_root"

printf 'Control plane installer checks passed.\n'
