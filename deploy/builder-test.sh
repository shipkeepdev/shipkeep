#!/usr/bin/env bash
# The builder as deploy/install.sh sets it up (ADR 0030, #849): the installer's own functions install
# it here, then the agent's real build tests (agent/internal/buildkit) go through its socket, as the
# agent's account does. Only for an Ubuntu 24.04 machine with systemd and Docker 29 that is thrown away
# afterwards: it makes accounts, restarts Docker behind the egress proxy, changes the firewall and fills
# the disk.
#
# Usage, as root: SHIPKEEP_IT_THROWAWAY=yes SHIPKEEP_IT_BUILD_REPOSITORY=<HTTPS Git URL>
#   SHIPKEEP_IT_BUILD_COMMIT=<commit> bash deploy/builder-test.sh <agent binary> <buildkit test binary>
#   <builddisk test binary>
# SHIPKEEP_IT_BUILD_DISK is the builds' filesystem in GiB, as --build-disk gives it (the installer's
# default without it). The tests' builds, all of them, fill about 8 GiB of it.
set -euo pipefail
die() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
[[ ${SHIPKEEP_IT_THROWAWAY:-} == yes ]] || die 'this changes the whole machine: set SHIPKEEP_IT_THROWAWAY=yes on one to throw away'
((EUID == 0)) || die 'run as root'
[[ -f ${1:-} && -f ${2:-} && -f ${3:-} && -n ${SHIPKEEP_IT_BUILD_REPOSITORY:-} && -n ${SHIPKEEP_IT_BUILD_COMMIT:-} ]] || die 'see the usage above'
agent=$(realpath -- "$1") tests=$(realpath -- "$2") disk_tests=$(realpath -- "$3")
cd "$(dirname "$0")/.."
# shellcheck source=/dev/null
. deploy/install.sh
# What the installer sets once its checks have passed.
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive
# shellcheck disable=SC2034 # read by install_egress, sourced above
local_control_plane=''
work=$(mktemp -d /var/lib/shipkeep-install.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
install -m 0700 -- "$agent" "$work/agent"

# Ubuntu 24.04 keeps an unprivileged account from using a user namespace, but for the programs AppArmor
# names. The builder is one of them, through rootlesskit: it must start with the restriction on.
restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [[ -e $restriction ]]; then
  echo 1 >"$restriction"
  ! setpriv --reuid=nobody --regid=nogroup --clear-groups -- unshare --user --map-root-user true 2>/dev/null ||
    die 'an unprivileged account uses a user namespace: the restriction the builder must start under is not on'
  echo 'User namespaces are restricted, as on an Ubuntu 24.04 server.'
elif [[ ${GITHUB_ACTIONS:-} == true ]]; then
  die "this kernel has no $restriction: the job no longer tests what servers run"
else
  echo 'This kernel does not restrict user namespaces: that the builder starts under the restriction is not tested here.'
fi

# The registry the builds push to, at the server's own address on port 443, where the edge of a single
# machine serves the installation's registry: the only port of its own address a build may reach. The
# server trusts its certificate before the builder starts, which reads the authorities once.
registry=registry.sk-it.test
address=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
[[ -n $address ]] || die 'this machine has no IPv4 address'
printf '%s %s\n' "$address" "$registry" >>/etc/hosts
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=$registry" \
  -addext "subjectAltName=DNS:$registry" -keyout "$work/registry.key" -out "$work/registry.crt" 2>/dev/null
install -m 0644 "$work/registry.crt" /usr/local/share/ca-certificates/sk-it-registry.crt
update-ca-certificates >/dev/null

# The installer's steps for the builder, in its order.
apt-get update -qq </dev/null
prepare_egress "$work"
create_accounts ''
prepare_builder "$work"
prepare_build_disk "${SHIPKEEP_IT_BUILD_DISK:-}"
install_docker_config "$work"
install_egress "$work"
start_builder
# The builds' filesystem takes the disk as builds write, never its size at once.
# shellcheck disable=SC2154 # set by deploy/install.sh, sourced above
image_mib() { printf '%s\n' $(($(stat -c '%b * %B' "$build_disk_image") / 1048576)); }
takes_less_than() {
  local attempt
  for attempt in {1..60}; do
    (($(image_mib) < $1)) && return 0
    ((attempt < 60)) || return 1
    sleep 1
  done
}
# New, it holds its journal and little else: 64 MiB for 10 GiB, 512 for 100 GiB.
size_mib=$(($(stat -c %s "$build_disk_image") / 1048576))
takes_less_than $((size_mib / 16)) || die "the new builds filesystem takes $(image_mib) MiB of the disk, of $size_mib"
echo "The new builds filesystem takes $(image_mib) MiB of the disk, of $size_mib."

image=$(sed -n 's/^ *image: \(registry:[^ ]*\)$/\1/p' deploy/control-plane/compose.yml)
[[ -n $image ]] || die 'compose.yml names no registry'
docker run -d --name sk-it-registry --network host -v "$work:/tls:ro" -e "REGISTRY_HTTP_ADDR=$address:443" \
  -e REGISTRY_HTTP_TLS_CERTIFICATE=/tls/registry.crt -e REGISTRY_HTTP_TLS_KEY=/tls/registry.key "$image" >/dev/null
for attempt in {1..60}; do
  curl --fail --silent --output /dev/null "https://$registry/v2/" && break
  ((attempt < 60)) || die 'the registry does not answer'
  sleep 0.5
done

# Another machine on the server's private networks, with an address in each kind of range a build must
# not reach, and a web server that says so when something reaches it. The server gets a public address
# of its own beside those: no range covers that one, only the rule on the server's own addresses.
neighbours=()
ip netns add sk-it-neighbour
ip link add sk-it0 type veth peer name eth0 netns sk-it-neighbour
sysctl -q -w net.ipv6.conf.sk-it0.disable_ipv6=0
ip netns exec sk-it-neighbour sysctl -q -w net.ipv6.conf.eth0.disable_ipv6=0
for network in 10.77.0 100.64.77 169.254.77 172.29.77 192.168.77; do
  ip address add "$network.1/24" dev sk-it0
  ip -n sk-it-neighbour address add "$network.2/24" dev eth0
  neighbours+=("http://$network.2:8080/")
done
ip address add 192.175.48.77/32 dev sk-it0
ip address add fd77::1/64 dev sk-it0 nodad
ip -n sk-it-neighbour address add fd77::2/64 dev eth0 nodad
neighbours+=('http://[fd77::2]:8080/')
ip link set sk-it0 up
ip -n sk-it-neighbour link set eth0 up
install -d -m 0755 /srv/sk-it-neighbour
echo 'reached the private network' >/srv/sk-it-neighbour/index.html
chmod 0644 /srv/sk-it-neighbour/index.html
systemd-run --quiet --unit=sk-it-neighbour ip netns exec sk-it-neighbour python3 -m http.server --bind :: --directory /srv/sk-it-neighbour 8080

as_agent() { setpriv --reuid=shipkeep --regid=shipkeep --init-groups -- "$@"; }
as_builder() { setpriv --reuid=shipkeep-build --regid=shipkeep-build --init-groups -- "$@"; }
# True when the connection curl would make with these arguments is refused to the builder's account,
# which is curl's 7: any other failure, a timeout included, is not a refusal.
refused_to_builder() {
  local status=0
  as_builder curl --silent --output /dev/null --max-time 10 "$@" || status=$?
  ((status == 7))
}

# A step that left its container would be the builder's account and no more. What that account is
# refused is what the agent's is given, so that each refusal is the account's and not a thing missing.
[[ $(ps -C buildkitd -o uid= | tr -d ' ' | sort -u) == "$(id -u shipkeep-build)" ]] || die 'BuildKit does not run as shipkeep-build'
[[ $(stat -c %m /var/lib/shipkeep-build/buildkit) == /var/lib/shipkeep-build ]] || die 'BuildKit keeps its state outside the builds filesystem'
as_agent curl --fail --silent --output /dev/null --unix-socket /var/run/docker.sock http://localhost/version || die "the agent does not reach Docker's socket"
refused_to_builder --unix-socket /var/run/docker.sock http://localhost/version || die "the builder's account is not refused Docker's socket"
as_agent test -w /run/shipkeep-build/buildkitd.sock || die "the agent does not reach the builder's socket"
! setpriv --reuid=nobody --regid=nogroup --clear-groups -- test -w /run/shipkeep-build/buildkitd.sock || die "any account reaches the builder's socket"
for path in /etc/shipkeep /var/lib/shipkeep /var/lib/shipkeep-build/exports; do
  as_agent ls "$path" >/dev/null || die "the agent does not read $path"
  ! as_builder ls "$path" >/dev/null 2>&1 || die "the builder's account reads $path"
done
for url in "${neighbours[@]}"; do
  as_agent curl --fail --silent --output /dev/null --max-time 10 --retry 10 --retry-connrefused --retry-delay 1 "$url" || die "the server does not reach $url"
  refused_to_builder "$url" || die "the builder's account is not refused $url"
done
as_builder curl --fail --silent --output /dev/null --max-time 10 "https://$registry/v2/" || die "the builder's account does not reach the registry"

# The agent's build tests, as the agent's account, with its work directory on the builds' filesystem.
install -m 0755 -- "$tests" /usr/local/libexec/sk-it-buildkit.test
cd /
run_tests() {
  as_agent env TMPDIR=/var/lib/shipkeep-build/exports SHIPKEEP_IT_BUILDKIT=unix:///run/shipkeep-build/buildkitd.sock \
    SHIPKEEP_IT_BUILD_REGISTRY="$registry" SHIPKEEP_IT_BUILD_REGISTRY_URL="https://$registry" \
    SHIPKEEP_IT_BUILD_REPOSITORY="$SHIPKEEP_IT_BUILD_REPOSITORY" SHIPKEEP_IT_BUILD_COMMIT="$SHIPKEEP_IT_BUILD_COMMIT" \
    SHIPKEEP_IT_BUILD_NEIGHBOURS="${neighbours[*]}" SHIPKEEP_IT_FILLED="${filled:-}" \
    "$1" -test.run "$2" -test.v -test.timeout 35m | tee "$work/tests.log"
  ! grep -q -- '--- SKIP' "$work/tests.log" || die 'a test was skipped'
  grep -q -- '--- PASS: TestReal' "$work/tests.log" || die 'no test ran'
}
run_tests /usr/local/libexec/sk-it-buildkit.test "${SHIPKEEP_IT_RUN:-^TestReal}"
if [[ -n ${SHIPKEEP_IT_RUN:-} ]]; then exit 0; fi

# The last of those tests removed the builder's cache: the server's disk has the space back.
takes_less_than 1024 || die "the builds filesystem keeps $(image_mib) MiB once the cache is gone"
echo "The builds filesystem takes $(image_mib) MiB of the disk once the cache is gone."

# One made before v0.1.0-beta.15 took all of its size, and was mounted without discard: the installer,
# run again as --migrate yes does, gives back what it holds free, and its builder starts.
systemctl stop shipkeep-build
# shellcheck disable=SC2154 # set by deploy/install.sh, sourced above
umount "$build_disk_mount"
fallocate -l "$(stat -c %s "$build_disk_image")" "$build_disk_image"
mount -o loop,nodev,noatime,nodiscard "$build_disk_image" "$build_disk_mount"
(($(image_mib) * 1048576 >= $(stat -c %s "$build_disk_image"))) || die 'the older image was not made as it was'
prepare_build_disk ''
start_builder
takes_less_than 1024 || die "an older builds filesystem keeps $(image_mib) MiB"
echo "An older builds filesystem takes $(image_mib) MiB of the disk once migrated."

# The disk of the applications, nearly full: a build is refused before it starts, then one that writes
# without end is stopped, and gives back what it took. The floor is the agent's (builddisk.Floor).
install -m 0755 -- "$disk_tests" /usr/local/libexec/sk-it-builddisk.test
disk_bytes() { df --output="$1" -B1 /var/lib | tail -n 1; }
floor=$(($(disk_bytes size) / 20))
((floor >= 2147483648)) || floor=2147483648
((floor <= 10737418240)) || floor=10737418240
# Leaves $1 MiB above the floor.
fill_disk() {
  rm -f /var/lib/sk-it-filler
  fallocate -l $(($(disk_bytes avail) - floor - $1 * 1048576)) /var/lib/sk-it-filler
}
filled=yes
fill_disk 512
run_tests /usr/local/libexec/sk-it-builddisk.test '^TestRealGuardRefusesABuildWithoutRoom$'
fill_disk 3072
run_tests /usr/local/libexec/sk-it-builddisk.test '^TestRealGuardStopsABuildThatFillsTheDisk$'
takes_less_than 1024 || die "a build that was stopped keeps $(image_mib) MiB of the disk"
rm -f /var/lib/sk-it-filler
systemctl is-active --quiet shipkeep-build || die 'the builder did not outlive a full disk'
echo 'The installed builder passed.'
