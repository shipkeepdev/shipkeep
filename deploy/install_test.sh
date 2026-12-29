#!/usr/bin/env bash
# Input boundary checks stop before any privileged effects, including under bash -x.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
pin=$(printf 'a%.0s' {1..64})
token=$(printf 'J%.0s' {1..43})
# shellcheck disable=SC2016
for address in 'example.com:0' 'example.com:65536' '$(id):7443' "example.com:7443'" $'example.com:7443\n'; do
  if printf '%s\n' "$token" | bash -x deploy/install.sh --control-plane "$address" --ca-fingerprint "sha256:$pin" --origin https://example.com --amd64-sha256 "$pin" --arm64-sha256 "$pin" >"$work/output" 2>&1; then
    exit 1
  fi
  if grep -q "$token" "$work/output"; then exit 1; fi
  grep -q 'Invalid gateway' "$work/output"
done
# Only the pinned signing key reaches apt, whatever else a downloaded key file holds.
# shellcheck source=/dev/null
. deploy/install.sh
refused() { ! ("$@") 2>/dev/null; }
die() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
keys=$work/keys
mkdir -m 0700 "$keys"
for name in first second; do
  gpg --homedir "$keys" --batch --quiet --passphrase '' --quick-generate-key "$name@example.com" ed25519 sign never 2>/dev/null
  gpg --homedir "$keys" --batch --quiet --armor --export "$name@example.com" >"$work/$name.asc"
done
first=$(gpg --homedir "$keys" --batch --with-colons --list-keys first@example.com 2>/dev/null | awk -F: '$1=="fpr" {print $10; exit}')
[[ ${#first} == 40 ]] || die 'no test key'
cat "$work/first.asc" "$work/second.asc" >"$work/first-then-second.asc"
cat "$work/second.asc" "$work/first.asc" >"$work/second-then-first.asc"
gpg --homedir "$keys" --batch --quiet --armor --export first@example.com second@example.com >"$work/one-block.asc"
printf 'not a key\n' >"$work/garbage.asc"
single_signing_key "$work/first.asc" "$work/first.gpg" "$first" || die 'the expected key alone was refused'
# apt is given gpg's own export of that key, never the downloaded bytes.
! grep -q 'BEGIN PGP' "$work/first.gpg" || die 'the downloaded file was installed as it came'
[[ $(gpg --homedir "$keys" --batch --show-keys --with-colons "$work/first.gpg" | grep -c '^pub:') == 1 ]] || die 'the installed keyring does not hold one key'
gpg --homedir "$keys" --batch --show-keys --with-colons "$work/first.gpg" | grep -q "^fpr:.*:$first:" || die 'the installed keyring holds another key'
gpgconf --homedir "$keys" --kill all
for file in second.asc first-then-second.asc second-then-first.asc one-block.asc garbage.asc missing.asc; do
  refused single_signing_key "$work/$file" "$work/refused.gpg" "$first" || die "accepted the key file $file"
  [[ ! -s $work/refused.gpg ]] || die "a keyring was written from $file"
done
# The egress guard of the Docker daemon (ADR 0023): only loopback name servers, normalized, become
# exceptions, and only docker.service's cgroup is matched.
cat >"$work/resolv.conf" <<'RESOLV'
# nameserver 127.0.0.9
nameserver 127.0.0.53
nameserver 127.000.0.1
nameserver 8.8.8.8
nameserver 127.0.0.256
nameserver 127.0.0.2 # local resolver
nameserver 127.0.0.3; another comment
nameserver 127.0.0.1 extra
nameserver ::1
nameserver 0:0:0:0:0:0:0:1
nameserver 0000::0001
nameserver ::2
nameserver ::1:1
nameserver :::1
nameserver 0:0:0:0:0:0:0:0:1
nameserver ::ffff:127.0.0.1
nameserver $(id)
options edns0 trust-ad
search example.com
RESOLV
[[ $(loopback_nameservers "$work/resolv.conf" | tr '\n' ' ') == '127.0.0.53 127.0.0.1 127.0.0.2 127.0.0.3 ::1 ::1 ::1 ' ]] || die "loopback name servers: $(loopback_nameservers "$work/resolv.conf" | tr '\n' ' ')"
guard=$(printf '127.0.0.53\n::1\n' | egress_guard /shipkeep.slice) || die 'the guard was refused'
grep -qxF '    socket cgroupv2 level 1 "shipkeep.slice" ct state new jump docker' <<<"$guard" || die 'the guard does not match the slice'
grep -qxF '    ip daddr 127.0.0.1 tcp dport 7480 return' <<<"$guard" || die 'the proxy is not allowed'
grep -qxF '    meta l4proto { tcp, udp } ct original ip daddr 127.0.0.53 ct original proto-dst 53 return' <<<"$guard" || die 'the name server is not allowed'
grep -qxF '    meta l4proto { tcp, udp } ct original ip6 daddr ::1 ct original proto-dst 53 return' <<<"$guard" || die 'the IPv6 name server is not allowed'
grep -qxF '    ip daddr 127.0.0.0/8 reject' <<<"$guard" || die 'loopback is not refused'
grep -qxF '    ip6 daddr ::1 reject' <<<"$guard" || die 'IPv6 loopback is not refused'
[[ $(grep -c ' return$' <<<"$guard") == 3 ]] || die 'unexpected exceptions'
printf '' | egress_guard /system.slice/docker-0123.scope/shipkeep.slice | grep -qF 'level 3 "system.slice/docker-0123.scope/shipkeep.slice"' || die 'a nested cgroup'
# The builder's rule (ADR 0030): public addresses only, the name servers on port 53, and the
# server's own addresses on 443 alone, where its Caddy serves what the internet sees.
guard=$(printf '127.0.0.53\n' | egress_guard /shipkeep.slice 997 127.0.0.53 10.0.0.2 2001:db8::53) || die 'the guard with a builder was refused'
grep -qxF '    meta skuid 997 ct state new jump build' <<<"$guard" || die 'the builder is not matched'
build_chain=$(sed -n '/chain build {/,/^  }/p' <<<"$guard")
# shellcheck disable=SC2154 # build_blocked_ipv4 and build_blocked_ipv6 are set by deploy/install.sh, sourced above.
for rule in \
  '    meta l4proto { tcp, udp } ct original ip daddr 127.0.0.53 ct original proto-dst 53 return' \
  '    meta l4proto { tcp, udp } ct original ip daddr 10.0.0.2 ct original proto-dst 53 return' \
  '    meta l4proto { tcp, udp } ct original ip6 daddr 2001:db8::53 ct original proto-dst 53 return' \
  '    fib daddr type local tcp dport 443 return' \
  '    fib daddr type local reject' \
  "    ip daddr { $build_blocked_ipv4 } reject" \
  "    ip6 daddr { $build_blocked_ipv6 } reject"; do
  grep -qxF -- "$rule" <<<"$build_chain" || die "the build rule misses: $rule"
done
[[ $(grep -c ' return$' <<<"$build_chain") == 4 ]] || die 'unexpected exceptions for builds'
# Its exceptions come first, then the refusals.
[[ $(grep -n 'fib daddr type local reject' <<<"$build_chain" | cut -d: -f1) -gt $(grep -n 'dport 443 return' <<<"$build_chain" | cut -d: -f1) ]] || die 'the own-address refusal comes before its exception'
! grep -q 'chain build' <<<"$(printf '' | egress_guard /shipkeep.slice)" || die 'a build chain without a builder'
# shellcheck disable=SC2016
for uid in 0 -1 abc '997; drop' 12345678901 ' 997'; do
  refused egress_guard /shipkeep.slice "$uid" </dev/null || die "accepted the builder id $uid"
done
# shellcheck disable=SC2016
for server in '1.2.3.4; drop' '$(id)' 'example.com' '1.2.3.4 }' ''; do
  refused egress_guard /shipkeep.slice 997 "$server" </dev/null || die "accepted the name server $server"
done
cat >"$work/resolv-all.conf" <<'RESOLV'
nameserver 10.0.0.2
nameserver 127.0.0.53 # the stub
nameserver 2001:4860:4860::8888
nameserver 999.1.1.1
nameserver 010.000.000.002
nameserver 1.1.1.1 extra
# nameserver 9.9.9.9
nameserver $(id)
search example.com
RESOLV
[[ $(resolv_nameservers "$work/resolv-all.conf" | tr '\n' ' ') == '10.0.0.2 127.0.0.53 2001:4860:4860::8888 10.0.0.2 ' ]] || die "name servers: $(resolv_nameservers "$work/resolv-all.conf" | tr '\n' ' ')"
# The builder's 65536 subordinate ids start after every range already given, at 100000 at least.
printf 'ubuntu:100000:65536\nother:300000:10\nbroken:x:1\n' >"$work/subuid"
printf 'group:200000:65536\n' >"$work/subgid"
[[ $(subordinate_start "$work/subuid" "$work/subgid") == 300010 ]] || die 'a subordinate range overlaps'
[[ $(subordinate_start "$work/none" "$work/none") == 100000 ]] || die 'no subordinate range to start from'
# The builder runs as shipkeep-build, loads the guard first, and never touches Docker.
# Builds run only the frontends the installer allows (#544).
grep -qxF '  allowedRepositories = ["docker.io/docker/dockerfile", "ghcr.io/railwayapp/railpack-frontend"]' <<<"$(buildkitd_config)" || die 'the builder allows any frontend'
unit=$(builder_unit)
for line in 'User=shipkeep-build' 'Group=shipkeep-build' 'Delegate=yes' 'Requires=shipkeep.slice' 'ExecStartPre=+/usr/sbin/nft --file /etc/shipkeep-egress.nft' 'OOMScoreAdjust=1000'; do
  grep -qxF "$line" <<<"$unit" || die "the builder unit misses $line"
done
! grep -qi docker <<<"$unit" || die 'the builder unit names Docker'
# The builder starts only on its own filesystem (#548), which the installer owns: systemd neither
# makes its state directory nor changes its owner.
grep -qxF 'RequiresMountsFor=/var/lib/shipkeep-build' <<<"$unit" || die 'the builder starts without its filesystem'
# Ordering is not enough: BuildKit starts only when the directory is a mount point, after the guard.
grep -qxF 'ExecStartPre=/usr/bin/mountpoint -q /var/lib/shipkeep-build' <<<"$unit" || die 'the builder starts on the bare directory'
[[ ${unit%%ExecStart=*} == *'mountpoint -q /var/lib/shipkeep-build'* ]] || die 'BuildKit starts before the mount is checked'
! grep -q '^StateDirectory' <<<"$unit" || die 'systemd manages the builder state directory'
# shellcheck disable=SC2154 # build_disk_image and build_disk_mount are set by deploy/install.sh, sourced above.
[[ $build_disk_image == /var/lib/shipkeep-build.img && $build_disk_mount == /var/lib/shipkeep-build ]] || die 'the builds filesystem moved'
mount=$(build_disk_unit)
for line in '[Mount]' 'What=/var/lib/shipkeep-build.img' 'Where=/var/lib/shipkeep-build' 'Type=ext4' 'Options=loop,nodev,noatime,discard' 'WantedBy=local-fs.target'; do
  grep -qxF -- "$line" <<<"$mount" || die "the builds filesystem unit misses $line"
done
# The image takes the server's disk as builds write, and an older one gives back what it holds free:
# deploy/builder-test.sh sees both happen.
! grep -qE '^[^#]*(fallocate|nodiscard)' deploy/install.sh || die 'the builds filesystem takes all of its size at once'
# shellcheck disable=SC2016 # the installer's line, as written
grep -qF 'mount -o remount,discard "$build_disk_mount" && fstrim "$build_disk_mount"' deploy/install.sh || die 'an older builds filesystem keeps the space it does not use'
if command -v systemd-escape >/dev/null; then
  [[ $(systemd-escape --path --suffix=mount "$build_disk_mount") == 'var-lib-shipkeep\x2dbuild.mount' ]] || die 'the mount unit is misnamed'
fi
# BuildKit's root is on that filesystem, and its collection thresholds are relative to it.
config=$(buildkitd_config)
grep -qxF "root = \"$build_disk_mount/buildkit\"" <<<"$config" || die "BuildKit keeps its state outside the builds filesystem"
for line in '  maxUsedSpace = "70%"' '  minFreeSpace = "20%"'; do
  grep -qxF -- "$line" <<<"$config" || die "BuildKit collects without $line"
done
# The agent writes Railpack's copies there, and nowhere else on it.
grep -qxF "ReadWritePaths=/etc/shipkeep /var/lib/shipkeep /run/shipkeep -$build_disk_mount/exports" <<<"$(agent_unit)" || die 'the agent cannot write the builds directory'
grep -qF "WorkDir: \"$build_disk_mount/exports\"" agent/internal/config/config.go || die 'the agent works elsewhere than the installer makes room'
# Its size: a fifth of /var/lib, from 10 to 100 GiB, or what --build-disk says, from 5 to 4096.
gib=1073741824
[[ $(build_disk_gib $((1000 * gib)) '') == 100 ]] || die 'a large disk gets more than 100 GiB of builds'
[[ $(build_disk_gib $((100 * gib)) '') == 20 ]] || die 'a 100 GiB disk does not get a fifth'
[[ $(build_disk_gib $((20 * gib)) '') == 10 ]] || die 'a small disk gets less than 10 GiB of builds'
[[ $(build_disk_gib $((20 * gib)) 5) == 5 && $(build_disk_gib 0 4096) == 4096 ]] || die 'the given size was not kept'
# shellcheck disable=SC2016
for size in 0 4 4097 05 10G -1 1e3 ' 10' $'10\n' '$(id)' 99999; do
  refused build_disk_gib $((500 * gib)) "$size" || die "accepted the build disk size $size"
done
refused build_disk_gib 'lots' '' || die 'accepted a disk size that is not a number'
# The room for it, checked before the first change (#572), with df and mountpoint replaced: $1 is
# the size of /var/lib in GiB, $2 what is free there in bytes, $3 --build-disk.
build_room() (
  local lib_gib=$1 lib_free=$2
  build_disk_image=$work/builds.img build_disk_mount=$work/builds
  # shellcheck disable=SC2329
  df() { case $1 in --output=size) printf 'Size\n%s\n' $((lib_gib * gib)) ;; --output=avail) printf 'Avail\n%s\n' "$lib_free" ;; esac; }
  # shellcheck disable=SC2329
  mountpoint() { [[ -n ${own_mount:-} ]]; }
  build_disk_check "${3:-}"
  # shellcheck disable=SC2154 # set by build_disk_check
  printf '%s\n' "$build_disk_size"
)
[[ $(build_room 100 $((25 * gib))) == 20 ]] || die 'a disk with room for a fifth and 5 GiB was refused'
[[ $(build_room 460 $((77 * gib)) 20) == 20 ]] || die 'a given size that fits was refused'
refused build_room 100 $((25 * gib - 1)) 20 || die 'a disk short of 5 GiB to spare was accepted'
{ build_room 460 $((77 * gib)) 92 || true; } 2>&1 | grep -qF 'The builds need 92 GiB of their own and 5 GiB to spare on /var/lib: free some space, or pass a smaller --build-disk (5 GiB at least).' ||
  die 'a given size without its room was accepted, or refused without saying what to do'
# Without a size, a short disk gets what it can hold beside 5 GiB, down to 5 GiB.
[[ $(build_room 100 $((25 * gib - 1))) == 19 && $(build_room 460 $((77 * gib))) == 72 && $(build_room 20 $((10 * gib))) == 5 ]] ||
  die 'a short disk did not get a smaller builds filesystem'
{ build_room 20 $((10 * gib - 1)) || true; } 2>&1 | grep -q 'The builds need 5 GiB of their own and 5 GiB to spare on /var/lib: free some space\.$' ||
  die 'a disk without room for the smallest size was accepted, or refused without saying what to do'
size=$(own_mount=yes build_room 460 0) && [[ -z $size ]] || die 'a filesystem the operator mounted for the builds was checked'
: >"$work/builds.img"
size=$(build_room 460 0) && [[ -z $size ]] || die 'an existing builds filesystem was checked'
rm -f -- "$work/builds.img"
# An image an interrupted run left goes before the new one: its blocks count as free.
head -c 1048576 /dev/zero >"$work/builds.img.new"
[[ $(build_room 100 $((25 * gib - $(stat -c '%b * %B' "$work/builds.img.new"))) 20) == 20 ]] || die 'the space of an interrupted image was not counted'
rm -f -- "$work/builds.img.new"
# Both paths check it before their first change, the work directory: a refusal leaves the machine as
# it was, instead of an agent written without its builds' filesystem.
# shellcheck disable=SC2016 # the installer's lines, as written
mapfile -t checks < <(grep -n '^ *build_disk_check "$build_disk"$' deploy/install.sh | cut -d: -f1)
# shellcheck disable=SC2016 # the installer's lines, as written
mapfile -t starts < <(grep -n '^ *work=$(mktemp -d /var/lib/shipkeep-install.XXXXXX)$' deploy/install.sh | cut -d: -f1)
((${#checks[@]} == 2 && ${#starts[@]} == 2)) || die 'the room for the builds is not checked on both paths'
for i in 0 1; do
  ((starts[i] > checks[i] && starts[i] - checks[i] <= 2)) || die 'the room for the builds is checked after a change'
done
grep -qF -- '--disable-host-loopback' <<<"$unit" || die "the builder reaches the host's loopback"
# shellcheck disable=SC2154 # the BuildKit pins are set by deploy/install.sh, sourced above.
[[ $buildkit_amd64_sha256 =~ ^[0-9a-f]{64}$ && $buildkit_arm64_sha256 =~ ^[0-9a-f]{64}$ && $buildkit_version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'BuildKit is not pinned'
# shellcheck disable=SC2016
for cgroup in '' / shipkeep.slice /system.slice/docker.service /system.slice/evil.slice /shipkeep.slice/docker.service '/shipkeep.slice"' '/shipkeep.slice; drop' $'/shipkeep.slice\n' '/$(id)/shipkeep.slice' '/system slice/shipkeep.slice'; do
  refused egress_guard "$cgroup" </dev/null || die "accepted the cgroup $cgroup"
done
# The installer points Docker where the proxy listens and where the agent expects it.
grep -qxF 'const Address = "127.0.0.1:7480"' agent/internal/egress/proxy.go || die 'the proxy listens elsewhere'
# shellcheck disable=SC2154 # egress_proxy is set by deploy/install.sh, sourced above.
grep -qxF "const EgressProxy = \"$egress_proxy\"" agent/internal/actions/docker.go || die 'the agent expects another proxy'
# shellcheck disable=SC2154 # as above.
[[ $egress_proxy == "http://127.0.0.1:7480" ]] || die 'the installer points Docker elsewhere'
# A proxy in daemon.json would win over the egress proxy.
printf '{"log-driver":"json-file"}\n' >"$work/daemon.json"
daemon_json_without_proxies "$work/daemon.json" || die 'daemon.json without a proxy'
daemon_json_without_proxies "$work/missing.json" || die 'no daemon.json'
for key in proxies http-proxy https-proxy no-proxy; do
  printf '{"%s":"x"}\n' "$key" >"$work/daemon.json"
  refused daemon_json_without_proxies "$work/daemon.json" || die "accepted $key in daemon.json"
done
# What the daemon reports must be exactly the egress proxy, without exception.
egress_proxies_applied <<<'{"ID":"x","HttpProxy":"http://127.0.0.1:7480","HttpsProxy":"http://127.0.0.1:7480","NoProxy":"","Name":"n"}' || die 'the egress proxy was not recognized'
for info in '{}' '{"HttpProxy":"","HttpsProxy":"","NoProxy":""}' \
  '{"HttpProxy":"http://127.0.0.1:7480","HttpsProxy":"http://127.0.0.1:7480","NoProxy":"*"}' \
  '{"HttpProxy":"http://127.0.0.1:7480","HttpsProxy":"http://10.0.0.5:3128","NoProxy":""}' \
  '{"HttpProxy":"http://127.0.0.1:74800","HttpsProxy":"http://127.0.0.1:74800","NoProxy":""}'; do
  refused egress_proxies_applied <<<"$info" || die "accepted $info"
done
# Single machine (ADR 0021): memory protection needs cgroup v2 with memory_recursiveprot.
printf 'cgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime,nsdelegate,memory_recursiveprot 0 0\n' >"$work/mounts"
cgroup2_recursiveprot "$work/mounts" || die 'memory_recursiveprot not found'
for mounts in 'cgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime,nsdelegate 0 0' \
  'cgroup2 /sys/fs/cgroup/unified cgroup2 rw,memory_recursiveprot 0 0' \
  'tmpfs /sys/fs/cgroup tmpfs ro,memory_recursiveprot 0 0' \
  'cgroup2 /sys/fs/cgroup cgroup2 rw,memory_recursiveprotx 0 0' \
  'cgroup2 /sys/fs/cgroup cgroup2 rw,xmemory_recursiveprot 0 0'; do
  printf '%s\n' "$mounts" >"$work/mounts"
  refused cgroup2_recursiveprot "$work/mounts" || die "accepted the mounts $mounts"
done
printf 'MemTotal:        4028292 kB\nMemFree: 1 kB\n' >"$work/meminfo"
[[ $(memory_total_bytes "$work/meminfo") == 4124971008 ]] || die 'memory misread'
for meminfo in 'MemTotal: 4028292 MB' 'MemTotal: lots kB' 'MemTotal: 1e9 kB' 'MemFree: 4028292 kB'; do
  printf '%s\n' "$meminfo" >"$work/meminfo"
  refused memory_total_bytes "$work/meminfo" || die "accepted the meminfo $meminfo"
done
valid_local_control_plane 127.0.0.1:3000 || die 'the local control plane address was refused'
# shellcheck disable=SC2016
for address in 127.0.0.1 127.0.0.1:0 127.0.0.1:65536 127.0.0.2:3000 0.0.0.0:3000 '[::1]:3000' localhost:3000 \
  '127.0.0.1:3000 ' $'127.0.0.1:3000\n' '127.0.0.1:$(id)'; do
  refused valid_local_control_plane "$address" || die "accepted the local control plane $address"
done
# The applications get the machine minus the reservation, and a lower CPU weight.
unit=$(workloads_slice_unit 4294967296) || die 'no workloads slice'
[[ $unit == *$'\n[Slice]\nMemoryMax=3221225472\nCPUWeight=50' ]] || die "workloads slice: $unit"
refused workloads_slice_unit 1073741824 || die 'a slice without room was written'
# The agent's unit runs the upgrade guard first, and waits for the agent's READY (ADR 0028).
unit=$(agent_unit) || die 'no agent unit'
for line in Type=notify NotifyAccess=main StartLimitIntervalSec=0 TimeoutStartSec=360 Restart=always \
  'ExecStartPre=/usr/local/libexec/shipkeep-egress upgrade-guard --config /etc/shipkeep/agent.yaml'; do
  [[ $unit == *$'\n'"$line"$'\n'* ]] || die "agent unit lacks $line"
done
[[ ${unit%%ExecStart=*} == *ExecStartPre=* ]] || die 'the upgrade guard runs after the agent'
[[ $unit != *OnFailure=* ]] || die 'the agent unit has an OnFailure rollback'
[[ $unit == *$'\nAfter=network-online.target docker.service shipkeep-caddy.service systemd-tmpfiles-setup.service\nWants=network-online.target shipkeep-caddy.service\n'* ]] || die 'a server agent does not wait for its Caddy'
# A server's agent holds CAP_NET_ADMIN (ADR 0033) and CAP_NET_BIND_SERVICE (ADR 0034), for the private
# network, and nothing else.
[[ $unit == *$'\nAmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE\nNoNewPrivileges=true\n'* ]] ||
  die 'a server agent lacks a capability of the private network, or has another'
[[ $(grep -c '^AmbientCapabilities=' <<<"$unit") == 1 && $(grep -c '^CapabilityBoundingSet=' <<<"$unit") == 1 ]] || die 'a server agent has other capability lines'
# On a control plane machine there is no Caddy of the agent's own to wait for, and the same guard.
alone=$(agent_unit control-plane-only) || die 'no control-plane-only agent unit'
[[ $alone != *shipkeep-caddy* ]] || die 'a control-plane-only agent waits for a Caddy it has not'
# It joins the private network later (ADR 0033): no capability yet.
[[ $alone == *$'\nCapabilityBoundingSet=\nNoNewPrivileges=true\n'* && $alone != *AmbientCapabilities* ]] || die 'a control-plane-only agent has a capability'
[[ $alone == *$'\nAfter=network-online.target docker.service systemd-tmpfiles-setup.service\nWants=network-online.target\n'* ]] || die 'a control-plane-only agent does not wait for the network and Docker'
# Besides those lines and comments, it is a server's unit.
unit_body() { grep -v -e '^# ' -e '^After=' -e '^Wants=' -e '^AmbientCapabilities=' -e '^CapabilityBoundingSet='; }
[[ $(unit_body <<<"$alone") == "$(unit_body <<<"$unit")" ]] || die 'the control-plane-only agent unit differs in more than Caddy and the capability'
caddy=$(caddy_unit) || die 'no Caddy unit'
for line in 'ExecStart=/usr/bin/caddy run --resume --config /etc/shipkeep-caddy.json' User=shipkeep-caddy CapabilityBoundingSet=CAP_NET_BIND_SERVICE ReadWritePaths=/run/shipkeep; do
  [[ $caddy == *$'\n'"$line"$'\n'* ]] || die "Caddy unit lacks $line"
done
# A Caddy configuration load resets no connection waiting on the socket it closes (#517): one
# setting, applied at boot from sysctl.d and at once by the installer, whose refusal only warns.
[[ $caddy_sysctl_file == /etc/sysctl.d/*.conf && $(caddy_sysctl | grep -v '^#') == 'net.ipv4.tcp_migrate_req = 1' ]] ||
  die 'the Caddy sysctl file is not the one setting'
(
  caddy_sysctl_file=$work/caddy-sysctl.conf
  # shellcheck disable=SC2329 # run by install_caddy_sysctl
  sysctl() { [[ $* == "-q -p $caddy_sysctl_file" ]] && return 1; die "sysctl $*"; }
  (install_caddy_sysctl) 2>"$work/output" || die 'a refused setting stopped the installation'
  grep -q "refused $caddy_sysctl_file" "$work/output" || die 'a refused setting was not reported'
  [[ $(stat -c %a "$caddy_sysctl_file") == 644 && $(<"$caddy_sysctl_file") == "$(caddy_sysctl)" ]] || die 'the Caddy sysctl file is not written'
) || exit 1
# A fresh installation and a migration both apply it, and a fresh one refuses a machine that has it.
[[ $(grep -c '^ *install_caddy_sysctl$' deploy/install.sh) == 2 ]] || die 'the installation or the migration does not apply the Caddy sysctl'
# shellcheck disable=SC2016 # the installer's lines, as written
grep -q '^  for path in .* "$caddy_sysctl_file"; do$' deploy/install.sh || die 'a migration does not check the Caddy sysctl file first'
# shellcheck disable=SC2016 # the installer's lines, as written
grep -q '^for path in /etc/shipkeep .* "$caddy_sysctl_file" "$build_disk_image" .*; do$' deploy/install.sh || die 'a fresh installation overwrites a Caddy sysctl file'
# While another program holds the locks of apt or dpkg, as a new server's own updates do, both
# installers wait and say so once. Anything else that fails does so at once, with its own status.
for installer in deploy/install.sh deploy/control-plane/install.sh; do
  for said in 'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 812 (apt-get)' 'dpkg: error: dpkg frontend lock was locked by another process with pid 812' 'E: The repository is not signed.'; do
    (
      # shellcheck source=/dev/null
      . "$installer"
      # shellcheck disable=SC2034 # once_free reads it
      lock_pause=0
      : >"$work/tries"
      # shellcheck disable=SC2329 # once_free calls it
      busy() {
        echo try >>"$work/tries"
        (($(wc -l <"$work/tries") > 3)) && echo refreshed && return
        printf '%s\n' "$said"
        return 100
      }
      status=0
      once_free busy 2>"$work/said" || status=$?
      # shellcheck disable=SC2154 # once_free sets apt_said
      if [[ $said == *signed* ]]; then
        [[ $status == 100 && $(wc -l <"$work/tries") == 1 && $apt_said == "$said" && ! -s $work/said ]]
      else
        [[ $status == 0 && $(wc -l <"$work/tries") == 4 && $apt_said == refreshed && $(grep -c 'Waiting until it is done' "$work/said") == 1 ]]
      fi
    ) || die "$installer does not wait for apt as it should: $said"
  done
  # Every use of apt goes through what waits.
  [[ $(grep -c 'apt-get' "$installer") == "$(grep -cE 'once_free apt-get update|^install_packages\(\) \{ apt-get install -y .*DPkg::Lock::Timeout=900 ' "$installer")" ]] || die "$installer calls apt-get without waiting for its locks"
done
# What a run that was cut left half installed is finished by dpkg, or by apt when a dependency is not
# there yet (docker-ce unpacked before nftables). apt removes nothing for that.
while IFS='|' read -r broken expected status; do
  (
    # shellcheck source=/dev/null
    . deploy/install.sh
    : >"$work/ran"
    # shellcheck disable=SC2329 # once_free calls it
    dpkg() { echo "dpkg $*" >>"$work/ran"; [[ $broken != *dpkg* ]]; }
    # shellcheck disable=SC2329 # once_free and install_packages call it
    apt-get() { echo "$1" >>"$work/ran"; [[ $1 != install || " $* " == *' --fix-broken --no-remove '* ]] && [[ $broken != *"$1"* ]]; }
    ended=0
    finish_packages 2>/dev/null || ended=$?
    [[ $(paste -sd , "$work/ran") == "$expected" && $((ended > 0)) == "$status" ]]
  ) || die "half installed packages are not finished when '$broken' fails: $(cat "$work/ran")"
done <<'PACKAGES'
|dpkg --configure -a|0
dpkg|dpkg --configure -a,update,install|0
dpkg update|dpkg --configure -a,update|1
dpkg install|dpkg --configure -a,update,install|1
PACKAGES
# A server that is not ready (#972): the list of what is in the way, then a question for each entry
# that has one, with ss, systemctl, apt-get, ufw, Docker and Caddy replaced. $1 is what the person
# types, or - without a terminal. The rest are what the server has: port=<protocol>:<port>:<pid>,
# label or suite for a package source that changed, caddy, disk, docker=<the state of its service>:
# <whether its API answers>:<whether it knows the mark>. What it was asked to do is in calls.
# shellcheck disable=SC2329,SC2034 # the replacements and settings that the installer's functions use
not_ready() (
  typed=$1
  shift
  calls=$work/calls proc_dir=$work/proc control_plane_only=${alone_machine:-} build_disk='' has=" $* "
  : >"$calls"
  rm -f -- "$work/freed" "$work/accepted"
  mkdir -p "$proc_dir"/{7,8,9,10,11}
  echo '0::/system.slice/web.service' >"$proc_dir/7/cgroup"
  echo '0::/system.slice/docker.service' >"$proc_dir/8/cgroup"
  echo '0::/user.slice/user-1000.slice/session-3.scope' >"$proc_dir/9/cgroup"
  echo '0::/system.slice/ssh.service' >"$proc_dir/10/cgroup"
  echo '0::/system.slice/system-site.slice/site@blue.service' >"$proc_dir/11/cgroup"
  ss() {
    local protocol=udp entry
    [[ $2 != *t* ]] || protocol=tcp
    for entry in $has; do
      [[ $entry == port=$protocol:${3##*:}:* && ! -e $work/freed ]] || continue
      printf 'LISTEN 0 511 0.0.0.0:%s 0.0.0.0:* users:(("p",pid=%s,fd=5))\n' "${3##*:}" "${entry##*:}"
    done
  }
  systemctl() {
    printf 'systemctl %s\n' "$*" >>"$calls"
    case $1 in is-enabled) [[ $has == *' enabled '* ]] && echo enabled ;; is-active) [[ $has == *' docker=active:'* ]] ;; disable | stop) : >"$work/freed" ;; esac
  }
  apt-get() {
    printf 'apt-get %s\n' "$*" >>"$calls"
    [[ $* != *--allow-releaseinfo-change-label* ]] || : >"$work/accepted"
    [[ ! -e $work/accepted ]] || return 0
    case $has in
      *' label '*) printf "E: Repository 'https://ppa.example.com noble InRelease' changed its 'Label' value from 'PPA' to '\033[31mPPA (deprecated)'\n" ;;
      *' suite '*) printf "E: Repository 'https://a.example.com x InRelease' changed its 'Label' value from 'a' to 'b'\nE: Repository 'https://a.example.com x InRelease' changed its 'Suite' value from 'stable' to 'oldstable'\n" ;;
      *) return 0 ;;
    esac
    return 100
  }
  caddy_present() { [[ $has == *' caddy '* ]]; }
  build_disk_check() { [[ $has != *' disk '* ]] || fail 'The builds need 92 GiB of their own.'; }
  dpkg-query() { return 1; }
  command() { if [[ $2 == docker ]]; then [[ $has == *' docker='* ]]; else builtin command "$@"; fi; }
  docker_api() { [[ $has == *' docker='*:api:* ]]; }
  dockerd() {
    [[ $1 == --validate && $2 == --config-file && $(<"$3") == '{"bridge-accept-fwmark":"0x1000000/0x1000000"}' ]] || die "dockerd $*"
    [[ $has == *' docker='*:mark' '* ]]
  }
  if [[ $typed == - ]]; then
    at_terminal() { false; }
    typed=''
  else
    at_terminal() { true; }
  fi
  prepare_server 2>"$work/said" < <(printf '%b' "$typed")
)
says() { grep -qF -- "$1" "$work/said" || die "the installer does not say \"$1\": $(cat "$work/said")"; }
asked() { grep -qxF -- "$1" "$work/calls"; }
changed() { grep -qE '^systemctl (stop|disable)|allow-releaseinfo' "$work/calls"; }
not_ready '' || die 'a server that is ready was refused'
says 'This server is ready.'
# Everything in the way is in one list. Without a terminal it is all there is: nothing is asked.
refused not_ready - port=tcp:80:7 port=udp:443:7 label caddy disk || die 'a server that is not ready was accepted'
for line in 'Port 80 is in use.' 'Port 443 (UDP) is in use.' 'package lists cannot be refreshed' "changed its 'Label' value" 'Caddy is already installed' 'The builds need 92 GiB' 'Nothing was installed.'; do says "$line"; done
! grep -q '\[y/N\]' "$work/said" || die 'a question was asked without a terminal'
! changed || die 'something changed without a terminal'
# The command that shows what holds a port is there to copy.
says 'sudo ss -ltnp "sport = :80"'
says 'sudo ss -uanp "sport = :443"'
# What a repository says of itself never moves the cursor nor changes a color of the terminal.
! grep -q $'\033' "$work/said" || die 'a control character of a package source reached the terminal'
# A yes stops the service that holds the port, now and at startup, and says how to bring it back.
not_ready 'y\n' port=tcp:80:7 port=tcp:443:7 enabled || die 'a port the person freed is still in the way'
asked 'systemctl disable --now --quiet -- web.service' || die 'the service stays enabled'
says 'sudo systemctl enable --now web.service'
[[ $(grep -c '\[y/N\]' "$work/said") == 1 ]] || die 'one service that holds two ports was asked for twice'
not_ready 'yes\n' port=tcp:80:11 || die 'the instance of a template service was not stopped'
asked 'systemctl stop -- site@blue.service' || die 'a service that was not enabled was not stopped alone'
says 'sudo systemctl start site@blue.service'
# Anything else is a no, and Enter then checks again: here another terminal did nothing.
for answer in '' n no Y3 nginx; do
  refused not_ready "$answer\n\n" port=tcp:80:7 || die "a server with a busy port was accepted after \"$answer\""
  ! changed || die "the answer \"$answer\" stopped a service"
done
says 'then press Enter to check again'
# The command that brings a service back survives the shell it is pasted into.
mkdir -p "$work/proc/13"
printf '%s\n' '0::/system.slice/my\x20site.service' >"$work/proc/13/cgroup"
not_ready 'y\n' port=tcp:80:13 || die 'a service with an escaped name was not stopped'
asked 'systemctl stop -- my\x20site.service' || die 'the escaped name of a service was changed'
says 'sudo systemctl start my\\x20site.service'
# A Docker that is there has to be recent enough, also while it is stopped. A control plane machine
# has no private network: its Docker only has to answer.
for docker in active:api:mark inactive:none:mark; do
  not_ready '' "docker=$docker" || die "a server with the Docker $docker was refused"
done
for docker in active:api:none active:none:none active:none:mark inactive:none:none; do
  refused not_ready - "docker=$docker" || die "a server with the Docker $docker was accepted"
  says 'Shipkeep needs Docker Engine 29 or later'
done
alone_machine=yes not_ready '' docker=active:api:none || die 'a control plane machine was refused for the private network'
alone_machine=yes refused not_ready - docker=active:none:none || die 'a control plane machine was accepted without an answer of Docker'
# Docker, SSH, a program of a session and two programs at once are never offered to be stopped.
for holders in port=tcp:80:8 port=tcp:80:9 port=tcp:80:10 port=tcp:80:12 'port=tcp:80:7 port=tcp:80:11'; do
  # shellcheck disable=SC2086 # the entries are words on purpose
  refused not_ready 'y\ny\n' $holders || die "a server was accepted with $holders"
  ! grep -q '\[y/N\]' "$work/said" || die "the installer offers to stop $holders"
  ! changed || die "the installer stopped $holders"
done
# The name of a unit is the only thing taken from a process, and only as systemd writes it.
# shellcheck disable=SC2016 # a name that is not expanded, on purpose
for path in '/system.slice/$(id).service' '/system.slice/--now' '/system.slice/a b.service' '/user.slice/x.service' '/system.slice/docker-1a.scope' '/init.scope' '/'; do
  printf '0::%s\n' "$path" >"$work/cgroup"
  refused service_of "$work/cgroup" || die "accepted the service path $path"
done
refused service_of "$work/missing" || die 'accepted a process that ended'
# A package source that changed its label waits for a yes; one that changed its release is never
# offered: another system's packages would follow.
not_ready 'y\n' label || die 'the new label was not accepted'
asked 'apt-get update -qq --allow-releaseinfo-change-label' || die 'apt was not told of the new label alone'
refused not_ready 'n\n\n' label || die 'a label the person refused was accepted'
! changed || die 'a no accepted a package source'
refused not_ready 'y\ny\n' suite || die 'a source with another release was accepted'
if grep -q '\[y/N\]' "$work/said" || changed; then die 'the installer offers to accept another release'; fi
# ufw: only a rule for everyone opens a port, and only an active firewall closes one.
ufw_said() { printf 'Status: active\nLogging: on (low)\nDefault: %s (incoming), allow (outgoing), deny (routed)\nNew profiles: skip\n\nTo                         Action      From\n--                         ------      ----\n%s\n' "${2:-deny}" "$1"; }
while IFS='|' read -r rule wanted; do
  got=$(closed_web_ports "$(ufw_said "$rule")" | paste -sd' ')
  [[ $got == "$wanted" ]] || die "with the rule \"$rule\", the closed ports are \"$got\""
done <<'RULES'
22/tcp                     ALLOW IN    Anywhere|80 443
80/tcp                     ALLOW IN    Anywhere                   # HTTP|443
80,443/tcp (Nginx Full)    ALLOW IN    Anywhere|
443                        LIMIT IN    Anywhere|80
Anywhere                   ALLOW IN    Anywhere|
80,443/tcp                 ALLOW IN    203.0.113.7|80 443
80,443/tcp                 DENY IN     Anywhere|80 443
8080,4430/tcp              ALLOW IN    Anywhere|80 443
443/udp                    ALLOW IN    Anywhere|80 443
Anywhere                   ALLOW IN    203.0.113.7|80 443
80/tcp                     ALLOW IN    Anywhere                   (log)|443
80,443/tcp (v6)            ALLOW IN    Anywhere (v6)|80 443
Anywhere (v6)              ALLOW IN    Anywhere (v6)|80 443
1:442/tcp                  ALLOW IN    Anywhere|443
RULES
# The first rule that covers a port decides, and the default policy only when none does.
ruled() { [[ $(closed_web_ports "$(ufw_said "$1" "$2")" | paste -sd' ') == "$3" ]]; }
allow='80,443/tcp                 ALLOW IN    Anywhere' deny='80/tcp                     DENY IN     Anywhere'
ruled "$allow"$'\n'"$deny" deny '' || die 'a later rule closed an open port'
ruled "$deny"$'\n'"$allow" deny 80 || die 'a later rule opened a closed port'
ruled "$deny" allow 80 || die 'an open default hides a rule that closes a port'
ruled "${deny/DENY IN  /REJECT IN}" allow 80 || die 'an open default hides a rule that rejects'
ruled '80/tcp (v6)                DENY IN     Anywhere (v6)' allow '' || die 'an IPv6 rule closed a port over IPv4'
ruled '80/tcp                     DENY IN     203.0.113.7' allow '' || die 'a rule for one address closed a port'
[[ -z $(closed_web_ports 'Status: inactive') && -z $(closed_web_ports "$(ufw_said '' allow)") ]] || die 'a firewall that closes nothing was reported'
# Its ports open after a yes alone, and a no goes on.
# shellcheck disable=SC2329 # used by open_web_ports
web_ports() (
  : >"$work/calls"
  ufw() {
    if [[ $1 != status ]]; then
      printf 'ufw %s\n' "$*" >>"$work/calls"
    elif [[ -s $work/calls ]]; then
      ufw_said "${above:-}"$'\n80/tcp                     ALLOW IN    Anywhere\n443/tcp                    ALLOW IN    Anywhere'
    else
      ufw_said '22/tcp                     ALLOW IN    Anywhere'
    fi
  }
  if [[ $1 == - ]]; then at_terminal() { false; }; else at_terminal() { true; }; fi
  # Without a terminal, even a yes that is there to read opens nothing.
  open_web_ports 2>"$work/said" <<<"${1/-/y}"
)
web_ports y || die 'opening the ports stopped the installation'
[[ $(<"$work/calls") == $'ufw allow 80/tcp\nufw allow 443/tcp' ]] || die "ufw was asked for $(<"$work/calls")"
! grep -q 'still closes' "$work/said" || die 'an open port was called closed'
above='80                         DENY IN     Anywhere' web_ports y || die 'a rule above the new one stopped the installation'
says 'Another rule of ufw still closes port 80.'
! grep -q 'closes port 443' "$work/said" || die 'an open port was called closed'
for answer in n '' -; do
  web_ports "$answer" || die 'a closed firewall stopped the installation'
  [[ ! -s $work/calls ]] || die "the answer \"$answer\" opened a port"
  says 'sudo ufw allow 80/tcp'
done
# A new server goes through it, after the refusal of an existing installation and before the first
# change. A migration never does: its ports are Shipkeep's own.
fresh=$(grep -n '^for path in /etc/shipkeep /var/lib/shipkeep ' deploy/install.sh | cut -d: -f1)
prepared=$(grep -n '^prepare_server$' deploy/install.sh | cut -d: -f1)
# shellcheck disable=SC2016 # the installer's line, as written
first_change=$(grep -n '^work=$(mktemp -d /var/lib/shipkeep-install.XXXXXX)$' deploy/install.sh | cut -d: -f1)
if [[ ! $fresh$prepared$first_change =~ ^[0-9]+$ ]] || ((fresh >= prepared || prepared >= first_change)); then
  die 'a new server is not checked between the refusal of an existing one and the first change'
fi
[[ $(grep -c '^ *prepare_server$' deploy/install.sh) == 1 ]] || die 'a migration goes through the checks of a new server'
# At the terminal a wrong paste is asked again, hidden and never repeated; a pipe has one try.
# shellcheck disable=SC2329 # used by read_join_token
paste_token() (
  if [[ $1 == - ]]; then at_terminal() { false; }; shift; else at_terminal() { true; }; fi
  read_join_token 2>"$work/said" < <(for line; do printf '%s\n' "$line"; sleep 0.4; done)
  [[ $token == "$1" || $token == "${*: -1}" ]]
)
paste_token "$token" || die 'a join token was refused'
paste_token not-a-token "$(printf 'x%.0s' {1..90})" "$token" || die 'a second paste was refused'
[[ $(grep -c 'This is not a join token' "$work/said") == 2 ]] || die 'a wrong paste was not explained'
! grep -qE "not-a-token|xxxx|$token" "$work/said" || die 'what was pasted was shown'
refused paste_token - not-a-token "$token" || die 'a pipe was asked twice'
refused paste_token '' || die 'an empty answer asks forever'
# The agent refuses an upgrade unless its unit runs the guard it looks for, as an active line.
guard_exe=$(sed -n 's/^\tguardExecutable *= "\(.*\)"$/\1/p' agent/internal/actions/upgrade.go)
guard_cmd=$(sed -n 's/^\tguardCommand *= "\(.*\)"$/\1/p' agent/internal/actions/upgrade.go)
[[ -n $guard_exe && -n $guard_cmd && $unit == *$'\n'"ExecStartPre=$guard_exe $guard_cmd "* ]] ||
  die "the agent looks for another guard: $guard_exe $guard_cmd"
# A refused single-machine option stops before anything else, and never shows the token.
for options in '--local-control-plane 0.0.0.0:3000 --agent-file /bin/true' '--local-control-plane 127.0.0.1:3000' \
  '--local-control-plane 127.0.0.1:3000 --agent-file relative/agent' '--local-control-plane 127.0.0.1:3000 --agent-file /missing/agent'; do
  # shellcheck disable=SC2086 # the options are words on purpose
  if printf '%s\n' "$token" | bash deploy/install.sh --control-plane example.com:7443 --ca-fingerprint "sha256:$pin" --origin https://example.com --amd64-sha256 "$pin" --arm64-sha256 "$pin" $options >"$work/output" 2>&1; then
    die "accepted $options"
  fi
  if grep -q "$token" "$work/output"; then die 'the token was shown'; fi
  grep -Eq 'local control plane|agent file|--agent-file' "$work/output" || die "refused $options for another reason: $(cat "$work/output")"
done
# A refused control-plane-only option stops before anything else, and never shows the token. The
# agent file is a regular file: /bin/true can be a link, which is refused first.
: >"$work/agent"
for options in "--control-plane-only no --agent-file $work/agent" '--control-plane-only yes' \
  "--control-plane-only yes --agent-file $work/agent --local-control-plane 127.0.0.1:3000" "--control-plane-only \$(id) --agent-file $work/agent"; do
  # shellcheck disable=SC2086 # the options are words on purpose
  if printf '%s\n' "$token" | bash deploy/install.sh --control-plane example.com:7443 --ca-fingerprint "sha256:$pin" --origin https://example.com --amd64-sha256 "$pin" --arm64-sha256 "$pin" $options >"$work/output" 2>&1; then
    die "accepted $options"
  fi
  if grep -q "$token" "$work/output"; then die 'the token was shown'; fi
  grep -Eq 'control-plane-only|control plane machine' "$work/output" || die "refused $options for another reason: $(cat "$work/output")"
done
# --migrate (#490) recognizes the agent unit of 0.1.0-alpha.1 to 0.1.0-alpha.3: the unit of before
# the private network without the five lines the upgrade guard brought (ADR 0028) and the builds'
# directory (#548), and nothing else.
guard_lines=$'Type=notify\nNotifyAccess=main\nStartLimitIntervalSec=0\nExecStartPre=/usr/local/libexec/shipkeep-egress upgrade-guard --config /etc/shipkeep/agent.yaml\nTimeoutStartSec=360'
[[ $(agent_unit before-mesh | grep -vxF -- "$guard_lines" | sed 's| -/var/lib/shipkeep-build/exports$||') == "$(legacy_agent_unit)" ]] ||
  die 'the legacy unit is not the one of before the private network without the guard'
# The unit of before the private network is the one the installers wrote until ADR 0033, exactly.
[[ $(agent_unit before-mesh | sha256sum) == 'a92316dd70f89a9c248343c244d4a17f687922d7ac126102ab73f1cab747a3bf  -' ]] ||
  die 'the unit of before the private network is not the one the installers wrote'
# The unit of before the internal DNS is that one with CAP_NET_ADMIN, and nothing else changed;
# it is the one the installers wrote from ADR 0033 to ADR 0034, exactly.
[[ $(diff <(agent_unit before-mesh) <(agent_unit before-dns) | grep '^[<>]' | sort) == "$(printf '%s\n' '< # No capabilities: Caddy owns the ports, and WireGuard adds what it needs with M4.1.' '< CapabilityBoundingSet=' '> # CAP_NET_ADMIN alone, for the private network (ADR 0033): the WireGuard interface of the' '> # agent and its firewall table. Caddy owns the ports.' '> AmbientCapabilities=CAP_NET_ADMIN' '> CapabilityBoundingSet=CAP_NET_ADMIN' | sort)" ]] ||
  die 'the unit of before the internal DNS changed in more than its capability'
[[ $(agent_unit before-dns | sha256sum) == 'b5d083112f94fd125beb698cc4e9661d36a129c9e376c643a839463e1b3b37af  -' ]] ||
  die 'the unit of before the internal DNS is not the one the installers wrote'
# Today's unit adds CAP_NET_BIND_SERVICE to it, and nothing else.
[[ $(diff <(agent_unit before-dns) <(agent_unit) | grep '^>' | grep -v '^> # ') == "$(printf '%s\n' '> AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE' '> CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE')" ]] ||
  die 'the agent unit changed in more than its capabilities'
[[ $(diff <(agent_unit before-dns | grep -v '^# ') <(agent_unit | grep -v '^# ') | grep -c '^<') == 2 ]] || die 'the agent unit lost a line'
[[ $(legacy_agent_unit | sha256sum) == '77e93a552bd905e07030fc50a5ed95d0f838551cc3baac7da910b13bf1d36f23  -' ]] || die 'the legacy unit is not the one 0.1.0-alpha.1 to alpha.3 wrote'
legacy_agent_unit >"$work/legacy.service"
agent_unit >"$work/current.service"
[[ $(agent_unit_layout "$work/legacy.service") == legacy ]] || die 'the legacy unit was not recognized'
[[ $(agent_unit_layout "$work/current.service") == current ]] || die 'the current unit was not recognized'
# The units of before the internal DNS (ADR 0034), the private network (ADR 0033) and the builds'
# filesystem (#548) are rewritten like the current one.
agent_unit before-dns >"$work/before-dns.service"
[[ $(agent_unit_layout "$work/before-dns.service") == current ]] || die 'the unit of before the internal DNS was not recognized'
agent_unit before-mesh >"$work/before-mesh.service"
[[ $(agent_unit_layout "$work/before-mesh.service") == current ]] || die 'the unit of before the private network was not recognized'
sed 's| -/var/lib/shipkeep-build/exports$||' "$work/before-mesh.service" >"$work/before-548.service"
! cmp -s "$work/before-mesh.service" "$work/before-548.service" || die 'the agent unit does not name the builds directory'
[[ $(agent_unit_layout "$work/before-548.service") == current ]] || die 'the unit of before #548 was not recognized'
# A unit edited to hold more capabilities than an installer gave is not an installer's.
sed 's/^AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE$/AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE CAP_SYS_ADMIN/' "$work/current.service" >"$work/more.service"
sed 's/^AmbientCapabilities=CAP_NET_ADMIN$/AmbientCapabilities=CAP_NET_ADMIN CAP_SYS_ADMIN/' "$work/before-dns.service" >"$work/more-before-dns.service"
if cmp -s "$work/current.service" "$work/more.service" || cmp -s "$work/before-dns.service" "$work/more-before-dns.service"; then die 'the capability lines were not edited'; fi
{ legacy_agent_unit; printf 'Environment=EXTRA=1\n'; } >"$work/edited.service"
sed 's/^RestartSec=5$/RestartSec=1/' "$work/current.service" >"$work/changed.service"
sed 's/^# No capabilities.*/# edited/' "$work/legacy.service" >"$work/comment.service"
ln -s "$work/legacy.service" "$work/link.service"
for file in edited changed comment more more-before-dns link missing; do
  refused agent_unit_layout "$work/$file.service" || die "recognized the $file unit"
done
config=$'control_plane:\n  address: \'cp.example.com:7443\'\n  ca_fingerprint: \'sha256:'"$pin"$'\'\n  join_token_file: /etc/shipkeep/join-token'
printf '%s\n' "$config" >"$work/agent.yaml"
server_config_of "$work/agent.yaml" cp.example.com:7443 "sha256:$pin" || die 'the server configuration was refused'
other=$(printf 'b%.0s' {1..64})
for args in "other.example.com:7443 sha256:$pin" "cp.example.com:7444 sha256:$pin" "cp.example.com:7443 sha256:$other" "cp.example.com sha256:$pin"; do
  # shellcheck disable=SC2086 # two words on purpose
  refused server_config_of "$work/agent.yaml" $args || die "accepted the configuration for $args"
done
# A control plane machine's agent connects over loopback with a role: not a server's to migrate.
for extra in "  connect: '127.0.0.1:7443'" $'node:\n  role: control-plane-only' $'node:\n  role: control-plane'; do
  printf '%s\n%s\n' "$config" "$extra" >"$work/machine.yaml"
  refused server_config_of "$work/machine.yaml" cp.example.com:7443 "sha256:$pin" || die "accepted a control plane machine: $extra"
done
sed "s/'cp.example.com:7443'/\"cp.example.com:7443\"/" "$work/agent.yaml" >"$work/quoted.yaml"
ln -s "$work/agent.yaml" "$work/link.yaml"
for file in quoted link missing; do
  refused server_config_of "$work/$file.yaml" cp.example.com:7443 "sha256:$pin" || die "accepted the $file configuration"
done
# The single machine migrates too (#569), when its configuration is the one its installer wrote:
# what the installers of 0.1.0-alpha.4 to this one write, to the byte, and nothing else.
# shellcheck disable=SC2034 # read by agent_config and single_config_of, sourced above
control_plane=cp.example.com:7443 fingerprint=sha256:$pin local_control_plane=127.0.0.1:3000 control_plane_only=''
single_yaml="control_plane:
  address: 'cp.example.com:7443'
  ca_fingerprint: 'sha256:$pin'
  join_token_file: /etc/shipkeep/join-token
  connect: '127.0.0.1:7443'
  route:
    host: 'cp.example.com'
    upstream: '127.0.0.1:3000'
node:
  role: control-plane
  reservation:
    cpu_millis: 500
    memory_bytes: 1073741824
docker:
  workloads_slice: shipkeep-workloads.slice
  workloads_oom_score_adj: 1000"
[[ $(agent_config) == "$single_yaml" ]] || die "the single machine's configuration changed: $(agent_config)"
printf '%s\n' "$single_yaml" >"$work/single.yaml"
single_config_of "$work/single.yaml" || die "the single machine's configuration was refused"
sed 's/cpu_millis: 500/cpu_millis: 400/' "$work/single.yaml" >"$work/single-changed.yaml"
{ cat "$work/single.yaml"; printf 'log_level: debug\n'; } >"$work/single-extra.yaml"
grep -v workloads_oom_score_adj "$work/single.yaml" >"$work/single-short.yaml"
sed 's/cp.example.com/other.example.com/' "$work/single.yaml" >"$work/single-other.yaml"
ln -s "$work/single.yaml" "$work/single-link.yaml"
for file in single-changed single-extra single-short single-other single-link missing agent machine; do
  refused single_config_of "$work/$file.yaml" || die "accepted the $file configuration for a single machine"
done
# A server's options never accept a single machine's configuration, nor the reverse.
# shellcheck disable=SC2034 # read by single_config_of
local_control_plane=''
refused single_config_of "$work/single.yaml" || die 'a server accepted a single machine configuration'
refused server_config_of "$work/single.yaml" cp.example.com:7443 "sha256:$pin" || die 'a server migration accepted a single machine'
# Its options pass the checks that come before anything is read: here, only sudo is missing.
if bash deploy/install.sh --control-plane example.com:7443 --ca-fingerprint "sha256:$pin" --origin https://example.com --amd64-sha256 "$pin" --arm64-sha256 "$pin" \
  --migrate yes --local-control-plane 127.0.0.1:3000 --agent-file "$work/agent" </dev/null >"$work/output" 2>&1; then
  die 'migrated without root'
fi
grep -q 'Run with sudo.' "$work/output" || die "refused the single machine's migration: $(cat "$work/output")"
# A refused --migrate stops before anything else, and never shows the token.
# shellcheck disable=SC2016 # $(id) is the input under test
for options in '--migrate no' '--migrate $(id)' "--migrate yes --control-plane-only yes --agent-file $work/agent" \
  "--migrate yes --agent-file $work/agent"; do
  # shellcheck disable=SC2086 # the options are words on purpose
  if printf '%s\n' "$token" | bash deploy/install.sh --control-plane example.com:7443 --ca-fingerprint "sha256:$pin" --origin https://example.com --amd64-sha256 "$pin" --arm64-sha256 "$pin" $options >"$work/output" 2>&1; then
    die "accepted $options"
  fi
  if grep -q "$token" "$work/output"; then die 'the token was shown'; fi
  grep -Eq -- '--migrate|server for applications' "$work/output" || die "refused $options for another reason: $(cat "$work/output")"
done
# The private network's mark (ADR 0034): the installer writes the mark the agent's table sets and
# its check reads, through the agent's own subcommand, which agent/cmd/shipkeep-agent tests.
mark=$(sed -n 's/^const AcceptMark = \(0x[0-9a-f]*\)$/\1/p' agent/internal/wireguard/private.go)
# shellcheck disable=SC2154 # accept_mark is set by deploy/install.sh, sourced above.
[[ -n $mark && $accept_mark == "$(printf '0x%x/0x%x' "$mark" "$mark")" ]] || die "the installer sets another mark than the agent's table: $accept_mark"
grep -qxF "const acceptMark = \"$accept_mark\"" agent/internal/privnet/network.go || die 'the agent checks another mark'
grep -qF 'args[0] == "docker-accept-mark"' agent/cmd/shipkeep-agent/main.go || die 'the agent has no docker-accept-mark'
[[ $docker_config == /etc/docker/daemon.json ]] || die "the installer writes Docker's configuration elsewhere"
# Docker's own rule for the mark, under iptables and under nftables, as Docker 29 writes it.
iptables_rule="-A DOCKER-FORWARD -m mark --mark $accept_mark -j ACCEPT"
nft_rule=$(printf '\t\tmeta mark & 0x%08x == 0x%08x counter packets 12 bytes 840 accept comment "ALLOW FW MARK"' "$mark" "$mark")
printf -- '-N DOCKER-FORWARD\n-A DOCKER-FORWARD -j DOCKER-CT\n%s\n-A DOCKER-FORWARD -j DOCKER-INTERNAL\n' "$iptables_rule" | mark_accepted_in || die 'the iptables rule of the mark was not found'
printf 'table ip docker-bridges {\n\tchain filter-forward-in__docker0 {\n%s\n\t}\n}\n' "$nft_rule" | mark_accepted_in || die 'the nftables rule of the mark was not found'
printf '%s\n' "${nft_rule/counter packets 12 bytes 840 /}" | mark_accepted_in || die 'the nftables rule without its counter was not found'
for rules in '' '-A DOCKER-FORWARD -m mark --mark 0x1/0x1 -j ACCEPT' "${iptables_rule/ACCEPT/DROP}" "${iptables_rule/DOCKER-FORWARD/DOCKER}" \
  "# $iptables_rule" "$iptables_rule " "${nft_rule/accept/drop}" "${nft_rule//0x01000000/0x00000001}" "${nft_rule/ comment \"ALLOW FW MARK\"/}" "$nft_rule # x"; do
  refused mark_accepted_in <<<"$rules" || die "accepted the rules $rules"
done
# It reads everything: under pipefail, the command writing the rules never fails on a closed pipe.
{ printf '%s\n' "$iptables_rule"; seq 50000; } | mark_accepted_in || die 'the rules were not read to the end'
# A Docker that writes its firewall rules shows its DOCKER-FORWARD chain or its docker-bridges table,
# as Docker 29 prints them; with "iptables": false it shows neither.
printf -- '-N DOCKER-FORWARD\n-A DOCKER-FORWARD -j DOCKER-CT\n' | firewall_managed_in || die 'the iptables chain was not found'
printf 'table ip docker-bridges {\n\tmap filter-forward-in-jumps {\n' | firewall_managed_in || die 'the nftables table was not found'
for rules in '' '-N DOCKER' '# -N DOCKER-FORWARD' '-N DOCKER-FORWARD-X' 'table ip filter {' 'table ip6 docker-bridges {' 'iptables: No chain/target/match by that name.'; do
  refused firewall_managed_in <<<"$rules" || die "took $rules for Docker's firewall"
done
{ printf -- '-N DOCKER-FORWARD\n'; seq 50000; } | firewall_managed_in || die 'the firewall rules were not read to the end'
# Docker's configuration takes the mark in one rename, with the mode and owner of the file it
# replaces, and only once Docker validates it. A stub agent and dockerd stand in for the real ones.
mkdir -p "$work/mark/run"
cat >"$work/mark/run/agent" <<'AGENT'
#!/usr/bin/env bash
[[ $1 == docker-accept-mark && $# == 2 ]] || exit 2
if [[ -e $2 ]] && grep -q refuse "$2"; then printf 'refused by the agent\n' >&2; exit 1; fi
if [[ -e $2 ]]; then cat -- "$2"; fi
if [[ ! -e $2 ]] || ! grep -q marked "$2"; then printf 'marked\n'; fi
AGENT
chmod 0700 "$work/mark/run/agent"
# shellcheck disable=SC2329 # docker_config_with_mark, in deploy/install.sh, calls it.
dockerd() { [[ $# == 3 && $1 == --validate && $2 == --config-file ]] && ! grep -q old-docker "$3"; }
firewall_rules='-N DOCKER-FORWARD'
# shellcheck disable=SC2329 # as above.
docker_firewall_rules() { printf '%s\n' "$firewall_rules"; }
docker_config=$work/mark/etc/docker/daemon.json
install_docker_config "$work/mark/run" >/dev/null || die 'no configuration was written'
[[ $(<"$docker_config") == marked && $(stat -c %a "$work/mark/etc/docker") == 755 && $(stat -c %a "$docker_config") == 644 ]] || die 'a new configuration was written wrong'
inode=$(stat -c %i "$docker_config")
install_docker_config "$work/mark/run" >/dev/null || die 'a marked configuration was refused'
[[ $(stat -c %i "$docker_config") == "$inode" ]] || die 'a marked configuration was written again'
printf '{"debug":true}\n' >"$docker_config" && chmod 0604 "$docker_config"
install_docker_config "$work/mark/run" | grep -qF "$docker_config now sets bridge-accept-fwmark to $accept_mark" || die 'the change was not said'
[[ $(<"$docker_config") == $'{"debug":true}\nmarked' && $(stat -c '%a %u %g' "$docker_config") == "604 $(id -u) $(id -g)" ]] || die 'the configuration lost its text, mode or owner'
[[ -z $(find "$work/mark/etc/docker" -name '.daemon.json.*') ]] || die 'the staged configuration was left'
for case in 'mode 0640' 'dir 0750' 'no firewall' link refuse old-docker; do
  rm -f -- "$docker_config" "$work/mark/target.json"
  printf '{"debug":true,"case":"%s"}\n' "$case" >"$work/mark/target.json"
  case $case in
    link) chmod 0644 "$work/mark/target.json" && ln -s "$work/mark/target.json" "$docker_config" ;;
    'mode 0640') cp -- "$work/mark/target.json" "$docker_config" && chmod 0640 "$docker_config" ;;
    *) cp -- "$work/mark/target.json" "$docker_config" && chmod 0644 "$docker_config" ;;
  esac
  if [[ $case == 'dir 0750' ]]; then chmod 0750 "$work/mark/etc/docker"; fi
  if [[ $case == 'no firewall' ]]; then firewall_rules=''; fi
  before=$(stat -c '%i %Y %a' "$docker_config")
  if (install_docker_config "$work/mark/run") >"$work/output" 2>&1; then die "wrote the configuration in the $case case"; fi
  [[ $(stat -c '%i %Y %a' "$docker_config") == "$before" && $(<"$work/mark/target.json") == *"\"$case\""* ]] || die "the configuration changed in the $case case"
  grep -Eq 'not readable by everyone|not searchable by everyone|writes no firewall rules|not a regular file|cannot add it|Docker Engine 29' "$work/output" || die "refused the $case case without saying why: $(cat "$work/output")"
  chmod 0755 "$work/mark/etc/docker"
  firewall_rules='-N DOCKER-FORWARD'
done
unset -f dockerd docker_firewall_rules
docker_config=/etc/docker/daemon.json
# Both paths check the mark before their first change, and write it just before Docker restarts,
# which applies it unless Docker already accepts the mark; the restart is then checked.
# shellcheck disable=SC2016 # the installer's lines, as written
mapfile -t checks < <(grep -n '^ *docker_config_with_mark "$work"$' deploy/install.sh | cut -d: -f1)
# shellcheck disable=SC2016 # as above
mapfile -t writes < <(grep -n '^ *install_docker_config "$work"$' deploy/install.sh | cut -d: -f1)
# shellcheck disable=SC2016 # as above
mapfile -t restarts < <(grep -n '^ *install_egress "$work"$' deploy/install.sh | cut -d: -f1)
((${#checks[@]} == 2 && ${#writes[@]} == 2 && ${#restarts[@]} == 2)) || die 'the mark is not checked and written on both paths'
changes=$(grep -n '^  # Changes start here' deploy/install.sh | cut -d: -f1)
# shellcheck disable=SC2016 # as above
caddy=$(grep -n '^  install_caddy "$work"$' deploy/install.sh | cut -d: -f1)
((checks[0] < changes && checks[1] < caddy)) || die 'the mark is checked after a change'
for i in 0 1; do
  ((restarts[i] == writes[i] + 1)) || die 'Docker restarts without the mark written just before'
done
# shellcheck disable=SC2016 # as above
grep -qxF '  if docker_guarded "$slice" && docker_accepts_mark; then' deploy/install.sh || die 'Docker keeps running without the mark'
grep -q '^  docker_accepts_mark || fail ' deploy/install.sh || die 'the restart is not checked for the mark'
# systemd counts the starts of the last minute and refuses the fourth: the count is cleared first.
[[ $(grep -B1 '^ *systemctl restart docker$' deploy/install.sh | head -1) == *'systemctl reset-failed docker'* ]] ||
  die 'Docker can be refused a start for having started too often'
# --migrate refreshes the package lists before the first package it installs, as a fresh install
# does: a server installed long ago may hold stale lists, or none. A refresh that fails goes on,
# with a message: a server that migrated before this refresh still does.
# shellcheck disable=SC2016 # the installer's lines, as written
migrate_update=$(grep -n '^  update_packages ||$' deploy/install.sh | cut -d: -f1 | while read -r line; do
  ((line > $(grep -n '^  # Changes start here' deploy/install.sh | cut -d: -f1))) && echo "$line" && break
done)
# shellcheck disable=SC2016 # as above
migrate_first_install=$(grep -n '^  prepare_egress "$work"$' deploy/install.sh | head -1 | cut -d: -f1)
if [[ -z $migrate_update || -z $migrate_first_install ]] || ((migrate_update > migrate_first_install)); then
  die '--migrate installs packages before it refreshes the package lists'
fi
# What follows the || only warns: no fail, no exit, on standard error.
migrate_update_failure=$(sed -n "$((migrate_update + 1))p" deploy/install.sh)
if [[ $migrate_update_failure != "    printf 'shipkeep-install: "* || $migrate_update_failure != *'>&2' ||
  $migrate_update_failure == *fail* || $migrate_update_failure == *exit* ]]; then
  die '--migrate stops when the package lists cannot be refreshed'
fi
# shellcheck source=/dev/null
. deploy/docker-repository-test.sh
check_docker_repository deploy/install.sh "$work/apt"
# shellcheck source=/dev/null
. deploy/pairing-test.sh
check_pairing "$work/pairing"
printf 'Installer input, redaction, signing-key, egress, private network mark, server that is not ready, single-machine, control-plane-only, migration and pairing checks passed.\n'
