#!/usr/bin/env bash
# upgrade.sh on real containers, with the machine's systemd (ADR 0028, section 3): from the published
# v0.1.0-beta.3, which its .env names, to the image under test, back, and on through releases made from
# that image: one adds a migration, one has a migration that fails, one never answers. Takes the ports
# 80, 443 and 7443, and needs sudo: for a machine of the CI.
#   upgrade_real_test.sh IMAGE separate|single-machine
set -Eeuo pipefail
trap 'printf "Line %s failed: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR
cd "$(dirname "$0")/../.."
image=${1:?usage: upgrade_real_test.sh IMAGE separate|single-machine} mode=${2:?separate or single-machine}
work=$(mktemp -d) registry=shipkeep-upgrade-test-registry opt=/opt/shipkeep
program=/usr/local/libexec/shipkeep-upgrade settings=/etc/systemd/system/shipkeep-upgrade.service.d
files=(--file "$opt/compose.yml")
case $mode in
  separate) ;;
  single-machine) files+=(--file "$opt/compose.single-machine.yml") ;;
  *) printf 'Unknown mode: %s\n' "$mode" >&2 && exit 1 ;;
esac
[[ ! -e $opt ]] || { printf '%s exists: this machine runs Shipkeep.\n' "$opt" >&2; exit 1; }
cleanup() {
  status=$?
  if ((status)); then
    sudo sh -c "cat $opt/upgrades/state" 2>/dev/null || true
    sudo journalctl --unit shipkeep-upgrade.service --no-pager --lines 200 || true
    compose ps --all || true
    compose logs --tail 60 control-plane migrate || true
    # Who holds the ports the control plane publishes, when Docker says one is already in use.
    sudo ss -ltnp '( sport = :80 or sport = :443 or sport = :7443 )' || true
  fi
  sudo systemctl disable --quiet --now shipkeep-upgrade.path shipkeep-upgrade.timer 2>/dev/null || true
  sudo systemctl stop shipkeep-upgrade.service 2>/dev/null || true
  compose down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  docker rm --force --volumes "$registry" >/dev/null 2>&1 || true
  sudo rm -rf -- "$opt" "$work" /var/lib/shipkeep-upgrade /var/lib/shipkeep/control-plane "$program" "$settings" \
    /etc/systemd/system/shipkeep-upgrade.path /etc/systemd/system/shipkeep-upgrade.service /etc/systemd/system/shipkeep-upgrade.timer
  sudo systemctl daemon-reload
  exit "$status"
}
trap cleanup EXIT
die() {
  printf 'FAILED (%s): %s\n' "$mode" "$1" >&2
  [[ ! -s $work/output ]] || sed 's/^/  | /' "$work/output" >&2
  exit 1
}
compose() { sudo docker compose --project-directory "$opt" "${files[@]}" "$@"; }
psql() { compose exec -T postgres psql --username=shipkeep_admin --dbname=shipkeep --no-psqlrc --quiet --tuples-only --no-align "$@" </dev/null; }

# Not the port of the control plane's own registry, which a single machine publishes.
docker run --detach --name "$registry" --publish 127.0.0.1:5001:5000 "$(sed -n 's/^    image: \(registry:.*\)$/\1/p' deploy/control-plane/compose.yml)" >/dev/null
until curl -sf http://127.0.0.1:5001/v2/ >/dev/null; do sleep 1; done

# release VERSION DOCKERFILE_LINES: an image over the one under test, and its bundle.
release() {
  local version=$1 tag=localhost:5001/shipkeep:$1 reference
  mkdir -p "$work/$version" "$work/context"
  printf 'FROM %s\nENV SHIPKEEP_VERSION=%s\n%s\n' "$image" "$version" "${2:-}" >"$work/Dockerfile"
  docker build --quiet --tag "$tag" --file "$work/Dockerfile" "$work/context" >/dev/null
  docker push --quiet "$tag" >/dev/null
  reference=$tag@$(docker inspect --format '{{index .RepoDigests 0}}' "$tag" | cut -d@ -f2)
  bash deploy/control-plane/build-bundle.sh "$version" "$reference" "$work/archives" >/dev/null
  tar -xzf "$work/archives/shipkeep-control-plane_$version.tar.gz" -C "$work/$version" --strip-components 1
}
migration() {
  mkdir -p "$work/context/$1"
  printf '%s\n' "$2" >"$work/context/$1/migration.sql"
}
migration 29991231000000_second 'CREATE TABLE upgrade_test (note text NOT NULL); INSERT INTO upgrade_test VALUES ('"'made by 1.0.2'"');'
migration 29991231000001_third 'DROP TABLE upgrade_test; SELECT 1 / 0;'
second='COPY 29991231000000_second ./prisma/migrations/29991231000000_second'
release 1.0.1
release 1.0.2 "$second"
release 1.0.3 "$second
COPY 29991231000001_third ./prisma/migrations/29991231000001_third"
# Its process runs and never listens.
release 1.0.4 "$second"'
CMD ["node", "-e", "setInterval(() => undefined, 1000)"]'

# What people installed: the bundle of beta.3, the bytes whose signature was checked when it came out.
beta=0.1.0-beta.3 beta_digest=f3e6e23c4c18db6c023c4e8fed93ea61466f58eb4d574733843d76725e2221d7
curl -fsSL --retry 5 --output "$work/beta.tar.gz" "https://github.com/shipkeepdev/shipkeep/releases/download/v$beta/shipkeep-control-plane_$beta.tar.gz"
sha256sum --check --status <<<"$beta_digest  $work/beta.tar.gz" || die 'the bundle of beta.3 is not the one published'
mkdir "$work/$beta" && tar -xzf "$work/beta.tar.gz" -C "$work/$beta" --strip-components 1
sudo install -d -m 0755 "$opt"
sudo install -m 0644 "$work/$beta/"{compose.yml,compose.single-machine.yml,Caddyfile,registry.yml} "$opt/"
sudo install -m 0755 "$work/$beta/"{backup.sh,registry-gc.sh,watch.sh} "$opt/"
printf 'SHIPKEEP_IMAGE=%s\nSHIPKEEP_DOMAIN=shipkeep.test\nPOSTGRES_ADMIN_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\n' \
  "$(<"$work/$beta/image")" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" | sudo install -m 0600 /dev/stdin "$opt/.env"
compose up -d
openssl rand -base64 24 | compose exec -T control-plane node main.js account create --email owner@example.com >/dev/null || die 'the first account was not created'
# What a command run by hand leaves: a second container of the same service.
compose run --no-deps --entrypoint true control-plane >/dev/null 2>&1 || die 'a command in a container of its own failed'
# A release that never answers is not waited for ten minutes here.
sudo install -d -m 0755 "$settings"
printf '[Service]\nEnvironment=SHIPKEEP_UPGRADE_HEALTHY_SECONDS=120\n' | sudo install -m 0644 /dev/stdin "$settings/test.conf"

running() { sudo docker inspect --format '{{.Config.Image}}' "$(sudo docker ps --quiet --filter label=com.docker.compose.project=shipkeep --filter label=com.docker.compose.service=control-plane)"; }
# What runs, with its own files, and that it serves people.
runs() {
  local answer file
  answer=$(compose exec -T control-plane node -e "fetch('http://127.0.0.1:3000/api/v1/auth/options').then(async (r) => console.log(process.env.SHIPKEEP_VERSION, r.status, process.env.SHIPKEEP_HOLD || 'open'))" </dev/null)
  [[ $answer == "$1 200 open" ]] || die "$2: $1 does not serve: $answer"
  [[ $(running) == "$(<"$work/$1/image")" ]] || die "$2: another image runs"
  for file in compose.yml compose.single-machine.yml Caddyfile registry.yml backup.sh registry-gc.sh watch.sh; do
    cmp -s "$work/$1/$file" "$opt/$file" || die "$2: $file is not that of $1"
  done
}
# The accounts, the audit log, the migrations, and what each release wrote.
holds() { psql --command="SELECT (SELECT count(*) FROM users) || ' ' || (SELECT md5(string_agg(id::text, ',' ORDER BY id)) FROM audit_events) || ' ' || (SELECT count(*) FROM _prisma_migrations)"; }
notes() { psql --command="SELECT string_agg(note, ', ' ORDER BY note) FROM upgrade_test"; }
# "<copies of before> <databases set aside>".
databases() { psql --command="SELECT count(*) FILTER (WHERE datname LIKE 'shipkeep_before_upgrade_%') || ' ' || count(*) FILTER (WHERE datname LIKE 'shipkeep_failed_upgrade_%') FROM pg_database"; }
# shellcheck disable=SC2024 # the output belongs to the test
by_hand() { sudo bash "$work/$1/upgrade.sh" --dir "$opt" >"$work/output" 2>&1; }
# It wants a certificate of the client's too: s_client fails, after it has shown the server's.
gateway() { { openssl s_client -connect 127.0.0.1:7443 </dev/null 2>/dev/null || true; } | openssl x509 -noout -issuer; }
runs "$beta" 'before'
before=$(holds) issuer=$(gateway)
[[ $before == 1\ * && -n $issuer ]] || die "unexpected installation: $before, $issuer"

printf 'From %s, by hand...\n' "$beta"
by_hand 1.0.1 || die 'the upgrade failed'
runs 1.0.1 'after the upgrade'
after=$(holds)
[[ ${after% *} == "${before% *}" && ${after##* } -gt ${before##* } ]] || die "the data changed, or no migration ran: $before, then $after"
[[ $(databases) == '1 0' && $(gateway) == "$issuer" ]] || die 'the copy was not kept, or the certificate authority changed'
for unit in path timer; do systemctl is-active --quiet "shipkeep-upgrade.$unit" || die "shipkeep-upgrade.$unit does not run"; done

printf 'Back to %s, on request...\n' "$beta"
# shellcheck disable=SC2024 # the output belongs to the test
printf 'go back\n' | sudo "$program" --go-back --dir "$opt" >"$work/output" 2>&1 || die 'going back failed'
runs "$beta" 'after going back'
[[ $(holds) == "$before" && $(databases) == '0 1' && $(gateway) == "$issuer" ]] || die "going back lost something: $(holds), databases $(databases)"
by_hand 1.0.1 || die 'the second upgrade failed'
runs 1.0.1 'after the second upgrade'

printf 'Asked by the agent...\n'
sudo install -d -m 0755 /var/lib/shipkeep/control-plane
sudo install -m 0600 "$work/archives/shipkeep-control-plane_1.0.2.tar.gz" /var/lib/shipkeep/control-plane/bundle.tar.gz
id=$(</proc/sys/kernel/random/uuid)
printf 'id=%s\nversion=1.0.2\nsha256=%s\n' "$id" "$(sha256sum "$work/archives/shipkeep-control-plane_1.0.2.tar.gz" | cut -d' ' -f1)" >"$work/request"
sudo install -m 0600 "$work/request" /var/lib/shipkeep/control-plane/request.new
sudo mv /var/lib/shipkeep/control-plane/request.new /var/lib/shipkeep/control-plane/request
deadline=$((SECONDS + 600))
until grep -qFx "id=$id" /var/lib/shipkeep-upgrade/result 2>/dev/null; do
  ((SECONDS < deadline)) || die 'nothing answered the request'
  sleep 2
done
grep -qFx state=succeeded /var/lib/shipkeep-upgrade/result || die "unexpected answer: $(</var/lib/shipkeep-upgrade/result)"
runs 1.0.2 'on request'
[[ $(notes) == 'made by 1.0.2' && $(databases) == '2 1' ]] || die "the migration did not run, or the copy was not kept: $(notes), databases $(databases)"
psql --command="INSERT INTO upgrade_test VALUES ('written by people')"
after=$(holds)

# Back exactly where it was: a migration that fails halfway, then a release that never answers.
aside=1
for broken in 1.0.3 1.0.4; do
  printf 'To %s, which does not work...\n' "$broken"
  if by_hand "$broken"; then die "$broken was installed"; fi
  aside=$((aside + 1))
  sudo journalctl --unit shipkeep-upgrade.service --no-pager --output cat --lines 400 | grep -q "The upgrade to $broken failed. 1.0.2 runs again" || die "$broken: going back was not said"
  runs 1.0.2 "after $broken"
  [[ $(holds) == "$after" && $(notes) == 'made by 1.0.2, written by people' && $(databases) == "2 $aside" ]] || die "$broken lost something: $(holds), $(notes), databases $(databases)"
done
if by_hand 1.0.1; then die 'an older release was installed'; fi
runs 1.0.2 'after an older release'

printf 'Everything killed while the new release is on hold, as by a power cut...\n'
by_hand 1.0.4 &
until [[ $(running 2>/dev/null) == "$(<"$work/1.0.4/image")" ]]; do sleep 1; done
sudo systemctl kill --signal=KILL shipkeep-upgrade.service
if wait "$!"; then die 'a killed upgrade was said to be a success'; fi
sudo systemctl start shipkeep-upgrade.service || die 'the next run did not finish what was cut short'
runs 1.0.2 'after a power cut'
[[ $(holds) == "$after" && $(notes) == 'made by 1.0.2, written by people' && $(databases) == "2 $((aside + 1))" ]] || die "the power cut lost something: $(holds), $(notes), databases $(databases)"
[[ $(gateway) == "$issuer" ]] || die 'the certificate authority changed'
printf 'Real upgrade checks passed (%s).\n' "$mode"
