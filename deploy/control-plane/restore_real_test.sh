#!/usr/bin/env bash
# A control plane restored on a new machine takes its servers back (#848), as docs/INSTALL.md says to do
# it: three Ubuntu 24.04 machines with systemd, which are containers, and the real installers. The first
# has the control plane, the second runs an application, and its certificate is renewed after the backup.
# The first is destroyed. The third, installed anew under the same name, refuses the backup of another
# installation, then restores; the name then points to it, and the server is re-adopted. All along, the
# application is asked for its page every second. Needs Docker, jq and openssl, and changes nothing else
# on the machine.
#   restore_real_test.sh IMAGE
set -Eeuo pipefail
trap 'printf "Line %s failed: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR
cd "$(dirname "$0")/../.."
image=${1:?usage: restore_real_test.sh IMAGE}
# Caddy signs the certificates of the .internal names itself.
domain=shipkeep.internal app=shop.internal email=owner@example.com
work=$(mktemp -d) prefix=shipkeep-restore-test
touch "$work/output"
cleanup() {
  status=$?
  if ((status)); then
    for machine in before after; do compose "$machine" logs --no-color --tail 40 control-plane; done
    on server journalctl --unit shipkeep-agent --no-pager --lines 40
    tail -n 5 "$work/answers"
  fi 2>/dev/null || true
  [[ -z ${visitor:-} ]] || kill "$visitor" 2>/dev/null || true
  docker rm --force --volumes "$prefix"-{before,after,server,registry} >/dev/null 2>&1 || true
  docker network rm "$prefix" >/dev/null 2>&1 || true
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
die() {
  printf 'FAILED: %s\n' "$1" >&2
  sed 's/^/  | /' "$work/output" >&2
  exit 1
}
# eventually SECONDS WHAT COMMAND...: runs the command until it succeeds.
eventually() {
  local deadline=$((SECONDS + $1)) what=$2
  shift 2
  until "$@" >"$work/output" 2>&1; do
    ((SECONDS < deadline)) || die "$what"
    sleep 1
  done
}
on() { docker exec --interactive "$prefix-$1" "${@:2}"; }
compose() { on "$1" docker compose --project-directory /opt/shipkeep "${@:2}" </dev/null; }
psql() { compose "$1" exec -T postgres psql --username=shipkeep_admin --dbname=shipkeep --no-psqlrc --quiet --tuples-only --no-align --command="$2"; }
address() { docker inspect --format "{{(index .NetworkSettings.Networks \"$prefix\").IPAddress}}" "$prefix-$1"; }

docker network create "$prefix" >/dev/null
docker build --quiet --tag "$prefix" - >/dev/null <<'MACHINE'
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus iproute2 curl ca-certificates sudo
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
MACHINE
# machine NAME [OPTION]...
machine() {
  docker run --detach --name "$prefix-$1" --hostname "$1" --network "$prefix" --privileged --tmpfs /run --tmpfs /run/lock \
    --volume /var/lib/docker --volume /var/lib/containerd "${@:2}" "$prefix" >/dev/null
  eventually 60 "$1 did not start" on "$1" systemctl is-system-running --wait
}

# The image under test as a release, which its bundle names by digest, in a registry the machines reach.
docker run --quiet --detach --name "$prefix-registry" --network "$prefix" --network-alias registry.internal --env REGISTRY_HTTP_ADDR=:80 \
  --publish 127.0.0.1:5001:80 "$(sed -n 's/^    image: \(registry:.*\)$/\1/p' deploy/control-plane/compose.yml)" >/dev/null
eventually 60 'the registry did not start' curl -sf http://127.0.0.1:5001/v2/
docker tag "$image" localhost:5001/shipkeep:1.0.0
docker push localhost:5001/shipkeep:1.0.0 >"$work/output"
digest=$(sed -n 's/^1\.0\.0: digest: \(sha256:[0-9a-f]*\) .*/\1/p' "$work/output")
bash deploy/control-plane/build-bundle.sh 1.0.0 "registry.internal/shipkeep:1.0.0@$digest" "$work" >/dev/null

# control_plane NAME PASSWORD: a new machine with a control plane. Its installer finds the domain in
# its own hosts file; the server, once it is pointed to it.
control_plane() {
  local installer
  machine "$1" --add-host "$domain:127.0.0.1"
  # The registry of this test speaks plain HTTP.
  on "$1" install -D /dev/stdin /etc/docker/daemon.json <<<'{"insecure-registries": ["registry.internal"]}'
  on "$1" tar -xzf - -C /root <"$work/shipkeep-control-plane_1.0.0.tar.gz"
  # Everything is installed once it waits for a public certificate, which this domain never gets.
  # It is left to give up on its own, two minutes later.
  { on "$1" bash /root/shipkeep-control-plane/install.sh --single-machine no --domain "$domain" --email "$email" \
    --organization Example <<<"$2" || true; } >"$work/$1.log" 2>&1 &
  installer=$!
  until grep -q '^Waiting for the HTTPS certificate' "$work/$1.log"; do
    kill -0 "$installer" 2>/dev/null || { cp "$work/$1.log" "$work/output" && die "the control plane was not installed on $1"; }
    sleep 1
  done
  eventually 60 "Caddy does not run on $1" compose "$1" exec -T caddy test -s /data/caddy/pki/authorities/local/root.crt
  compose "$1" exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$work/authority"
}
# point NAME: the domain's record names this machine, for the server and for the test.
point() {
  resolve=$domain:443:$(address "$1")
  on server sh -c "grep -v ' $domain\$' /etc/hosts >/tmp/hosts; echo '$(address "$1") $domain' >>/tmp/hosts; cat /tmp/hosts >/etc/hosts"
}
# api METHOD PATH [JSON]: what the interface asks, in its session.
api() {
  local options=(--silent --show-error --fail-with-body --max-time 20 --cacert "$work/authority" --resolve "$resolve"
    --cookie "$work/cookies" --cookie-jar "$work/cookies" --request "$1")
  (($# < 3)) || options+=(--header "Origin: https://$domain" --header 'Content-Type: application/json' --data "$3"
    --header "X-Shipkeep-CSRF: $(awk '$6 == "__Host-shipkeep_csrf" { print $7 }' "$work/cookies")")
  curl "${options[@]}" "https://$domain/api/v1$2"
}
# created PATH JSON: the id of what it makes.
created() {
  api POST "$1" "$2" >"$work/output" || die "$1 was refused"
  jq -er '.deployment.id // .id' "$work/output"
}
sign_in() {
  : >"$work/cookies"
  api POST /auth/login "{\"email\": \"$email\", \"password\": \"$1\"}"
}

printf 'The installation, and a server...\n'
password='the first installation'
control_plane before "$password"
# A disk of its own for the builds, which the installer takes as it is (docs/INSTALL.md): no file of
# 10 GiB, and no loop device in a container.
machine server --volume /var/lib/shipkeep-build
point before
eventually 60 'the owner cannot sign in' sign_in "$password"
organization=/organizations/$(api GET /organizations | jq -er '.items[0].id')
on server sh -c 'cat >/usr/local/share/ca-certificates/test.crt && update-ca-certificates' <"$work/authority" >/dev/null 2>&1
api POST "$organization/join-tokens" "{\"password\": \"$password\"}" >"$work/join"
curl -s --cacert "$work/authority" --resolve "$resolve" "https://$domain/install/manifest.json" >"$work/pins"
# The command the Servers page gives.
on server curl -sSf -o /root/install.sh "https://$domain/install/install-$(jq -r .installer "$work/pins").sh"
on server sha256sum --check --status <<<"$(jq -r .installer "$work/pins")  /root/install.sh" || die 'the installer is not the one of the manifest'
jq -r .token "$work/join" | on server bash /root/install.sh --control-plane "$(jq -r .gatewayAddress "$work/join")" \
  --ca-fingerprint "$(jq -r .caFingerprint "$work/join")" --origin "https://$domain" --amd64-sha256 "$(jq -r .amd64 "$work/pins")" \
  --arm64-sha256 "$(jq -r .arm64 "$work/pins")" >"$work/output" 2>&1 || die 'the server was not installed'

# The server as the control plane sees it once its agent has just spoken: $1, a time, or later.
ready() { api GET "$organization/nodes/$server" | jq -e --arg since "$1" '.status == "ready" and .lastHeartbeatAt > $since'; }
now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
# The only server that can run applications: the control plane's own machine runs none.
server=$(api GET "$organization/nodes" | jq -er '.items[] | select(.name == "server") | .id')
eventually 120 'the server is not ready' ready "$(now)"
project=$organization/projects/$(created "$organization/projects" '{"name": "Shop", "slug": "shop"}')
environment=$project/environments/$(created "$project/environments" '{"name": "production"}')
# config PAGE: the application, which serves this page.
config() {
  jq --null-input --arg page "$1" --arg host "$app" '{version: 1, name: "shop", domains: [$host],
    build: {type: "image", image: "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"},
    run: {port: 3000, command: ["sh", "-c", "mkdir /tmp/www && echo \($page) >/tmp/www/index.html && exec httpd -f -p 3000 -h /tmp/www"],
      healthcheck: {path: "/", interval: "1s", timeout: "500ms"}},
    resources: {cpu: "100m", memory: "32Mi", disk: "64Mi"}}'
}
application=$environment/applications/$(created "$environment/applications" "{\"config\": $(config one)}")
# deploy: a new deployment, to its end.
deployed() { api GET "$deployment" | jq -e '.state == "succeeded" and .finishedAt != null'; }
deploy() {
  deployment=$application/deployments/$(created "$application/deployments" '{}')
  eventually 180 'the deployment did not succeed' deployed
}
visit() { curl --silent --show-error --fail --max-time 5 --cacert "$work/edge" --resolve "$app:443:$edge" "https://$app/"; }
says() { [[ $(visit) == "$1" ]]; }
deploy
edge=$(address server)
on server cat /var/lib/shipkeep-caddy/data/caddy/pki/authorities/local/root.crt >"$work/edge"
eventually 60 'the application does not answer' says one
while sleep 1; do printf '%(%T)T %s\n' -1 "$(visit 2>&1)"; done >"$work/answers" &
visitor=$!
# Where the server's replicas are, as the control plane placed them, and the container that runs.
replicas() { api GET "$organization/nodes/$server/replicas" | jq -ec '[.items[] | select(.state == "running") | {id, releaseId, container, placedAt}] | select(length == 1)'; }
containers() { on server docker ps --no-trunc --quiet --filter label=shipkeep.application; }
eventually 60 'the replica is not seen running' replicas
placed=$(<"$work/output") container=$(containers)

printf 'A backup, then a renewed certificate...\n'
# backup MACHINE: keeps its archive and its identity, $work/MACHINE/*.age and $work/MACHINE/identity.txt.
backup() {
  on "$1" /opt/shipkeep/backup.sh keygen /root/identity.txt 2>"$work/output" || die "no key pair on $1"
  local archive
  archive=$(on "$1" /opt/shipkeep/backup.sh create /root/shipkeep.age 2>"$work/output") || die "no backup on $1"
  mkdir "$work/$1"
  docker cp --quiet "$prefix-$1:$archive" "$work/$1/"
  docker cp --quiet "$prefix-$1:/root/identity.txt" "$work/$1/"
}
backup before
# The agent renews its certificate by itself after 20 days. The same request, with its key and its
# certificate while it is stopped, and the answer in its file as it writes it itself.
# The serial of its certificate, on 32 digits as the Servers page prints it: OpenSSL leaves out zeros.
serial() { on server cat /var/lib/shipkeep/credentials.json | jq -r .certificate | openssl x509 -noout -serial | cut -d= -f2 | tr 'A-F' 'a-f' | xargs printf '%32s' | tr ' ' 0; }
registered() { psql "$1" "SELECT string_agg(serial, ' ') FROM node_certificates WHERE node_id = '$server' AND revoked_at IS NULL"; }
renew() {
  local field csr length
  on server systemctl stop shipkeep-agent
  on server cat /var/lib/shipkeep/credentials.json >"$work/credentials"
  for field in key certificate ca; do jq -r ".$field" "$work/credentials" >"$work/node-$field"; done
  openssl genpkey -algorithm ed25519 -out "$work/new-key"
  csr=$(openssl req -new -key "$work/new-key" -subj /) length=${#csr}
  # gRPC: a zero, the message's length on four bytes, then the message: its field 1, the request.
  {
    printf '%b' "$(printf '\\x%02x' 0 0 0 $(((length + 3) / 256)) $(((length + 3) % 256)) 10 $((length % 128 + 128)) $((length / 128)))"
    printf '%s' "$csr"
  } >"$work/request"
  curl --silent --show-error --fail --http2 --cacert "$work/node-ca" --cert "$work/node-certificate" --key "$work/node-key" \
    --resolve "$domain:7443:$(address before)" --header 'Content-Type: application/grpc' --header 'TE: trailers' --data-binary "@$work/request" \
    "https://$domain:7443/shipkeep.agent.v1.AgentGatewayService/RenewCertificate" >"$work/response"
  # The answer's field 1, the certificate, from its first line to its last, which field 2 follows.
  LC_ALL=C sed -n '/-----BEGIN/,/-----END/{s/^.*\(-----BEGIN\)/\1/; s/\(-----END CERTIFICATE-----\).*/\1/; p}' "$work/response" >"$work/new-certificate"
  openssl x509 -in "$work/new-certificate" -noout 2>"$work/output" || die 'the gateway did not answer with a certificate'
  jq --rawfile key "$work/new-key" --rawfile certificate "$work/new-certificate" '.key = $key | .certificate = $certificate' "$work/credentials" |
    on server tee /var/lib/shipkeep/credentials.json >/dev/null
  on server systemctl start shipkeep-agent
}
old=$(serial)
[[ $(registered before) == "$old" ]] || die "the server's certificate is not the one registered"
renew
new=$(serial)
[[ $new != "$old" && $(registered before) == "$new" ]] || die "the certificate was not renewed: $old, then $new, registered $(registered before)"
eventually 60 'the server is not back with its new certificate' ready "$(now)"

printf 'The machine is lost, and another takes its name...\n'
docker rm --force --volumes "$prefix-before" >/dev/null
password='the second installation'
control_plane after "$password"
backup after
other=$(basename "$work"/after/*.age) ours=$(basename "$work"/before/*.age)
for file in "$work/after/$other" "$work/before/$ours"; do docker cp --quiet "$file" "$prefix-after:/root/"; done
docker cp --quiet "$work/before/identity.txt" "$prefix-after:/root/identity.txt"
restore() { on after /opt/shipkeep/backup.sh restore "/root/$1" /root/identity.txt <<<replace >"$work/output" 2>&1; }
# What a refusal leaves as it was: the databases, the accounts, the audit log, the keys, and what runs.
# The machine's own agent has just enrolled, and goes on telling the control plane of its network: what
# it brings to the audit log meanwhile is not the refusal's.
everything() {
  psql after "SELECT (SELECT string_agg(datname, ' ' ORDER BY datname) FROM pg_database), (SELECT string_agg(id::text, ' ') FROM users), (SELECT string_agg(id::text || ' ' || action, ', ' ORDER BY id) FROM audit_events WHERE action NOT LIKE 'fleet.%' AND action NOT LIKE 'private_network.%')"
  on after sh -c 'sha256sum /var/lib/docker/volumes/shipkeep_keys/_data/*; docker ps --quiet --no-trunc | sort | xargs docker inspect --format "{{.Name}} {{.Id}} {{.State.StartedAt}}"'
}
everything >"$work/state"
if restore "$other"; then die 'the backup of another installation was restored'; fi
grep -q 'nothing was changed' "$work/output" || die 'the refusal does not say that nothing was changed'
everything >"$work/state-after-refusal"
diff "$work/state" "$work/state-after-refusal" >"$work/output" || die 'the refusal changed something'

printf 'The restore, then the server...\n'
restore "$ours" || die 'the restore failed'
point after
password='the first installation'
eventually 60 'the owner of the first installation cannot sign in' sign_in "$password"
[[ $(registered after) == "$old" ]] || die "the restored installation does not expect the certificate of the backup: $(registered after)"
waiting() { api GET "$organization/node-readoptions" | jq -er '.items[0].certificateSerial'; }
eventually 120 'the server is not listed for re-adoption' waiting
[[ $(<"$work/output") == "$new" ]] || die "another certificate waits than the server's, $new"
since=$(now)
api POST "$organization/nodes/$server/readopt" "{\"password\": \"$password\", \"certificateSerial\": \"$new\"}" >"$work/output" || die 'the server was not re-adopted'
# The agent presents its certificate again 5 minutes after a refusal.
eventually 360 'the server did not come back' ready "$since"
eventually 60 'the replica is not seen running after the restore' replicas
[[ $(<"$work/output") == "$placed" && $(containers) == "$container" ]] || die "not the same replica, $placed, or not the same container, $container: $(containers)"
[[ $(api GET "$organization/nodes/$server/untracked-containers" | jq '.items | length') == 0 ]] || die 'the server runs a container that the control plane does not know'

printf 'A new deployment...\n'
api GET "$application" >"$work/application"
api POST "$application/config" "{\"expectedConfigSha\": $(jq .configSha "$work/application"), \"config\": $(config two)}" >"$work/output" || die 'the change was refused'
deploy
eventually 30 'the new release does not answer' says two
replaced() { [[ $(containers) != "$container" && $(containers | wc -l) == 1 ]]; }
eventually 60 "the new release did not replace the former one, $container" replaced
printf "The new machine's agent, in the restored installation...\n"
# The restored installation still names the lost machine as its own (#892).
lost=$(api GET "$organization/control-plane" | jq -er '.machine.nodeId')
on after bash /root/shipkeep-control-plane/install.sh --rejoin "${organization#/organizations/}" >"$work/output" 2>&1 ||
  die "the agent of the new machine did not join: $(<"$work/output")"
rejoined() { api GET "$organization/control-plane" | jq -e --arg lost "$lost" '.machine.nodeId != $lost and .machine.obstacle == null'; }
eventually 120 'the restored installation does not take the new machine as its own' rejoined
on after bash /root/shipkeep-control-plane/install.sh --rejoin "${organization#/organizations/}" >"$work/output" 2>&1 ||
  die 'a second --rejoin failed'
grep -q 'enrolled in this installation already' "$work/output" || die "a second --rejoin did something: $(<"$work/output")"
# The lost machine goes once its agent has been silent past its lease, on its name typed.
silent() { api GET "$organization/nodes/$lost" | jq -e '.status == "down"'; }
eventually 120 'the lost machine is not seen down' silent
api POST "$organization/confirmations" "{\"action\": \"node.remove\", \"target\": \"$lost\", \"name\": \"before\"}" >"$work/output" ||
  die 'no confirmation for the removal of the lost machine'
api POST "$organization/nodes/$lost/remove" "{\"confirmation\": \"$(jq -er .token "$work/output")\"}" >/dev/null || die 'the lost machine could not be removed'

kill "$visitor"
if grep -vE '^[0-9:]+ (one|two)$' "$work/answers" >"$work/output"; then die 'the application stopped answering'; fi
printf 'Real restore checks passed: the application answered %s times, and never failed to.\n' "$(wc -l <"$work/answers")"
