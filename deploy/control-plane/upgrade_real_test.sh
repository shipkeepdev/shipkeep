#!/usr/bin/env bash
# upgrade.sh on real containers (ADR 0028, section 3): the control plane's image, its PostgreSQL and its
# migrations. Releases that follow one another are made from one image: one adds a migration, one has a
# migration that fails, one never answers. Takes the ports 80, 443 and 7443, and needs sudo: for a
# machine of the CI.
#   upgrade_real_test.sh IMAGE
set -euo pipefail
cd "$(dirname "$0")/../.."
image=${1:?usage: upgrade_real_test.sh IMAGE}
work=$(mktemp -d) registry=shipkeep-upgrade-test-registry opt=/opt/shipkeep
[[ ! -e $opt ]] || { printf '%s exists: this machine runs Shipkeep.\n' "$opt" >&2; exit 1; }
cleanup() {
  status=$?
  if ((status)); then
    sudo sh -c "cat $opt/upgrades/state" 2>/dev/null || true
    compose ps --all || true
    compose logs --tail 60 control-plane migrate || true
  fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  docker rm --force --volumes "$registry" >/dev/null 2>&1 || true
  sudo rm -rf -- "$opt" "$work" /var/lib/shipkeep-upgrade
  exit "$status"
}
trap cleanup EXIT
die() {
  printf 'FAILED: %s\n' "$1" >&2
  exit 1
}
compose() { sudo docker compose --project-directory "$opt" --file "$opt/compose.yml" "$@"; }
psql() { compose exec -T postgres psql --username=shipkeep_admin --dbname=shipkeep --no-psqlrc --quiet --tuples-only --no-align "$@" </dev/null; }

docker run --detach --name "$registry" --publish 127.0.0.1:5000:5000 "$(sed -n 's/^    image: \(registry:.*\)$/\1/p' deploy/control-plane/compose.yml)" >/dev/null
until curl -sf http://127.0.0.1:5000/v2/ >/dev/null; do sleep 1; done

# release VERSION DOCKERFILE_LINES: an image over the one under test, and its bundle.
release() {
  local version=$1 tag=localhost:5000/shipkeep:$1 reference
  mkdir -p "$work/$version"
  printf 'FROM %s\nENV SHIPKEEP_VERSION=%s\n%s\n' "$image" "$version" "${2:-}" >"$work/Dockerfile"
  docker build --quiet --tag "$tag" --file "$work/Dockerfile" "$work/context" >/dev/null
  docker push --quiet "$tag" >/dev/null
  reference=$tag@$(docker inspect --format '{{index .RepoDigests 0}}' "$tag" | cut -d@ -f2)
  bash deploy/control-plane/build-bundle.sh "$version" "$reference" "$work/archives" >/dev/null
  tar -xzf "$work/archives/shipkeep-control-plane_$version.tar.gz" -C "$work/$version" --strip-components 1
  printf '%s' "$reference" >"$work/$version.reference"
}
migration() {
  mkdir -p "$work/context/$1"
  printf '%s\n' "$2" >"$work/context/$1/migration.sql"
}
migration 29991231000000_second 'CREATE TABLE upgrade_test (note text NOT NULL); INSERT INTO upgrade_test VALUES ('"'made by 0.0.2'"');'
migration 29991231000001_third 'DROP TABLE upgrade_test; SELECT 1 / 0;'
second='COPY 29991231000000_second ./prisma/migrations/29991231000000_second'
release 0.0.1
release 0.0.2 "$second"
release 0.0.3 "$second
COPY 29991231000001_third ./prisma/migrations/29991231000001_third"
# Its process runs and never listens.
release 0.0.4 "$second"'
CMD ["node", "-e", "setInterval(() => undefined, 1000)"]'

# 0.0.1, as the installer leaves it, with an account and its audit events.
sudo install -d -m 0755 "$opt"
sudo install -m 0644 "$work/0.0.1/"{compose.yml,compose.single-machine.yml,Caddyfile,registry.yml} "$opt/"
sudo install -m 0755 "$work/0.0.1/"{backup.sh,registry-gc.sh,watch.sh,upgrade.sh} "$opt/"
printf 'SHIPKEEP_DOMAIN=shipkeep.test\nPOSTGRES_ADMIN_PASSWORD=%s\nPOSTGRES_APP_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" | sudo install -m 0600 /dev/stdin "$opt/.env"
compose up -d
openssl rand -base64 24 | compose exec -T control-plane node main.js account create --email owner@example.com >/dev/null || die 'the first account was not created'

running() { docker inspect --format '{{.Config.Image}}' "$(compose ps --all --quiet control-plane)"; }
# What runs, what the installation holds, and that people reach it.
runs() {
  local answer
  answer=$(compose exec -T control-plane node -e "fetch('http://127.0.0.1:3000/api/v1/auth/options').then(async (r) => console.log(process.env.SHIPKEEP_VERSION, r.status, process.env.SHIPKEEP_HOLD || 'open'))" </dev/null)
  [[ $answer == "$1 200 open" ]] || die "$2: $1 does not serve: $answer"
  [[ $(running) == "$(<"$work/$1.reference")" ]] || die "$2: another image runs"
}
holds() { psql --command="SELECT (SELECT count(*) FROM users) || ' ' || (SELECT md5(string_agg(id::text, ',' ORDER BY id)) FROM audit_events) || ' ' || (SELECT count(*) FROM _prisma_migrations)"; }
# shellcheck disable=SC2024 # the output belongs to the test
upgrade() { sudo env SHIPKEEP_UPGRADE_HEALTHY_SECONDS="${seconds:-300}" bash "$work/$1/upgrade.sh" --dir "$opt" >"$work/output" 2>&1; }
copies() { psql --command="SELECT count(*) FROM pg_database WHERE datname LIKE 'shipkeep_%'"; }
gateway() { openssl s_client -connect 127.0.0.1:7443 </dev/null 2>/dev/null | openssl x509 -noout -issuer; }
runs 0.0.1 'before'
before=$(holds) issuer=$(gateway)
[[ $before == 1\ * && -n $issuer ]] || die "unexpected installation: $before, $issuer"

upgrade 0.0.2 || die "the upgrade failed: $(<"$work/output")"
runs 0.0.2 'after the upgrade'
[[ $(psql --command='SELECT note FROM upgrade_test') == 'made by 0.0.2' ]] || die 'the migration did not run'
[[ $(copies) == 1 && $(gateway) == "$issuer" ]] || die 'the copy was not kept, or the certificate authority changed'
after=$(holds)
[[ ${after% *} == "${before% *}" ]] || die "the data changed: $before, then $after"
for unit in path timer; do systemctl is-active --quiet "shipkeep-upgrade.$unit" || die "shipkeep-upgrade.$unit does not run"; done

# Back exactly where it was: a migration that fails halfway, then a release that never answers.
for broken in 0.0.3 0.0.4; do
  if seconds=20 upgrade "$broken"; then die "$broken was installed"; fi
  grep -q "0.0.2 runs again" "$work/output" || die "$broken: going back was not said: $(<"$work/output")"
  runs 0.0.2 "after $broken"
  [[ $(holds) == "$after" && $(copies) == 1 ]] || die "$broken left something: $(holds), $(copies) copies"
  [[ $(psql --command='SELECT note FROM upgrade_test') == 'made by 0.0.2' ]] || die "$broken lost data"
done
if upgrade 0.0.1; then die 'an older release was installed'; fi
grep -q 'older than the release that runs' "$work/output" || die "an older release was refused otherwise: $(<"$work/output")"
runs 0.0.2 'after an older release'

# The script killed while the new release is on hold, as by a power cut: the timer's run ends it.
# shellcheck disable=SC2024 # the output belongs to the test
sudo env SHIPKEEP_UPGRADE_HEALTHY_SECONDS=600 bash "$work/0.0.4/upgrade.sh" --dir "$opt" >"$work/output" 2>&1 &
until [[ $(running 2>/dev/null) == "$(<"$work/0.0.4.reference")" ]]; do sleep 1; done
sudo pkill --signal KILL --full "^bash $work/0.0.4/upgrade.sh" || die 'the upgrade was not found'
wait || true
sudo systemctl start shipkeep-upgrade.service && die 'an interrupted upgrade was said to be a success'
runs 0.0.2 'after a power cut'
[[ $(holds) == "$after" && $(copies) == 1 ]] || die "the power cut left something: $(holds), $(copies) copies"
printf 'Real upgrade checks passed.\n'
