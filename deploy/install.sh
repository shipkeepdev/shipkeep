#!/usr/bin/env bash
# Fresh Ubuntu 24.04 nodes only. Run the checksum-verified copy shown by the control plane.
set +ax
set -euo pipefail
# At a terminal, a server added from the panel gets the look of Shipkeep: its mark, its code in a frame
# and one line a step, while what apt and Docker say goes to log_file. A file, a pipe and TERM=dumb get
# the same words, plain. Colors follow NO_COLOR, and other encodings than UTF-8 get ASCII signs.
dressed='' screen=2 columns=80 log_file=/var/log/shipkeep-install.log logged='' turning='' step_name=''
bold='' mute='' faint='' green='' amber='' red='' plain='' pill='' tick='' cross='' dot='' step_since=0
on_screen() { [[ -t 2 ]]; }
dress() {
  on_screen && [[ ${TERM:-dumb} != dumb ]] || return 0
  dressed=yes
  read -r _ columns < <(stty size <&2 2>/dev/null) || true
  [[ $columns =~ ^[1-9][0-9]*$ ]] || columns=80
  tick=+ cross=x dot=- bar='|' frames='- \ | /' corners=(+ + + +) edge=-
  if [[ ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} =~ [Uu][Tt][Ff]-?8 ]]; then
    tick=✓ cross=✗ dot=• bar=│ frames='⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏' corners=(╭ ╮ ╰ ╯) edge=─
  fi
  trap still EXIT
  [[ -z ${NO_COLOR:-} ]] || return 0
  bold=$'\033[1m' plain=$'\033[0m' pill=$'\033[1;7m'
  if [[ $TERM == *256color* ]]; then
    mute=$'\033[38;5;245m' faint=$'\033[38;5;242m' green=$'\033[38;5;78m' amber=$'\033[38;5;179m' red=$'\033[38;5;203m'
  else
    mute=$'\033[2m' faint=$'\033[2m' green=$'\033[32m' amber=$'\033[33m' red=$'\033[31m'
  fi
}
# Prints $2 in lines that fit the terminal, each after the indent $1 but the first.
fitted() { fold -s -w "$((columns > 92 ? 86 : columns < 26 ? 20 : columns - 6))" <<<"$2" | sed "2,\$s/^/$1/"; }
# Draws the mark, and says which panel this server is added to.
draw_mark() {
  [[ -n $dressed ]] || return 0
  local a=$plain b=$faint name="${bold}S H I P K E E P$plain" what="Adding this server to ${origin#https://}" beside=''
  # Beside the mark when it fits there, below otherwise.
  ((30 + ${#origin} >= columns)) || [[ $edge != ─ ]] || beside=yes
  if [[ $edge == ─ ]]; then
    printf '\n  %s  ▄█▄\n  ▄█▀%s▄%s▀█▄%s\n  %s▀%s▄█▀█▄%s▀%s\n  %s█▀   ▀█%s\n' "$a" "$b" "$a" "${beside:+    $name}" "$a" "$b" "$a" "${beside:+    $mute$what}" "$b" "$plain"
  fi
  [[ -n $beside ]] || { printf '\n  %s\n  %s' "$name" "$mute" && fitted '  ' "$what"; }
  printf '%s\n' "$plain"
} >&"$screen"
# Says $2, after the sign $1 and in the color $4 when the terminal is dressed, then the command $3, which
# stays whole.
tell() {
  if [[ -z $dressed ]]; then
    printf '%s%s\n' "$2" "${3:+ $3}" >&2
    return 0
  fi
  # What turns only pauses: from a subshell, another one could not be stopped later.
  if [[ -n $turning ]]; then
    kill -STOP "$turning" 2>/dev/null || true
    command sleep 0.02
    printf '\r\033[2K' >&"$screen"
  fi
  {
    printf '  %s%s %s' "$1" "$plain" "${4:-}"
    fitted '    ' "$2"
    printf '%s' "$plain"
    [[ -z ${3:-} ]] || printf '      %s%s%s\n' "$bold" "$3" "$plain"
  } >&"$screen"
  [[ -z $turning ]] || kill -CONT "$turning" 2>/dev/null || true
}
# The same for what is worth knowing at the end, which a plain run says on its standard output.
note() { if [[ -n $dressed ]]; then tell "$mute$dot" "$1"; else printf '%s\n' "$1"; fi; }
# Once the log is open, the message goes there: a subshell may stop first, and say_failure shows it.
fail() {
  if [[ -n $dressed && -z $logged ]]; then
    tell "$red$cross" "$1"
  else
    printf 'shipkeep-install: %s\n' "$1" >&2
  fi
  exit 1
}
# Runs "$@" with plain messages, for what reads them.
undressed() { local dressed=''; "$@"; }
# Shows $1 on the last line, after a sign that turns, until still.
turn() {
  [[ -n $dressed ]] || return 0
  local since=$SECONDS
  still
  printf '\033[?25l' >&"$screen"
  (
    trap - EXIT
    # The lock of a pairing goes with this run, not with what is drawn beside it.
    [[ -z ${pairing_lock:-} ]] || exec {pairing_lock}>&-
    while kill -0 "$$" 2>/dev/null; do
      for sign in $frames; do
        printf '\r\033[2K  %s%s%s %s  %s%s%s' "$bold" "$sign" "$plain" "${1:0:columns > 40 ? columns - 16 : 24}" "$mute" "$(took "$since")" "$plain" >&"$screen"
        command sleep 0.12
      done
    done
  ) </dev/null &
  turning=$!
}
still() {
  [[ -n $turning ]] || return 0
  kill "$turning" 2>/dev/null || true
  # A run stopped while tell paused it: it would wait forever for what does not run.
  kill -CONT "$turning" 2>/dev/null || true
  wait "$turning" 2>/dev/null || true
  turning=''
  printf '\r\033[2K\033[?25h' >&"$screen"
}
# Prints the time since $1, in SECONDS, as a person reads it.
took() {
  local seconds=$((SECONDS - $1))
  if ((seconds < 60)); then printf '%d s' "$seconds"; else printf '%d min %02d s' "$((seconds / 60))" "$((seconds % 60))"; fi
}
# Begins the step $1 at a dressed terminal, and ends the one before; end_step ends it with the sign $1.
begin_step() {
  [[ -n $dressed ]] || return 0
  [[ -z $step_name ]] || end_step "$green$tick"
  step_name=$1 step_since=$SECONDS
  turn "$1"
}
end_step() {
  local time width=$((columns < 62 ? columns - 14 : 48))
  [[ -n $step_name ]] || return 0
  still
  time=$(took "$step_since")
  # The name first: a narrow terminal has no room for both.
  if ((${#step_name} > width)); then
    tell "$1" "$step_name"
  else
    printf '  %s%s %-*s%s%9s%s\n' "$1" "$plain" "$width" "$step_name" "$mute" "$time" "$plain" >&"$screen"
  fi
  step_name=''
}
# From here on, what the commands say goes to log_file, which root alone reads. The terminal keeps the
# steps. Without a log it shows everything, as a plain run does.
open_log() {
  local log='' mask opened=''
  [[ -n $dressed ]] || return 0
  mask=$(umask)
  # Made here or not at all: a link put in its place meanwhile is not followed.
  umask 077
  if { rm -f -- "$log_file" && set -C && exec {log}>"$log_file"; } 2>/dev/null; then opened=yes; fi
  set +C
  umask "$mask"
  if [[ -z $opened ]]; then
    dressed=''
    return 0
  fi
  exec {screen}>&2 >&"$log" 2>&1
  logged=yes
}
# Ends the step a failure stopped, with its message and the end of the log.
say_failure() {
  local said
  [[ -n $logged ]] || return 0
  end_step "$red$cross"
  said=$(tail -n 1 -- "$log_file" | printable)
  printf '\n' >&"$screen"
  [[ $said != 'shipkeep-install: '* ]] || tell "$red$cross" "${said#shipkeep-install: }"
  said=$(grep -v '^shipkeep-install: ' -- "$log_file" | tail -n 12 | printable | cut -c"1-$((columns > 20 ? columns - 8 : 12))") || return 0
  tell "$mute$dot" "The end of $log_file:"
  printf '%s\n' "    $faint$bar$plain ${said//$'\n'/$'\n'"    $faint$bar$plain "}" >&"$screen"
}
# Writes to $2 a keyring that holds the key with fingerprint $3 and nothing else, taken from the
# downloaded file $1. It fails unless that file holds exactly this one key: apt trusts every key
# of the keyring a repository names, so a second key in the download would be trusted too.
# (deploy/control-plane/install.sh carries the same function: each installer is a single file.)
single_signing_key() {
  local home listed status=1
  home=$(mktemp -d -- "${2%/*}/gnupg.XXXXXX") || return 1
  if gpg --homedir "$home" --batch --quiet --import "$1" 2>/dev/null; then
    listed=$(gpg --homedir "$home" --batch --quiet --with-colons --list-keys 2>/dev/null | awk -F: '$1=="pub" {keys++} $1=="fpr" && !first {first=$10} END {print keys ":" first}')
    if [[ $listed == "1:$3" ]] && gpg --homedir "$home" --batch --quiet --export "$3" >"$2" 2>/dev/null && [[ -s $2 ]]; then status=0; fi
  fi
  rm -rf -- "$home"
  return "$status"
}
# Runs "$@", a command of apt or dpkg, and keeps what it said in apt_said. While another program holds
# their locks, it waits: a server that just started installs its own updates, and both give up at once.
once_free() {
  local until=$((SECONDS + 900)) told='' status
  while true; do
    status=0
    apt_said=$(LC_ALL=C "$@" </dev/null 2>&1) || status=$?
    ((status)) || return 0
    [[ $apt_said == *'Could not get lock'* || $apt_said == *'lock was locked by another process'* ]] && ((SECONDS < until)) || return "$status"
    [[ -n $told ]] || tell "$mute$dot" 'Another program installs packages on this server, often its own updates. Waiting until it is done.'
    told=yes
    sleep "${lock_pause:-3}"
  done
}
# Refreshes the package lists with the options $@.
refresh_packages() { once_free apt-get update -qq "$@"; }
# The same for a step that needs them, with what apt said when it fails.
update_packages() {
  local status=0
  refresh_packages || status=$?
  ((!status)) || printf '%s\n' "$apt_said" >&2
  return "$status"
}
# Installs with the options and the packages $@, once no other program holds apt's locks.
install_packages() { apt-get install -y -o DPkg::Lock::Timeout=900 --no-install-recommends "$@" </dev/null; }
# Finishes what a run that was cut left half installed. dpkg cannot when a package was unpacked before
# what it depends on: apt brings the rest then, and takes nothing away.
finish_packages() { once_free dpkg --configure -a || { update_packages && install_packages --fix-broken --no-remove; }; }
# Refuses the Docker repository files that are already in $1, apt's directory: they are someone's.
refuse_docker_repository() {
  local path sources=$1/sources.list.d/shipkeep-docker.sources keyring=$1/keyrings/shipkeep-docker.gpg
  for path in "$sources" "$keyring" "$1/keyrings/shipkeep-docker.asc"; do
    [[ ! -e $path && ! -L $path ]] || fail "Docker repository file already exists: $path. Reconcile $sources and $keyring (and any legacy $1/keyrings/shipkeep-docker.asc); if confirmed left before package application, remove them and run this installer again. If package application may have started, keep them and repair the package state before retrying."
  done
}
install_docker_packages() (
  # shellcheck disable=SC2034
  local apt_dir=$1 work path index draft_keyring draft_sources keep_repository=0
  local -a draft_paths=()
  local sources=$apt_dir/sources.list.d/shipkeep-docker.sources keyring=$apt_dir/keyrings/shipkeep-docker.gpg
  local -a repository_paths=("$keyring" "$sources")
  refuse_docker_repository "$apt_dir"
  update_packages
  install_packages ca-certificates curl gnupg
  work=$(mktemp -d /tmp/shipkeep-docker.XXXXXX)
  trap '
    if (( ! keep_repository )); then
      for index in "${!draft_paths[@]}"; do
        path=${repository_paths[index]}
        if [[ ! -L $path && $path -ef ${draft_paths[index]} ]]; then
          rm -f -- "$path"
        fi
      done
    fi
    rm -f -- "${draft_paths[@]}"
    rm -rf -- "$work"
  ' EXIT
  trap 'exit 129' HUP
  trap 'exit 143' TERM
  printf 'Docker signing-key workspace: %s\n' "$work" >&2
  curl --fail --silent --show-error --proto '=https' --max-time 60 https://download.docker.com/linux/ubuntu/gpg -o "$work/docker.asc"
  single_signing_key "$work/docker.asc" "$work/docker.gpg" 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 || fail 'Docker signing key mismatch.'
  install -d -m 0755 "$apt_dir/keyrings"
  # Stage each file in its destination directory so linking cannot replace an existing path.
  draft_keyring=$(mktemp "$apt_dir/keyrings/.shipkeep-docker.XXXXXX")
  draft_paths+=("$draft_keyring")
  install -m 0644 "$work/docker.gpg" "$draft_keyring"
  draft_sources=$(mktemp "$apt_dir/sources.list.d/.shipkeep-docker.XXXXXX")
  draft_paths+=("$draft_sources")
  cat >"$draft_sources" <<REPO
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: noble
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: $keyring
REPO
  chmod 0644 "$draft_sources"
  ln -T -- "$draft_keyring" "$keyring" || fail "Cannot create Docker repository file: $keyring"
  ln -T -- "$draft_sources" "$sources" || fail "Cannot create Docker repository file: $sources"
  update_packages
  install_packages --download-only docker-ce docker-ce-cli containerd.io
  # Keep the update source once package application can leave Docker installed.
  # shellcheck disable=SC2034
  keep_repository=1
  install_packages --no-download docker-ce docker-ce-cli containerd.io
)
# The egress proxy of the Docker daemon (ADR 0023). Its address is fixed: the agent checks it
# (agent/internal/actions EgressProxy) and the proxy listens there (agent/internal/egress).
egress_proxy=http://127.0.0.1:7480
# True when $1 is an IPv6 loopback address in any of its written forms (::1, 0:0:0:0:0:0:0:1, ...).
ipv6_loopback() {
  local address=${1,,} group
  local -a left right groups
  [[ $address == *:* && $address =~ ^[0:]*1$ ]] || return 1
  if [[ $address == *::* ]]; then
    [[ ${address#*::} != *::* ]] || return 1
    IFS=: read -r -a left <<<"${address%%::*}"
    IFS=: read -r -a right <<<"${address#*::}"
    ((${#left[@]} + ${#right[@]} <= 7)) || return 1
    groups=("${left[@]}" "${right[@]}")
  else
    IFS=: read -r -a groups <<<"$address"
    ((${#groups[@]} == 8)) || return 1
  fi
  for group in "${groups[@]}"; do
    [[ $group =~ ^[0-9a-f]{1,4}$ ]] || return 1
  done
}
# Prints the loopback name servers of the resolv.conf $1, one per line and normalized: an IPv4
# address in 127.0.0.0/8, or ::1. The Docker daemon resolves names through them, so the guard
# lets it reach them on port 53. A comment after the address is ignored, as Docker does; any
# other line is ignored.
loopback_nameservers() {
  local line keyword address rest
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%%[#;]*}
    read -r keyword address rest <<<"$line" || true
    [[ $keyword == nameserver && -n $address && -z $rest ]] || continue
    if [[ $address =~ ^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
      ((10#${BASH_REMATCH[1]} <= 255 && 10#${BASH_REMATCH[2]} <= 255 && 10#${BASH_REMATCH[3]} <= 255)) || continue
      printf '127.%d.%d.%d\n' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))"
    elif ipv6_loopback "$address"; then
      printf '::1\n'
    fi
  done <"$1"
}
# Prints the name servers of the resolv.conf $1, one per line: the IPv4 and IPv6 addresses
# slirp4netns forwards a build's names to (ADR 0030). Any other line is ignored.
resolv_nameservers() {
  local line keyword address rest
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%%[#;]*}
    read -r keyword address rest <<<"$line" || true
    [[ $keyword == nameserver && -n $address && -z $rest ]] || continue
    if [[ $address =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
      ((10#${BASH_REMATCH[1]} <= 255 && 10#${BASH_REMATCH[2]} <= 255 && 10#${BASH_REMATCH[3]} <= 255 && 10#${BASH_REMATCH[4]} <= 255)) || continue
      printf '%d.%d.%d.%d\n' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))" "$((10#${BASH_REMATCH[4]}))"
    elif [[ $address =~ ^[0-9A-Fa-f:.]{2,45}$ && $address == *:* ]]; then
      printf '%s\n' "${address,,}"
    fi
  done <"$1"
}
# What a build never reaches (ADR 0030): the egress proxy's ranges (agent/internal/egress), which
# a test compares with these, and IPv4-mapped addresses.
build_blocked_ipv4='0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4'
build_blocked_ipv6='::/128, ::1/128, ::ffff:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, 2001::/23, 2001:db8::/32, 2002::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8'
# Prints the nftables guard of ADR 0023 for the cgroup $1 of shipkeep.slice, which holds the
# Docker daemon: its new connections to loopback are rejected, except to the egress proxy and to
# the name servers read on standard input, port 53. It fails for a cgroup that is not the slice's.
# With the user id $2 of shipkeep-build, the builder's new connections (ADR 0030) reach public
# addresses only, on any port: never loopback, private, shared or link-local ranges, nor the
# server's own addresses but on port 443, where its Caddy serves what the internet sees (on a
# single machine, the control plane's registry), and the name servers $3… on port 53.
egress_guard() {
  local cgroup=$1 build=${2:-} level server family
  [[ $cgroup =~ ^(/[A-Za-z0-9@._:-]+)*/shipkeep\.slice$ ]] || return 1
  [[ -z $build || $build =~ ^[1-9][0-9]{0,9}$ ]] || return 1
  shift $(($# < 2 ? $# : 2))
  for server; do
    [[ $server =~ ^[0-9a-f.:]{2,45}$ ]] || return 1
  done
  level=${cgroup//[^\/]/}
  printf 'destroy table inet shipkeep_egress\n'
  printf 'table inet shipkeep_egress {\n'
  printf '  chain output {\n'
  printf '    type filter hook output priority filter; policy accept;\n'
  printf '    socket cgroupv2 level %d "%s" ct state new jump docker\n' "${#level}" "${cgroup#/}"
  [[ -z $build ]] || printf '    meta skuid %d ct state new jump build\n' "$build"
  printf '  }\n'
  printf '  chain docker {\n'
  printf '    ip daddr 127.0.0.1 tcp dport 7480 return\n'
  while read -r server; do
    family=ip
    [[ $server == ::1 ]] && family=ip6
    # The original destination: a resolver may be reached through a DNAT to another port, as
    # Docker's embedded resolver (127.0.0.11) is inside a container.
    printf '    meta l4proto { tcp, udp } ct original %s daddr %s ct original proto-dst 53 return\n' "$family" "$server"
  done
  printf '    ip daddr 127.0.0.0/8 reject\n'
  printf '    ip6 daddr ::1 reject\n'
  printf '  }\n'
  if [[ -n $build ]]; then
    printf '  chain build {\n'
    for server; do
      family=ip
      [[ $server == *:* ]] && family=ip6
      printf '    meta l4proto { tcp, udp } ct original %s daddr %s ct original proto-dst 53 return\n' "$family" "$server"
    done
    printf '    fib daddr type local tcp dport 443 return\n'
    printf '    fib daddr type local reject\n'
    printf '    ip daddr { %s } reject\n' "$build_blocked_ipv4"
    printf '    ip6 daddr { %s } reject\n' "$build_blocked_ipv6"
    printf '  }\n'
  fi
  printf '}\n'
}
# Prints the first subordinate id after every range of the subuid and subgid files $@, at least
# 100000: the builder's 65536 ids never overlap another account's (Ubuntu's cloud images give
# 100000 to 165535 to ubuntu).
subordinate_start() {
  local file name start count end=100000
  for file; do
    [[ -f $file ]] || continue
    while IFS=: read -r name start count || [[ -n $name ]]; do
      [[ $start =~ ^[0-9]{1,10}$ && $count =~ ^[0-9]{1,10}$ ]] || continue
      if ((10#$start + 10#$count > end)); then end=$((10#$start + 10#$count)); fi
    done <"$file"
  done
  printf '%d\n' "$end"
}
# BuildKit builds applications from their repository (ADR 0030): the release this script pins,
# downloaded from GitHub and checked against these digests before any of it is kept. Only
# buildkitd and its runc are installed.
buildkit_version=v0.35.1
buildkit_amd64_sha256=b248c2b91698aafef11818fe8b681dc5e341581f7d5676709ff45ca1f29b0408
buildkit_arm64_sha256=46c7d1799250bd8b31266ed718715ab9d3464bad0455d5bfbe48e2eeb92ca965
# The builder's BuildKit configuration: one rootless OCI worker whose cache stays within 70 % of the
# builds' own filesystem (#548) and leaves a fifth of it free.
buildkitd_config() {
  cat <<'CONFIG'
root = "/var/lib/shipkeep-build/buildkit"
[log]
  format = "json"
[grpc]
  address = ["unix:///run/shipkeep-build/buildkitd.sock"]
[worker.oci]
  enabled = true
  rootless = true
  gc = true
  # Of the builds' own filesystem (#548): the cache may fill most of it, and a build the rest.
  maxUsedSpace = "70%"
  minFreeSpace = "20%"
[worker.containerd]
  enabled = false
# Frontends a build may run (#544): BuildKit's own Dockerfile frontend, the official one a
# Dockerfile may name with `# syntax=docker/dockerfile:…`, and Railpack's, which the agent pins.
# Any other `# syntax=` refuses the build.
[frontend."dockerfile.v0"]
  enabled = true
[frontend."gateway.v0"]
  enabled = true
  allowedRepositories = ["docker.io/docker/dockerfile", "ghcr.io/railwayapp/railpack-frontend"]
CONFIG
}
# The builds' slice: half the memory at most, a lower CPU weight than the applications.
builder_slice_unit() {
  cat <<'UNIT'
[Unit]
Description=Shipkeep builds
[Slice]
MemoryMax=50%
CPUWeight=50
UNIT
}
# The builder (ADR 0030): rootlesskit starts buildkitd in a user namespace of shipkeep-build,
# which is in no group that reaches Docker, with slirp4netns for its network and the host's
# loopback out of reach. It loads the egress guard, and its build rule, before it starts. Its
# socket is for the group shipkeep-build, which the agent's account is in.
builder_unit() {
  cat <<'UNIT'
[Unit]
Description=Shipkeep builder, rootless BuildKit
After=network-online.target shipkeep.slice
Wants=network-online.target
Requires=shipkeep.slice
# Its state lives on the builds' own filesystem (#548): never on the disk the applications use.
RequiresMountsFor=/var/lib/shipkeep-build
[Service]
User=shipkeep-build
Group=shipkeep-build
Slice=shipkeep-build.slice
Delegate=yes
Environment=XDG_RUNTIME_DIR=/run/shipkeep-build PATH=/usr/local/libexec/shipkeep-build:/usr/sbin:/usr/bin:/sbin:/bin
RuntimeDirectory=shipkeep-build
RuntimeDirectoryMode=0750
ExecStartPre=+/usr/sbin/nft --file /etc/shipkeep-egress.nft
# RequiresMountsFor orders the mount; this refuses to start on the bare directory under it.
ExecStartPre=/usr/bin/mountpoint -q /var/lib/shipkeep-build
ExecStart=/usr/bin/rootlesskit --net=slirp4netns --disable-host-loopback --copy-up=/etc --state-dir=/run/shipkeep-build/rootlesskit /usr/local/libexec/shipkeep-build/buildkitd --config /etc/shipkeep-build/buildkitd.toml
Restart=always
RestartSec=5
# A build is the first the kernel kills, before the applications and the control plane.
OOMScoreAdjust=1000
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
}
# Fails when the daemon.json $1 sets a proxy: Docker applies it before its environment, so the
# egress proxy would be bypassed.
daemon_json_without_proxies() {
  [[ ! -e $1 ]] || ! grep -Eq '"(proxies|http-proxy|https-proxy|no-proxy)"' "$1"
}
# True when the daemon's GET /info answer, on standard input, reports exactly the egress proxy for
# both schemes and no exception.
egress_proxies_applied() {
  local info
  info=$(cat)
  [[ $info == *"\"HttpProxy\":\"$egress_proxy\""* && $info == *"\"HttpsProxy\":\"$egress_proxy\""* && $info == *'"NoProxy":""'* ]]
}
# Checks that the Docker daemon can be put behind the egress proxy (ADR 0023). Nothing on the
# system changes but the nftables package.
prepare_egress() {
  daemon_json_without_proxies /etc/docker/daemon.json || fail 'Remove the proxy settings (proxies, http-proxy, https-proxy, no-proxy) from /etc/docker/daemon.json: Docker would apply them instead of the egress proxy.'
  command -v nft >/dev/null || install_packages nftables
  [[ -f /etc/nftables.conf ]] || fail 'nftables has no /etc/nftables.conf; reinstall the nftables package.'
}
# The firewall mark Docker accepts on a server (ADR 0034): the agent's table sets it on the
# connections between environments that it lets through, which Docker would drop otherwise.
accept_mark=0x1000000/0x1000000
# Docker's configuration file, where the mark is set; the agent reads it there too.
docker_config=/etc/docker/daemon.json
# Writes to $1/daemon.json Docker's configuration with bridge-accept-fwmark set to the mark, every
# other byte kept, and checks that this Docker takes it. $1 holds the verified agent binary,
# $1/agent, which merges the file. Nothing on the system changes.
docker_config_with_mark() {
  local mode dir=${docker_config%/*}
  # The agent, which is not root, reads the file to check the mark before it creates a network: it
  # must reach it through its directory, then read it.
  if [[ -d $dir ]]; then
    mode=$(stat -L -c %a "$dir")
    ((8#$mode & 8#001)) || fail "$dir is not searchable by everyone (mode $mode), and the agent reads $docker_config in it to check the private network's mark: make it 0755, then run this command again."
  fi
  if [[ -e $docker_config || -L $docker_config ]]; then
    [[ -f $docker_config && ! -L $docker_config ]] || fail "$docker_config is not a regular file; make it one, then run this command again."
    mode=$(stat -c %a "$docker_config")
    ((8#$mode & 8#004)) || fail "$docker_config is not readable by everyone (mode $mode), and the agent reads it to check the private network's mark: make it 0644, then run this command again."
  fi
  "$1/agent" docker-accept-mark "$docker_config" >"$1/daemon.json" || fail "The private network needs bridge-accept-fwmark set to $accept_mark in $docker_config, and the installer cannot add it (see above). Fix the file, then run this command again."
  dockerd --validate --config-file "$1/daemon.json" >/dev/null || fail "Docker refuses $docker_config with bridge-accept-fwmark (see above): the private network needs Docker Engine 29 or later. Upgrade Docker, then run this command again."
  # The mark lets packets through Docker's own forwarding rules, which Shipkeep relies on: a Docker
  # that writes none would never show it accepted, after every change was made.
  docker_firewall_rules | firewall_managed_in || fail "Docker writes no firewall rules here (\"iptables\": false in $docker_config, or --iptables=false in its unit?), and Shipkeep relies on them. Remove that setting, restart Docker, then run this command again."
}
# Puts Docker's configuration with the mark in place, in one rename and with the mode and owner of
# the file it replaces. Docker applies it when it restarts, in install_egress. $1 as above.
install_docker_config() {
  local mode=644 owner group
  owner=$(id -u) group=$(id -g)
  docker_config_with_mark "$1"
  if [[ -f $docker_config ]]; then
    cmp -s "$1/daemon.json" "$docker_config" && return 0
    read -r mode owner group < <(stat -c '%a %u %g' "$docker_config")
  fi
  [[ -d ${docker_config%/*} ]] || install -d -m 0755 "${docker_config%/*}"
  install -m "$mode" -o "$owner" -g "$group" "$1/daemon.json" "${docker_config%/*}/.daemon.json.shipkeep"
  mv -fT "${docker_config%/*}/.daemon.json.shipkeep" "$docker_config"
  printf '%s now sets bridge-accept-fwmark to %s, for the private network (ADR 0034).\n' "$docker_config" "$accept_mark"
}
# Docker's forwarding rules: its DOCKER-FORWARD chain under iptables, its docker-bridges table under
# nftables. Neither when Docker writes no firewall rules ("iptables": false).
docker_firewall_rules() {
  iptables -w -S DOCKER-FORWARD 2>/dev/null || true
  nft list table ip docker-bridges 2>/dev/null || true
}
# True when the rules on standard input, from docker_firewall_rules, show that Docker writes its
# firewall rules. It reads everything, so that the command writing never fails on a closed pipe.
firewall_managed_in() {
  local line found=1
  while IFS= read -r line; do
    if [[ $line == '-N DOCKER-FORWARD' || $line == 'table ip docker-bridges {' ]]; then found=0; fi
  done
  return "$found"
}
# True when the forwarding rules on standard input, from docker_firewall_rules, hold the rule that
# bridge-accept-fwmark adds for the mark. It reads everything, as above.
mark_accepted_in() {
  local line found=1
  while IFS= read -r line; do
    if [[ $line == "-A DOCKER-FORWARD -m mark --mark $accept_mark -j ACCEPT" ||
      $line =~ ^[[:space:]]*meta\ mark\ \&\ 0x01000000\ ==\ 0x01000000\ (counter\ packets\ [0-9]+\ bytes\ [0-9]+\ )?accept\ comment\ \"ALLOW\ FW\ MARK\"$ ]]; then
      found=0
    fi
  done
  return "$found"
}
# True when the running Docker daemon accepts the mark, with its iptables or its nftables rules.
docker_accepts_mark() {
  docker_firewall_rules | mark_accepted_in
}
# The share of the machine kept for the control plane and the system on a single machine (ADR 0021),
# and the smallest machine that leaves room for an application beside it.
reserved_cpu_millis=500
reserved_memory_bytes=1073741824
minimum_cpus=2
minimum_memory_bytes=3221225472
# True when the mounts file $1 has cgroup v2 on /sys/fs/cgroup with memory_recursiveprot: without
# it, MemoryLow stops at a slice and never reaches the container scopes below it (ADR 0021).
cgroup2_recursiveprot() {
  local target type options rest
  while read -r _ target type options rest; do
    [[ $target == /sys/fs/cgroup && $type == cgroup2 ]] || continue
    [[ ,$options, == *,memory_recursiveprot,* ]] && return 0
  done <"$1"
  return 1
}
# Prints the machine's memory in bytes, from the meminfo file $1.
memory_total_bytes() {
  local key value unit
  while read -r key value unit; do
    if [[ $key == MemTotal: && $value =~ ^[0-9]{1,15}$ && $unit == kB ]]; then
      printf '%d\n' "$((10#$value * 1024))"
      return 0
    fi
  done <"$1"
  return 1
}
# True when $1 is the control plane's HTTP address on this machine: 127.0.0.1 and a port.
valid_local_control_plane() {
  [[ $1 =~ ^127\.0\.0\.1:([0-9]{1,5})$ ]] && ((10#${BASH_REMATCH[1]} > 0 && 10#${BASH_REMATCH[1]} <= 65535))
}
# The agent's unit (ADR 0028). systemd restarts the agent whatever happens (no start limit), and
# waits for its READY=1: at once on a normal start, after the control plane's welcome for a new
# binary. Before each start the upgrade guard, from the root-owned copy of the agent that an
# upgrade never replaces, counts a new binary's starts and puts the previous one back after three.
agent_unit() {
  local caddy=' shipkeep-caddy.service'
  local capabilities=$'# For the private network: CAP_NET_ADMIN for the WireGuard interface of the agent and its\n# firewall table (ADR 0033), CAP_NET_BIND_SERVICE for the internal DNS on port 53 of each\n# environment\'s gateway (ADR 0034). Caddy owns the ports 80 and 443.\nAmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE'
  # A control plane machine runs no Caddy of its own: the control plane's Caddy serves it. It joins
  # the private network later (ADR 0033), so it has no capability yet.
  if [[ ${1:-} == control-plane-only ]]; then
    caddy=''
    capabilities=$'# No capabilities: a control plane machine joins the private network later (ADR 0033).\nCapabilityBoundingSet='
  fi
  # The units of a server as the installers wrote them before the private network, and before its
  # internal DNS: --migrate knows them.
  [[ ${1:-} != before-mesh ]] || capabilities=$'# No capabilities: Caddy owns the ports, and WireGuard adds what it needs with M4.1.\nCapabilityBoundingSet='
  [[ ${1:-} != before-dns ]] || capabilities=$'# CAP_NET_ADMIN alone, for the private network (ADR 0033): the WireGuard interface of the\n# agent and its firewall table. Caddy owns the ports.\nAmbientCapabilities=CAP_NET_ADMIN\nCapabilityBoundingSet=CAP_NET_ADMIN'
  cat <<UNIT
[Unit]
Description=Shipkeep node agent
After=network-online.target docker.service$caddy systemd-tmpfiles-setup.service
Wants=network-online.target$caddy
Requires=docker.service
StartLimitIntervalSec=0
[Service]
Type=notify
NotifyAccess=main
User=shipkeep
Group=shipkeep
SupplementaryGroups=docker
ExecStartPre=/usr/local/libexec/shipkeep-egress upgrade-guard --config /etc/shipkeep/agent.yaml
ExecStart=/var/lib/shipkeep/bin/shipkeep-agent --config /etc/shipkeep/agent.yaml
TimeoutStartSec=360
Restart=always
RestartSec=5
$capabilities
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/etc/shipkeep /var/lib/shipkeep /run/shipkeep -/var/lib/shipkeep-build/exports
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
}
# The agent's unit as the installers of 0.1.0-alpha.1 to 0.1.0-alpha.3 wrote it: no upgrade guard,
# and no wait for a READY the agents of then never send. --migrate recognizes it (#490).
legacy_agent_unit() {
  cat <<'UNIT'
[Unit]
Description=Shipkeep node agent
After=network-online.target docker.service shipkeep-caddy.service systemd-tmpfiles-setup.service
Wants=network-online.target shipkeep-caddy.service
Requires=docker.service
[Service]
User=shipkeep
Group=shipkeep
SupplementaryGroups=docker
ExecStart=/var/lib/shipkeep/bin/shipkeep-agent --config /etc/shipkeep/agent.yaml
Restart=always
RestartSec=5
# No capabilities: Caddy owns the ports, and WireGuard adds what it needs with M4.1.
CapabilityBoundingSet=
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/etc/shipkeep /var/lib/shipkeep /run/shipkeep
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
}
# The private network between servers (ADR 0033) listens on this UDP port, on every server.
mesh_port=51820
# Says what the private network needs from the network around the server, which the installer
# cannot open: a cloud firewall or a router.
mesh_note() {
  note "The private network between servers uses UDP $mesh_port: if this server has a public address, let UDP $mesh_port in from your other servers."
}
# Prints which installer wrote the server agent's unit $1: legacy (0.1.0-alpha.3 or earlier) or
# current. Any other text fails: a unit changed by hand is reconciled by hand, never overwritten.
agent_unit_layout() {
  local unit
  [[ -f $1 && ! -L $1 ]] || return 1
  unit=$(<"$1")
  if [[ $unit == "$(legacy_agent_unit)" ]]; then
    printf 'legacy\n'
  elif [[ $unit == "$(agent_unit)" || $unit == "$(agent_unit before-dns)" || $unit == "$(agent_unit before-mesh)" || $unit == "$(agent_unit before-mesh | sed 's| -/var/lib/shipkeep-build/exports$||')" ]]; then
    # The units of before the internal DNS (ADR 0034), the private network (ADR 0033) and the
    # builds' filesystem (#548) are rewritten like the current one.
    printf 'current\n'
  else
    return 1
  fi
}
# True when the agent configuration $1 is the one this installer writes for a server of the
# control plane at the gateway address $2, with the CA fingerprint $3: not another control plane's,
# and not a control plane machine's, which connects over loopback and has a role.
server_config_of() {
  [[ -f $1 && ! -L $1 ]] && grep -qxF "  address: '$2'" "$1" && grep -qxF "  ca_fingerprint: '$3'" "$1" &&
    ! grep -Eq '^[[:space:]]*(connect|role):' "$1"
}
# Prints the agent's configuration this installer writes, from the options: a server's, a single
# machine's (ADR 0021) or a control plane machine's (ADR 0028).
agent_config() {
  cat <<CONFIG
control_plane:
  address: '$control_plane'
  ca_fingerprint: '$fingerprint'
  join_token_file: /etc/shipkeep/join-token
CONFIG
  if [[ -n $local_control_plane ]]; then
    # ADR 0021: the agent connects over loopback and still verifies the public name, keeps the
    # control plane's route in this node's Caddy, reports the reservation, and puts applications in
    # their slice, first in the kernel's kill order.
    cat <<CONFIG
  connect: '127.0.0.1:${control_plane##*:}'
  route:
    host: '${control_plane%:*}'
    upstream: '$local_control_plane'
node:
  role: control-plane
  reservation:
    cpu_millis: $reserved_cpu_millis
    memory_bytes: $reserved_memory_bytes
docker:
  workloads_slice: shipkeep-workloads.slice
  workloads_oom_score_adj: 1000
CONFIG
  elif [[ -n $control_plane_only ]]; then
    # ADR 0028: the agent of the control plane's own machine connects over loopback and still
    # verifies the public name. Its role keeps applications off this machine.
    cat <<CONFIG
  connect: '127.0.0.1:${control_plane##*:}'
node:
  role: control-plane-only
CONFIG
  fi
}
# True when the agent configuration $1 is, to the byte, the one this installer writes for the single
# machine of these options (#569): what an earlier one wrote differently is reconciled by hand.
single_config_of() {
  [[ -n $local_control_plane && -f $1 && ! -L $1 && $(<"$1") == "$(agent_config)" ]]
}
# True when the Docker daemon already runs in the slice with cgroup $1, behind the egress proxy and
# its guard (ADR 0023): restarting it would change nothing.
docker_guarded() {
  [[ $(systemctl show --property ControlGroup --value docker.service) == "$1/docker.service" ]] &&
    nft list table inet shipkeep_egress >/dev/null 2>&1 &&
    curl --fail --silent --unix-socket /var/run/docker.sock http://localhost/v1.47/info | egress_proxies_applied
}
# Prints the unit of Caddy, the edge proxy of a server. Its admin API is a socket that only the
# agent's group reaches.
caddy_unit() {
  cat <<'UNIT'
[Unit]
Description=Shipkeep Caddy edge proxy
After=network-online.target systemd-tmpfiles-setup.service
Wants=network-online.target
[Service]
Type=notify
User=shipkeep-caddy
Group=shipkeep
# A crash can leave the socket behind.
ExecStartPre=-/usr/bin/rm -f /run/shipkeep/caddy-admin.sock
ExecStart=/usr/bin/caddy run --resume --config /etc/shipkeep-caddy.json
Restart=always
RestartSec=5
StateDirectory=shipkeep-caddy
StateDirectoryMode=0700
Environment=XDG_CONFIG_HOME=/var/lib/shipkeep-caddy/config XDG_DATA_HOME=/var/lib/shipkeep-caddy/data
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/run/shipkeep
UMask=0077
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
UNIT
}
# Caddy loads each configuration on a listening socket of its own (SO_REUSEPORT) and closes the
# previous one. Linux resets the connections still waiting on a closed socket unless it may move
# them to another socket of the port (#517): with this, a route change costs none of them. The
# kernels of Ubuntu 24.04 have the setting (5.14 and later).
caddy_sysctl_file=/etc/sysctl.d/60-shipkeep-caddy.conf
caddy_sysctl() {
  printf '%s\n' '# Shipkeep: a Caddy configuration load moves the waiting connections to its new socket (#517).' 'net.ipv4.tcp_migrate_req = 1'
}
# Writes the setting where the system applies it at boot, and applies it now. A kernel that refuses
# it leaves the edge working, with a reset now and then when its configuration changes: a warning.
install_caddy_sysctl() {
  caddy_sysctl >"$caddy_sysctl_file"
  chmod 0644 "$caddy_sysctl_file"
  sysctl -q -p "$caddy_sysctl_file" >/dev/null ||
    printf 'shipkeep-install: %s\n' "The kernel refused $caddy_sysctl_file (see above): a Caddy configuration load may reset a connection now and then." >&2
}
# Prints the slice of the applications on a single machine, whose memory is the machine's $1 bytes
# minus the reservation, and whose CPU weight is below the control plane's (ADR 0021).
workloads_slice_unit() {
  (($1 > reserved_memory_bytes)) || return 1
  printf '[Unit]\nDescription=Shipkeep: the applications of the machine that hosts the control plane\nBefore=slices.target\n'
  printf '[Slice]\nMemoryMax=%d\nCPUWeight=50\n' "$(($1 - reserved_memory_bytes))"
}
# A root-owned copy of the agent binary $1/agent, which runs the egress proxy and the upgrade guard
# (ADR 0023, ADR 0028): the agent's directory is private to its account, and that account must not
# be able to replace the binary the proxy and the guard run.
install_guard() {
  install -d -m 0755 /usr/local/libexec
  install -m 0755 -o root -g root "$1/agent" /usr/local/libexec/shipkeep-egress
}
# Puts the Docker daemon behind the egress proxy and the loopback guard, restarts Docker and checks
# what it applies (ADR 0023), the private network's mark too (ADR 0034, install_docker_config
# before). $1 is a private work directory holding the verified agent binary ($1/agent); the
# account shipkeep-egress exists already.
#
# The guard matches the cgroup of shipkeep.slice, which holds the Docker daemon. The slice starts
# at boot, before nftables, and its cgroup lives as long as it runs: unlike the cgroup of
# docker.service, it exists whether Docker runs or not and does not change when Docker restarts.
# So nftables.service can load the guard in the same transaction as its own ruleset, at start,
# reload and stop, and no flush leaves Docker unguarded.
install_egress() {
  local attempt slice build
  install_guard "$1"
  cat > /etc/systemd/system/shipkeep-egress.service <<'UNIT'
[Unit]
Description=Shipkeep egress proxy of the Docker daemon
After=network-online.target
Wants=network-online.target
[Service]
User=shipkeep-egress
Group=shipkeep-egress
ExecStart=/usr/local/libexec/shipkeep-egress egress
Restart=always
RestartSec=5
CapabilityBoundingSet=
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
  cat > /etc/systemd/system/shipkeep.slice <<'UNIT'
[Unit]
Description=Shipkeep: the Docker daemon, behind the egress guard
DefaultDependencies=no
Before=slices.target nftables.service docker.service
[Install]
WantedBy=sysinit.target
UNIT
  # On a single machine it also holds the control plane's and the applications' slices, and protects
  # the reservation: memory protection reaches a cgroup only through protected ancestors (ADR 0021).
  if [[ -n $local_control_plane ]]; then
    printf '[Slice]\nMemoryLow=%d\n' "$reserved_memory_bytes" >>/etc/systemd/system/shipkeep.slice
  fi
  chmod 0644 /etc/systemd/system/shipkeep-egress.service /etc/systemd/system/shipkeep.slice
  systemctl daemon-reload
  systemctl enable --now shipkeep.slice
  slice=$(systemctl show --property ControlGroup --value shipkeep.slice)
  build=$(id -u shipkeep-build) || fail 'The builder account is missing.'
  # shellcheck disable=SC2046 # one argument per name server
  loopback_nameservers /etc/resolv.conf | egress_guard "$slice" "$build" $(resolv_nameservers /etc/resolv.conf) >"$1/egress.nft" || fail 'shipkeep.slice has no cgroup.'
  nft --check --file "$1/egress.nft" || fail 'nftables cannot load the egress guard of the Docker daemon.'
  install -m 0644 "$1/egress.nft" /etc/shipkeep-egress.nft
  # nftables.service applies the operator's ruleset and the guard in one transaction.
  printf 'include "/etc/nftables.conf"\ninclude "/etc/shipkeep-egress.nft"\n' >"$1/nftables.nft"
  printf 'flush ruleset\ninclude "/etc/shipkeep-egress.nft"\n' >"$1/nftables-stop.nft"
  install -m 0644 "$1/nftables.nft" /etc/shipkeep-nftables.nft
  install -m 0644 "$1/nftables-stop.nft" /etc/shipkeep-nftables-stop.nft
  install -d -m 0755 /etc/systemd/system/docker.service.d /etc/systemd/system/nftables.service.d
  cat > /etc/systemd/system/nftables.service.d/shipkeep-egress.conf <<'UNIT'
[Unit]
Requires=shipkeep.slice
After=shipkeep.slice
[Service]
ExecStart=
ExecStart=/usr/sbin/nft --file /etc/shipkeep-nftables.nft
ExecReload=
ExecReload=/usr/sbin/nft --file /etc/shipkeep-nftables.nft
ExecStop=
ExecStop=/usr/sbin/nft --file /etc/shipkeep-nftables-stop.nft
UNIT
  # Docker runs in the slice. It loads the guard before dockerd starts, for a server whose
  # nftables.service is not enabled (Ubuntu's default).
  cat > /etc/systemd/system/docker.service.d/shipkeep-egress.conf <<UNIT
[Unit]
Requires=shipkeep.slice
After=shipkeep.slice shipkeep-egress.service
Wants=shipkeep-egress.service
[Service]
Slice=shipkeep.slice
Environment=HTTP_PROXY=$egress_proxy HTTPS_PROXY=$egress_proxy NO_PROXY= http_proxy=$egress_proxy https_proxy=$egress_proxy no_proxy=
ExecStartPre=/usr/sbin/nft --file /etc/shipkeep-egress.nft
UNIT
  chmod 0644 /etc/systemd/system/{docker,nftables}.service.d/shipkeep-egress.conf
  systemctl daemon-reload
  if systemctl is-active --quiet nftables; then systemctl reload nftables; fi
  systemctl enable --now shipkeep-egress
  # Docker reports its proxy settings whether or not anything listens there: wait for the proxy.
  for attempt in {1..20}; do
    if systemctl is-active --quiet shipkeep-egress && [[ -n $(ss -H -ltn 'src = 127.0.0.1 and sport = :7480') ]]; then break; fi
    ((attempt < 20)) || fail 'The egress proxy did not start; inspect journalctl -u shipkeep-egress.'
    sleep 0.5
  done
  if docker_guarded "$slice" && docker_accepts_mark; then
    # A migration run again: Docker keeps running, with the guard as just written.
    nft --file /etc/shipkeep-egress.nft
  else
    printf "Restarting Docker so that it pulls through the egress proxy and accepts the private network's mark; running containers restart with it.\n"
    # systemd refuses a fourth start within a minute, as on an installation run again right away.
    systemctl reset-failed docker 2>/dev/null || true
    systemctl restart docker
  fi
  [[ $(systemctl show --property ControlGroup --value docker.service) == "$slice/docker.service" ]] || fail 'Docker does not run in shipkeep.slice.'
  nft list table inet shipkeep_egress >/dev/null || fail 'The egress guard of the Docker daemon is not loaded.'
  curl --fail --silent --unix-socket /var/run/docker.sock http://localhost/v1.47/info | egress_proxies_applied || fail 'Docker does not report the egress proxy; check the proxy settings of its other drop-ins (systemctl cat docker).'
  docker_accepts_mark || fail "Docker does not accept the private network's mark although /etc/docker/daemon.json sets it; check how Docker starts (systemctl cat docker) and its firewall (journalctl -u docker)."
}
# Installs Caddy, the edge proxy, from upstream's signed repository: it needs security updates, and
# Ubuntu's universe build (2.6.2) neither guarantees them nor supports the socket mode the agent
# uses. $1 is a private work directory. Its own services stay disabled: shipkeep-caddy runs it.
install_caddy() {
  curl --fail --silent --show-error --proto '=https' --max-time 60 https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o "$1/caddy.asc"
  single_signing_key "$1/caddy.asc" "$1/caddy.gpg" 65760C51EDEA2017CEA2CA15155B6D79CA56EA34 || fail 'Caddy signing key mismatch.' # gitleaks:allow (public signing-key fingerprint)
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$1/caddy.gpg" /etc/apt/keyrings/shipkeep-caddy.gpg
  cat > /etc/apt/sources.list.d/shipkeep-caddy.sources <<REPO
Types: deb
URIs: https://dl.cloudsmith.io/public/caddy/stable/deb/debian
Suites: any-version
Components: main
Signed-By: /etc/apt/keyrings/shipkeep-caddy.gpg
REPO
  chmod 0644 /etc/apt/sources.list.d/shipkeep-caddy.sources
  update_packages
  # Prevent the package's default HTTP listener from starting during installation.
  systemctl mask --runtime caddy.service caddy-api.service
  install_packages caddy
  systemctl disable caddy.service caddy-api.service
  systemctl unmask --runtime caddy.service caddy-api.service
}
# The accounts of a new machine: the agent's, in Docker's group, with its private directories, then
# Caddy's and the egress proxy's, which the control plane's own machine ($1 not empty, ADR 0028) does
# without. prepare_builder makes the builder's. An installation that goes on keeps those it made.
create_accounts() {
  getent group shipkeep >/dev/null || groupadd --system shipkeep
  getent passwd shipkeep >/dev/null ||
    useradd --system --gid shipkeep --groups docker --home-dir /var/lib/shipkeep --no-create-home --shell /usr/sbin/nologin shipkeep
  if [[ -z $1 ]]; then
    getent passwd shipkeep-caddy >/dev/null ||
      useradd --system --gid shipkeep --home-dir /var/lib/shipkeep-caddy --no-create-home --shell /usr/sbin/nologin shipkeep-caddy
    getent passwd shipkeep-egress >/dev/null ||
      useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin shipkeep-egress
  fi
  install -d -m 0700 -o shipkeep -g shipkeep /etc/shipkeep /var/lib/shipkeep /var/lib/shipkeep/bin
}
# Installs the builder, stopped (ADR 0030): its packages, the pinned BuildKit, the shipkeep-build
# account with its subordinate ids, its configuration and its units. The agent's account joins
# its group, for the socket. $1 is a private work directory. A migration runs it again: what is
# there already is kept. start_builder starts it, once the egress guard holds its rule.
prepare_builder() {
  local sha arch start
  case $(uname -m) in
    x86_64) sha=$buildkit_amd64_sha256 arch=amd64 ;;
    aarch64) sha=$buildkit_arm64_sha256 arch=arm64 ;;
    *) fail 'Unsupported architecture.' ;;
  esac
  install_packages rootlesskit slirp4netns uidmap git
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 600 --max-filesize 134217728 \
    "https://github.com/moby/buildkit/releases/download/$buildkit_version/buildkit-$buildkit_version.linux-$arch.tar.gz" -o "$1/buildkit.tar.gz"
  printf '%s  %s\n' "$sha" "$1/buildkit.tar.gz" | sha256sum --check --status || fail 'BuildKit checksum mismatch.'
  install -d -m 0700 "$1/buildkit"
  tar -xzf "$1/buildkit.tar.gz" -C "$1/buildkit" --no-same-owner --no-same-permissions bin/buildkitd bin/buildkit-runc
  install -d -m 0755 /usr/local/libexec/shipkeep-build
  install -m 0755 -o root -g root "$1/buildkit/bin/buildkitd" "$1/buildkit/bin/buildkit-runc" /usr/local/libexec/shipkeep-build/
  getent passwd shipkeep-build >/dev/null ||
    useradd --system --user-group --home-dir /var/lib/shipkeep-build --no-create-home --shell /usr/sbin/nologin shipkeep-build
  start=$(subordinate_start /etc/subuid /etc/subgid)
  grep -q '^shipkeep-build:' /etc/subuid || usermod --add-subuids "$start-$((start + 65535))" shipkeep-build
  grep -q '^shipkeep-build:' /etc/subgid || usermod --add-subgids "$start-$((start + 65535))" shipkeep-build
  usermod --append --groups shipkeep-build shipkeep
  install -d -m 0755 /etc/shipkeep-build
  buildkitd_config >"$1/buildkitd.toml"
  install -m 0644 "$1/buildkitd.toml" /etc/shipkeep-build/buildkitd.toml
  builder_slice_unit >"$1/shipkeep-build.slice"
  builder_unit >"$1/shipkeep-build.service"
  install -m 0644 "$1/shipkeep-build.slice" /etc/systemd/system/shipkeep-build.slice
  install -m 0644 "$1/shipkeep-build.service" /etc/systemd/system/shipkeep-build.service
  systemctl daemon-reload
}
# The builds' filesystem (#548): an ext4 image of a fixed size, loop-mounted where the builder keeps
# its state and the agent its Railpack copies, so that builds never hold more than that. It takes the
# server's disk as builds write, and gives it back as their cache goes; the agent starts no build, and
# stops one, when that disk has no room left for it (agent/internal/builddisk).
build_disk_image=/var/lib/shipkeep-build.img
build_disk_mount=/var/lib/shipkeep-build
# Its size in GiB: $2 when given (5 to 4096), else a fifth of the filesystem of /var/lib, whose size
# in bytes is $1, between 10 and 100 GiB.
build_disk_gib() {
  local gib
  if [[ -n ${2:-} ]]; then
    [[ $2 =~ ^[1-9][0-9]{0,3}$ ]] && (($2 >= 5 && $2 <= 4096)) || return 1
    printf '%s\n' "$2"
    return 0
  fi
  [[ $1 =~ ^[0-9]+$ ]] || return 1
  gib=$(($1 / 5 / 1073741824))
  ((gib >= 10)) || gib=10
  ((gib <= 100)) || gib=100
  printf '%s\n' "$gib"
}
build_disk_unit() {
  cat <<UNIT
[Unit]
Description=Shipkeep builds' filesystem
[Mount]
What=$build_disk_image
Where=$build_disk_mount
Type=ext4
Options=loop,nodev,noatime,discard
[Install]
WantedBy=local-fs.target
UNIT
}
# Sets build_disk_size to the size in GiB of the builds' filesystem this run makes: $1 when given,
# else the default, or what /var/lib can hold beside 5 GiB when that is less, 5 GiB at least. Nothing
# when it makes none: one exists, whatever its size, or the operator mounted one there before the
# first run. Refuses when /var/lib cannot hold it and 5 GiB more. It only reads, so that a refusal
# comes before the first change and leaves the machine as it was.
build_disk_check() {
  local unit available blocks block_size hint='free some space'
  build_disk_size=''
  unit=$(systemd-escape --path --suffix=mount "$build_disk_mount")
  [[ ! -e $build_disk_image ]] || return 0
  [[ -e /etc/systemd/system/$unit ]] || ! mountpoint -q "$build_disk_mount" || return 0
  build_disk_size=$(build_disk_gib "$(df --output=size -B1 /var/lib | tail -n 1)" "$1") || fail 'Cannot read the size of /var/lib.'
  available=$(df --output=avail -B1 /var/lib | tail -n 1)
  [[ $available =~ ^[0-9]+$ ]] || fail 'Cannot read the free space of /var/lib.'
  # An image an interrupted run left is never in use and goes before the new one: its space counts.
  if [[ -f $build_disk_image.new && ! -L $build_disk_image.new ]]; then
    read -r blocks block_size < <(stat -c '%b %B' -- "$build_disk_image.new") && [[ $blocks$block_size =~ ^[0-9]+$ ]] ||
      fail "Cannot read the size of $build_disk_image.new."
    available=$((available + blocks * block_size))
  fi
  if [[ -z $1 ]] && ((available < (build_disk_size + 5) * 1073741824)); then
    build_disk_size=$((available / 1073741824 - 5))
    ((build_disk_size >= 5)) || build_disk_size=5
  fi
  if ((build_disk_size > 5)); then hint+=', or pass a smaller --build-disk (5 GiB at least)'; fi
  ((available >= (build_disk_size + 5) * 1073741824)) ||
    fail "The builds need ${build_disk_size} GiB of their own and 5 GiB to spare on /var/lib: $hint."
}
# Makes the builds' filesystem once, with the builder stopped, and mounts it: of $1 GiB when given,
# else of the default size. An existing one is kept, whatever its size, and so is a filesystem the
# operator mounted there before the first run. What the builder kept before is cache, and goes.
prepare_build_disk() {
  local unit own=''
  unit=$(systemd-escape --path --suffix=mount "$build_disk_mount")
  # Checked again, before anything stops: on a refusal the builder goes on as it was.
  build_disk_check "$1"
  rm -f -- "$build_disk_image.new"
  if [[ ! -e $build_disk_image && ! -e /etc/systemd/system/$unit ]] && mountpoint -q "$build_disk_mount"; then
    own=yes
    printf 'The builds use the filesystem mounted at %s.\n' "$build_disk_mount"
  elif [[ -e $build_disk_image && -n $1 ]]; then
    printf 'The builds filesystem exists already (%s): --build-disk applies to a new one only.\n' "$build_disk_image"
  fi
  systemctl stop shipkeep-build 2>/dev/null || true
  if [[ -n $build_disk_size ]]; then
    if ! mountpoint -q "$build_disk_mount"; then rm -rf -- "$build_disk_mount/buildkit"; fi
    # A file without blocks reads as zeros: formatting writes the journal, 64 MiB for 10 GiB and
    # 512 MiB for 100 GiB, and leaves the inode tables as they are.
    if ! truncate -s "${build_disk_size}G" "$build_disk_image.new" || ! chmod 0600 "$build_disk_image.new" ||
      ! mkfs.ext4 -q -F -m 0 -L shipkeep-build "$build_disk_image.new"; then
      rm -f -- "$build_disk_image.new"
      fail 'Cannot make the builds filesystem.'
    fi
    mv -- "$build_disk_image.new" "$build_disk_image"
  fi
  if [[ -z $own ]]; then
    install -d -m 0755 "$build_disk_mount"
    build_disk_unit >"/etc/systemd/system/$unit"
    chmod 0644 "/etc/systemd/system/$unit"
    systemctl daemon-reload
    systemctl enable --now --quiet "$unit"
  fi
  mountpoint -q "$build_disk_mount" || fail "The builds filesystem did not mount; inspect journalctl -u $unit."
  # Before v0.1.0-beta.15 the image took all of its size at once: what it holds free goes back to the
  # server's disk. On one that never did, both commands change nothing.
  if [[ -z $own ]] && ! { mount -o remount,discard "$build_disk_mount" && fstrim "$build_disk_mount"; }; then
    printf 'The builds filesystem keeps the space it has: this disk does not take it back.\n' >&2
  fi
  chown shipkeep-build:shipkeep-build "$build_disk_mount"
  chmod 0750 "$build_disk_mount"
  install -d -o shipkeep -g shipkeep -m 0700 "$build_disk_mount/exports"
}
# Starts the builder, or restarts it on a migration, and waits for its socket.
start_builder() {
  local attempt
  systemctl enable shipkeep-build
  systemctl restart shipkeep-build
  for attempt in {1..60}; do
    [[ -S /run/shipkeep-build/buildkitd.sock ]] && return 0
    ((attempt < 60)) || fail 'The builder did not start; inspect journalctl -u shipkeep-build.'
    sleep 0.5
  done
}
# What stands between a new server and its installation (#972): found in one pass, before anything
# is installed, then settled with the person at the terminal. Nothing of theirs is stopped, opened or
# accepted without a yes, nothing is ever removed, and without a terminal the list is all there is.
found=()
nothing_done='Nothing was installed.'
at_terminal() { [[ -t 0 && -t 2 ]]; }
# Keeps the printable text of what apt repeats from a repository: it reaches a terminal.
printable() { LC_ALL=C tr -cd '[:print:]\n'; }
# Asks a yes or no question. Anything but yes is no, and the end of the input stops the run.
confirm() {
  local answer=''
  if [[ -n $dressed ]]; then
    still
    tell "$amber?" "$1"
    printf '    [y/N]: ' >&2
  else
    printf '%s [y/N]: ' "$1" >&2
  fi
  if ! IFS= read -r answer; then
    printf '\n' >&2
    fail "Stopped. $nothing_done"
  fi
  [[ ${answer,,} == y || ${answer,,} == yes ]]
}
# Prints the ids of the processes that hold port $2 of $1 (tcp or udp), one a line, or "unknown" for
# a socket that names none; nothing when the port is free. Over UDP every socket counts, a connected
# one included: -l alone shows only listening ones.
port_holders() {
  local sockets
  if [[ $1 == tcp ]]; then
    sockets=$(ss -H -ltnp "sport = :$2") || fail 'Cannot inspect TCP ports.'
  else
    sockets=$(ss -H -uanp "sport = :$2") || fail 'Cannot inspect UDP ports.'
  fi
  [[ -n $sockets ]] || return 0
  { grep -oE 'pid=[0-9]+' <<<"$sockets" || echo pid=unknown; } | cut -d= -f2 | sort -u
}
# Prints the system service whose cgroup file is $1. Fails for anything else: a session, a container,
# a socket systemd holds itself.
service_of() {
  local line
  [[ -r $1 ]] && line=$(<"$1") || return 1
  [[ $line =~ ^0::/system\.slice/([^/]+\.slice/)*([A-Za-z0-9@:._\\-]+\.service)(/.*)?$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[2]}"
}
# Prints the one service that runs every process of $@. Fails when there is none or several, and for a
# service that has to keep running: SSH, the system's own, and Docker, whose containers hold ports too.
service_to_stop() {
  local id name='' next
  for id; do
    next=$(service_of "${proc_dir:-/proc}/$id/cgroup") || return 1
    [[ -z $name || $name == "$next" ]] || return 1
    name=$next
  done
  case $name in '' | -* | ssh.service | sshd.service | ssh@* | sshd@* | docker.service | containerd.service | dbus*.service | systemd-* | shipkeep*) return 1 ;; esac
  printf '%s\n' "$name"
}
# True when every error in $1, what apt said, is a repository whose label changed. apt then waits for a
# yes. Another field, such as the release a repository serves, is for the person to look into.
only_labels_changed() {
  local errors
  errors=$(grep '^E:' <<<"$1") || return 1
  ! grep -qvE "^E: Repository '[^']*' changed its 'Label' value from '" <<<"$errors"
}
# True when a Caddy is here already, from the person or from an earlier run of this installer.
caddy_present() {
  local file service
  for file in /usr/bin/caddy /etc/apt/sources.list.d/shipkeep-caddy.sources /etc/apt/keyrings/shipkeep-caddy.gpg /etc/apt/keyrings/shipkeep-caddy.asc; do
    [[ ! -e $file ]] || return 0
  done
  for service in caddy.service caddy-api.service; do
    if systemctl is-active --quiet "$service" || systemctl is-enabled --quiet "$service" 2>/dev/null; then return 0; fi
  done
  return 1
}
docker_api() { curl --fail --silent --max-time 10 --unix-socket /var/run/docker.sock http://localhost/v1.47/info -o /dev/null; }
# True when this Docker knows the private network's mark (ADR 0034). It answers while stopped too, and
# docker_config_with_mark asks again with the server's own daemon.json.
docker_knows_mark() {
  dockerd --validate --config-file <(printf '{"bridge-accept-fwmark":"%s"}\n' "$accept_mark") >/dev/null 2>&1
}
# True when the processes $@ all belong to services of Shipkeep that an earlier run of this command
# started, which goes on here.
ours() {
  local id service
  [[ -n $reached ]] || return 1
  for id; do
    service=$(service_of "${proc_dir:-/proc}/$id/cgroup") && [[ $service == shipkeep-*.service ]] || return 1
  done
}
# Sets found to what stands in the way, one entry each: its kind, then its subject. It only reads,
# but for the package lists it refreshes, as the installation is about to.
check_server() {
  local entry protocol port holders package message
  local -a ids
  found=()
  if [[ -z $control_plane_only ]]; then
    for entry in 'tcp 80' 'tcp 443' 'udp 443' 'tcp 7480' "udp $mesh_port"; do
      read -r protocol port <<<"$entry"
      holders=$(port_holders "$protocol" "$port") || exit 1
      mapfile -t ids <<<"$holders"
      [[ -z $holders ]] || ours "${ids[@]}" || found+=("port $entry")
    done
    began caddy || ! caddy_present || found+=(caddy)
    message=$( (undressed build_disk_check "$build_disk") 2>&1) || found+=("disk ${message#shipkeep-install: }")
  fi
  if command -v docker >/dev/null; then
    if [[ $reached == docker ]]; then
      : # Its installation stopped halfway: it goes on, then Docker is checked.
    elif systemctl is-active --quiet docker && ! docker_api; then
      found+=(docker)
    elif [[ -z $control_plane_only ]] && ! docker_knows_mark; then
      found+=(docker)
    fi
  else
    for package in docker.io podman-docker containerd runc; do
      message=$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null) || continue
      [[ $message != 'install ok installed' ]] || found+=("package $package")
    done
  fi
  refresh_packages || found+=(packages)
}
entry() { if [[ -n $dressed ]]; then tell "$amber$dot" "$@"; else tell '' "  - $1" "${@:2}"; fi; }
# Says the entry $1 of found: what it is, and what settles it.
describe() {
  local kind subject protocol port sockets=-ltnp label why
  read -r kind subject <<<"$1"
  case $kind in
    port)
      read -r protocol port <<<"$subject"
      label=$port
      [[ $protocol == tcp ]] || { label="$port (UDP)" sockets=-uanp; }
      case $subject in
        'tcp 7480') why='Docker pulls its images through it.' ;;
        "udp $mesh_port") why='The private network between servers needs it.' ;;
        *) why='Visitors reach the applications through it.' ;;
      esac
      entry "Port $label is in use. $why Stop what uses it, or take a server that serves nothing else. To see what it is:" "sudo ss $sockets \"sport = :$port\""
      ;;
    caddy) entry 'Caddy is already installed, and Shipkeep brings its own. Remove it if nothing uses it, or take another server.' ;;
    disk) entry "$subject" ;;
    docker) entry 'Docker is too old, or does not answer. Shipkeep needs Docker Engine 29 or later (https://docs.docker.com/engine/install/ubuntu/).' ;;
    package) entry "The package $subject conflicts with the Docker that Shipkeep installs. Remove it if nothing uses it, or take another server." ;;
    packages)
      entry "Ubuntu's package lists cannot be refreshed. This comes from the package sources already on this server:"
      { grep '^E:' <<<"$apt_said" || printf '%s\n' "$apt_said"; } | printable | cut -c1-300 | sed -n '1,5s/^/      /p'
      ;;
  esac
}
# Stops the service that holds port $2 of $1, if the person agrees. Fails when the port stays in use.
free_port() {
  local holders service undo label=$2
  local -a ids
  [[ $1 == tcp ]] || label="$2 (UDP)"
  holders=$(port_holders "$1" "$2") || exit 1
  # Another answer may have freed it already.
  [[ -n $holders ]] || return 0
  mapfile -t ids <<<"$holders"
  service=$(service_to_stop "${ids[@]}") || return 1
  confirm "Free port $label? It stops $service, now and when the server starts. What it serves goes offline. Its files stay." || return 1
  if [[ $(systemctl is-enabled -- "$service" 2>/dev/null) == enabled ]]; then
    undo='enable --now'
    systemctl disable --now --quiet -- "$service" || return 1
  else
    undo=start
    systemctl stop -- "$service" || return 1
  fi
  # Quoted for the shell it is pasted into: a unit's name can hold a backslash.
  tell "$green$tick" 'Stopped. To bring it back:' "sudo systemctl $undo $(printf %q "$service")"
}
# Settles the entry $1 of found with the person, or fails when they said no or it has no question.
settle() {
  local kind subject protocol port
  read -r kind subject <<<"$1"
  case $kind in
    port)
      read -r protocol port <<<"$subject"
      free_port "$protocol" "$port"
      ;;
    packages)
      only_labels_changed "$apt_said" || return 1
      confirm 'Accept the new name of the package sources above?' || return 1
      refresh_packages --allow-releaseinfo-change-label
      ;;
    *) return 1 ;;
  esac
}
# Returns once nothing stands in the way. The person settles each entry here, or from another
# terminal, and what is left is checked again. Without a terminal it says the list and stops.
prepare_server() {
  local entry left
  [[ -n $dressed ]] || printf 'Checking this server first.\n' >&2
  while true; do
    turn 'Checking this server first'
    check_server
    still
    ((${#found[@]})) || break
    if [[ -n $dressed ]]; then tell "$red$cross" 'This server is not ready' '' "$bold"; else printf '\nThis server is not ready:\n' >&2; fi
    for entry in "${found[@]}"; do describe "$entry" >&2; done
    at_terminal || fail "Fix what is listed above, then run the same command again. $nothing_done"
    printf '\n' >&2
    left=''
    for entry in "${found[@]}"; do settle "$entry" || left=yes; done
    [[ -n $left ]] || continue
    if [[ -n $dressed ]]; then
      tell "$amber?" 'Fix the rest from another terminal.'
      printf '    Then press Enter to check again, or Ctrl+C to stop: ' >&2
    else
      printf 'Fix the rest from another terminal, then press Enter to check again, or Ctrl+C to stop: ' >&2
    fi
    if ! IFS= read -r _; then
      printf '\n' >&2
      fail "Stopped. $nothing_done"
    fi
  done
  tell "$green$tick" 'This server is ready.'
}
# True when port $2 is among $1, the ports of a ufw rule: Anywhere, or numbers and ranges.
rule_covers() {
  local piece
  for piece in ${1//,/ }; do
    [[ $piece != Anywhere ]] || return 0
    ((10#${piece%%:*} > $2 || 10#${piece##*:} < $2)) || return 0
  done
  return 1
}
# Prints which of ports 80 and 443 an active ufw closes to any IPv4 address, from $1, what `ufw status
# verbose` says. The first rule that covers a port decides, as in ufw, and the default policy when none
# does. An IPv6 rule, marked (v6), says nothing of IPv4; a rule for some addresses only is left out.
closed_web_ports() {
  local wanted line verdict default=closed
  grep -qx 'Status: active' <<<"$1" || return 0
  ! grep -q '^Default: allow (incoming)' <<<"$1" || default=open
  for wanted in 80 443; do
    verdict=$default
    while IFS= read -r line; do
      [[ $line =~ ^(Anywhere|[0-9:,]+(/tcp)?)([[:space:]]+\([^\)]*\))?[[:space:]]+(ALLOW|LIMIT|DENY|REJECT)\ IN[[:space:]]+Anywhere[[:space:]]*($|#|\(log) ]] || continue
      rule_covers "${BASH_REMATCH[1]%/tcp}" "$wanted" || continue
      case ${BASH_REMATCH[4]} in ALLOW | LIMIT) verdict=open ;; *) verdict=closed ;; esac
      break
    done <<<"$1"
    [[ $verdict == open ]] || printf '%s\n' "$wanted"
  done
}
# Opens ports 80 and 443 in the server's own firewall, if the person agrees. A no does not stop the
# installation: only visitors are kept out.
open_web_ports() {
  local status names port
  local -a closed
  command -v ufw >/dev/null || return 0
  status=$(LC_ALL=C ufw status verbose 2>/dev/null) || return 0
  mapfile -t closed < <(closed_web_ports "$status")
  ((${#closed[@]})) || return 0
  names="port ${closed[0]}"
  [[ -z ${closed[1]:-} ]] || names='ports 80 and 443'
  if at_terminal && confirm "The firewall of this server (ufw) keeps visitors out: $names closed. Let them in?"; then
    for port in "${closed[@]}"; do ufw allow "$port/tcp" >/dev/null || fail "ufw did not open port $port. $nothing_done"; done
    # A rule above the new one can still close the port, and it is not ours to change.
    status=$(LC_ALL=C ufw status verbose 2>/dev/null) || return 0
    for port in $(closed_web_ports "$status"); do tell "$amber$dot" "Another rule of ufw still closes port $port. To see it:" 'sudo ufw status numbered'; done
    return 0
  fi
  for port in "${closed[@]}"; do tell "$amber$dot" 'Visitors cannot reach this server yet. To let them in:' "sudo ufw allow $port/tcp"; done
}
# Reads the join token without showing it. At the terminal a wrong paste is asked again: by then the
# packages are installed, and a new run would find them in its way.
read_join_token() {
  unset token
  while true; do
    printf 'Join token (input hidden; paste it, then Enter): ' >&2
    IFS= read -r -s -n 44 token || true
    printf '\n' >&2
    [[ ! $token =~ ^[A-Za-z0-9_-]{43}$ ]] || return 0
    if [[ -z $token ]] || ! at_terminal; then fail 'Invalid join token.'; fi
    # What is left of a longer paste is not the next answer.
    while IFS= read -r -s -t 0.2 -n 4096 _; do :; done
    printf 'This is not a join token. Copy it again from Servers, or create another one there: a token lasts 15 minutes.\n' >&2
  done
}
# Says what lets visitors in from outside the server, which the installer can neither see nor open.
web_note() {
  note 'Visitors come in through TCP ports 80 and 443: if your provider has a firewall in front of this server, open both there.'
}
# Adding a server from the panel (ADR 0043). The command holds no secret: --origin is the panel, and
# --pairing "<reference>.<digest>", where the reference lets this server ask to join and the digest
# pins what the panel answers. The terminal shows a code, an administrator types it in the panel, and
# the installation goes on, with the panel following its steps. pairing_dir, which root alone reads,
# keeps the secret of this server and the step it reached until its agent joined.
pairing='' origin='' reached='' again='' installing='' secret='' state='' joined_name='' pairing_lock=''
pairing_dir=/var/lib/shipkeep-pairing
# What the agent keeps once it joined: its key and its certificate.
credentials_file=/var/lib/shipkeep/credentials.json
pairing_steps='docker caddy builds agent'
another_command='Copy another one from Servers, in the panel.'
# True when an earlier run entered the step $1, or finished it.
began() { [[ -n $reached && " ${pairing_steps#*"$1"} " == *" $reached "* ]] || [[ $reached == "$1" ]]; }
finished() { [[ $reached != "$1" ]] && began "$1"; }
# Prints the digest that a command carries for the pins $@: the gateway's address, the fingerprint of
# the CA and the agent's checksums for amd64 and arm64. It is the first half of a SHA-256, in
# base64url; the panel's page computes it too (apps/web/src/app/fleet/install-command.ts).
pins_digest() {
  printf 'shipkeep-pins-1\n%s\n%s\n%s\n%s\n' "$@" | sha256sum | cut -c1-32 | tr a-f A-F | basenc --base16 --decode | basenc --base64url | tr -d '='
}
# Prints the text of the field $2 of $1, a JSON object. No value read this way holds a quote.
json_text() { [[ $1 =~ \"$2\":\"([^\"\\]*)\" ]] && printf '%s\n' "${BASH_REMATCH[1]}"; }
# Sends the JSON object on standard input to the route $1 of the panel, and sets status and answer.
# The body never becomes an argument, which other accounts could read. status is 000 without an answer.
panel() {
  local said
  said=$(curl --silent --proto '=https' --max-time 20 --max-filesize 16384 --header 'Content-Type: application/json' \
    --data-binary @- --write-out '\n%{http_code}' "$origin/api/v1/server-pairings/$1") || said=$'\n000'
  status=${said##*$'\n'} answer=${said%$'\n'*}
}
# Prints what this server says of itself, within the bounds of the panel's schema.
server_facts() {
  local name system memory free total
  name=$(uname -n)
  name=${name//[^A-Za-z0-9._-]/}
  [[ $name =~ ^[A-Za-z0-9] ]] || name=server
  system=${PRETTY_NAME:-Ubuntu}
  system=${system//[^A-Za-z0-9 ._()\/+-]/}
  memory=$(memory_total_bytes /proc/meminfo) || fail 'Cannot read the memory of this machine.'
  read -r free total < <(df --output=avail,size -B1 /var/lib | tail -n 1) || fail 'Cannot read the free space of /var/lib.'
  printf '{"hostname":"%s","system":"%s","architecture":"%s","processors":%d,"memoryBytes":%d,"diskFreeBytes":%d,"diskTotalBytes":%d}\n' \
    "${name:0:253}" "${system:0:64}" "$(uname -m)" "$(nproc)" "$memory" "$free" "$total"
}
# Reads what an earlier run left: the step it reached, whatever its command, and its secret when the
# command is the same one.
load_pairing() {
  [[ -e $pairing_dir || -L $pairing_dir ]] || return 0
  [[ -d $pairing_dir && ! -L $pairing_dir && $(stat -c '%u %a' -- "$pairing_dir") == "$EUID 700" ]] ||
    fail "$pairing_dir is not a directory that root alone reads; reconcile it manually."
  hold_pairing
  if [[ -f $pairing_dir/step ]]; then reached=$(<"$pairing_dir/step"); fi
  [[ -z $reached || " $pairing_steps " == *" $reached "* ]] || fail "$pairing_dir/step names no step of this installer; reconcile it manually."
  if [[ -f $pairing_dir/command && $(<"$pairing_dir/command") == "$pairing" ]]; then secret=$(<"$pairing_dir/secret"); fi
  [[ -z $reached ]] || nothing_done='What is already installed stays as it is.'
}
# Refuses to run beside another run of the command, which comes before anything is read or written. What a run that was killed still has at work, such
# as dpkg, holds the lock too, until it ends.
hold_pairing() {
  exec {pairing_lock}>"$pairing_dir/lock" || fail "Cannot write to $pairing_dir."
  flock --nonblock "$pairing_lock" || fail 'The same command already runs on this server, in another terminal or in what is left of a run that was cut. Wait until it ends.'
}
# Keeps $2 in the file $1 of pairing_dir, private to root, in one rename.
keep() { (umask 077 && printf '%s\n' "$2" >"$pairing_dir/.$1") && mv -fT -- "$pairing_dir/.$1" "$pairing_dir/$1"; }
# Asks the panel what became of this server, and sets state: waiting, confirmed, joined, refused,
# expired, over when the panel does not know the secret, or silent when it gives no such answer.
ask() {
  panel answer <<<"{\"secret\":\"$secret\"}"
  case $status in
    200) state=$(json_text "$answer" state) || state=silent ;;
    409) state=over ;;
    *) state=silent ;;
  esac
  joined_name=$(json_text "$answer" name) || joined_name=''
  [[ $joined_name =~ ^[a-z0-9-]{1,40}$ ]] || joined_name='This server'
}
# Presents this server to the panel, then sets code, and the pins once they match the command.
present() {
  local hash facts
  hash=$(printf '%s' "$secret" | sha256sum | cut -d ' ' -f 1)
  facts=$(server_facts) || exit 1
  panel present <<<"{\"reference\":\"${pairing%.*}\",\"secretHash\":\"$hash\",\"facts\":$facts}"
  case $status in
    200) ;;
    409)
      [[ $answer != *'"pairing_full"'* ]] || fail "Three servers already answered this command. $another_command $nothing_done"
      fail "This command is over: it lasts an hour and adds one server. $another_command $nothing_done"
      ;;
    000) fail "Cannot reach $origin from this server. $nothing_done" ;;
    *) fail "The panel did not take this server (HTTP $status). $nothing_done" ;;
  esac
  code=$(json_text "$answer" code) && [[ $code =~ ^[B-Z]{3}-[B-Z]{3}$ ]] || fail "The panel answered no code. $nothing_done"
  control_plane=$(json_text "$answer" gatewayAddress) || control_plane=''
  fingerprint=$(json_text "$answer" caFingerprint) || fingerprint=''
  answer=$(curl --fail --silent --show-error --proto '=https' --max-time 60 --max-filesize 4096 "$origin/install/manifest.json") || fail "Cannot read the checksums of the agent. $nothing_done"
  amd64=$(json_text "$answer" amd64) || amd64=''
  arm64=$(json_text "$answer" arm64) || arm64=''
  check_pins
  [[ $(pins_digest "$control_plane" "$fingerprint" "$amd64" "$arm64") == "${pairing#*.}" ]] ||
    fail "The panel does not answer what this command was made with: it was upgraded since, or something stands between. $another_command $nothing_done"
  reaches_gateway || fail "This server cannot open a connection to $control_plane, where its agent will connect. Let TCP $(gateway_port) out of this server, or into the panel's machine. $nothing_done"
  keep pins "$control_plane $fingerprint $amd64 $arm64"
}
# True when something answers at the gateway's address. What it says is for the agent to check, with
# the pinned CA: here only a refused, a lost or an unnamed destination counts (curl's 7, 28 and 6).
reaches_gateway() {
  local status=0
  curl --silent --insecure --output /dev/null --connect-timeout 10 --max-time 15 "https://$control_plane/" || status=$?
  [[ $status != 6 && $status != 7 && $status != 28 ]]
}
gateway_port() { printf '%s\n' "${control_plane##*:}"; }
# Shows the code, then waits until an administrator typed it in the panel. A run that was accepted
# already goes on at once. Nothing is installed before.
pair() {
  local code='' since=$SECONDS
  if [[ -n $secret && -f $pairing_dir/pins ]]; then
    ask
    case $state in
      joined) joined ;;
      refused | expired | over) fail "This command is over. $another_command $nothing_done" ;;
      silent) fail "Cannot reach $origin from this server. $nothing_done" ;;
    esac
  elif [[ -n $secret ]]; then
    # The panel may never have seen it: presenting it twice gives the same code.
    state=waiting
  else
    if [[ -z $pairing_lock ]]; then
      install -d -m 0700 -- "$pairing_dir"
      hold_pairing
      # Both runs found nothing when they started, and the other one is over already.
      [[ ! -e $pairing_dir/secret ]] || fail 'Another run of the command started on this server meanwhile. Run the command again: it goes on from there.'
    fi
    rm -f -- "$pairing_dir/command" "$pairing_dir/pins"
    secret=$(head -c 32 /dev/urandom | basenc --base64url | tr -d '=')
    keep secret "$secret"
    keep command "$pairing"
    state=waiting
  fi
  if [[ $state == confirmed ]]; then
    read -r control_plane fingerprint amd64 arm64 <"$pairing_dir/pins" || fail "$pairing_dir/pins cannot be read; $another_command"
    check_pins
    [[ $(pins_digest "$control_plane" "$fingerprint" "$amd64" "$arm64") == "${pairing#*.}" ]] || fail "$pairing_dir/pins is not what this command was made with. $another_command"
    tell "$green$tick" "Going on with the installation of $joined_name."
    return 0
  fi
  present
  show_code
  turn 'Waiting for the code'
  while [[ $state != confirmed ]]; do
    ((SECONDS - since < 4500)) || fail "Nobody answered in the panel. $another_command $nothing_done"
    sleep 3
    ask
    case $state in
      joined) joined ;;
      refused) fail "This server was refused in the panel. $nothing_done" ;;
      expired | over) fail "This command is over: nobody accepted this server within its hour. $another_command $nothing_done" ;;
    esac
  done
  still
  tell "$green$tick" "Accepted as $joined_name. Installing."
}
# Shows code, which the person types in the panel: in a frame at a dressed terminal.
show_code() {
  local title='The code of this server' next='Type it in the panel, on the page this command comes from.' before='' line rest blank inner left side
  [[ -n $reached ]] || before='Nothing is installed before that.'
  if [[ -z $dressed ]]; then
    printf '\n%s:\n\n    %s\n\n%s%s\nWaiting for it. Ctrl+C stops, and the same command goes on from here.\n' "$title" "$code" "$next" "${before:+ $before}" >&2
    return 0
  fi
  inner=$((columns < 54 ? columns - 6 : 48))
  ((inner >= 27)) || inner=27
  side=$mute$bar$plain left=$(((inner - ${#code} - 4) / 2))
  # Never cut once drawn: without the locale of the terminal, bash would cut inside a character.
  printf -v line '%*s' "$inner" ''
  printf -v rest '%*s' "$((inner - ${#title} - 3))" ''
  blank="  $side$line$side" line=${line// /$edge} rest=${rest// /$edge}
  {
    printf '\n  %s%s%s%s %s %s%s%s%s\n' "$mute" "${corners[0]}" "$edge" "$plain" "$title" "$mute" "$rest" "${corners[1]}" "$plain"
    # White on black as a button of the panel is, in the terminal's own colors.
    printf '%s\n  %s%*s%s  %s  %s%*s%s\n%s\n' "$blank" "$side" "$left" '' "$pill" "$code" "$plain" "$((inner - ${#code} - 4 - left))" '' "$side" "$blank"
    printf '  %s%s%s%s%s\n\n' "$mute" "${corners[2]}" "$line" "${corners[3]}" "$plain"
  } >&2
  tell ' ' "$next"
  [[ -z $before ]] || tell ' ' "$before" '' "$mute"
  tell ' ' 'Ctrl+C stops, and the same command goes on from here.' '' "$mute"
  printf '\n' >&2
}
# Tells the panel the step this run is at, or that it stops there when $1 is true. Only a panel that
# no longer expects this server is worth stopping for: status says so.
report() { panel progress <<<"{\"secret\":\"$secret\",\"step\":\"$reached\",\"stopped\":$1}"; }
# Enters the step $1, and fails when an earlier run finished it. again says that one began it. An
# installation without a pairing goes through every step.
enter() {
  [[ -n $pairing ]] || return 0
  if finished "$1"; then
    [[ -z $dressed ]] || tell "$green$tick" "$(step_title "$1")"
    return 1
  fi
  again=''
  [[ $reached != "$1" ]] || again=yes
  keep step "$1" || fail "Cannot write to $pairing_dir."
  reached=$1 installing=yes
  report false
  if [[ $status == 409 ]]; then
    installing='' logged=''
    end_step "$green$tick"
    fail "The panel no longer expects this server: it was refused there, or its hour is over. $another_command It goes on from here."
  fi
  begin_step "$(step_title "$1")"
}
# Prints the name of the step $1, as the panel shows it (apps/web/src/app/fleet/server-pairing-view.ts).
step_title() {
  case $1 in
    docker) printf 'Docker' ;;
    caddy) printf 'Caddy, which serves your sites over HTTPS' ;;
    builds) printf 'The tools that build your applications' ;;
    *) printf 'The agent connects' ;;
  esac
}
# Says at the terminal where the installation stopped.
stopped() {
  local name
  case $reached in docker) name=Docker ;; caddy) name=Caddy ;; builds) name='the builder' ;; *) name='the agent' ;; esac
  printf '\n' >&"$screen"
  tell "$amber$dot" "Stopped at $name. Once the cause above is settled, run the same command again: it goes on from here, without another confirmation for an hour after the first one."
}
# Ends a run whose status is $1: what turns stops, and a stop says where and why. Ctrl+C needs no why.
# The panel is told first: the terminal may be gone, with the connection. What cannot be written there
# changes neither the rest nor the status of the run.
wind_up() {
  [[ -z $installing ]] || report true || true
  still || true
  (($1 == 0 || $1 == 130)) || say_failure || true
  [[ -z $installing ]] || stopped || true
}
# Exchanges the secret of this server for a join token, in token. Fails when the agent joined already.
exchange_secret() {
  local try
  unset token
  for try in 1 2 3; do
    panel join-token <<<"{\"secret\":\"$secret\"}"
    [[ $status == 000 || $status == 5?? || $status == 429 ]] || break
    sleep "$((try * 5))"
  done
  if [[ $status == 409 && $answer == *'"pairing_joined"'* ]]; then return 1; fi
  [[ $status == 200 ]] && token=$(json_text "$answer" token) && [[ $token =~ ^[A-Za-z0-9_-]{43}$ ]] || fail "The panel gave no join token (HTTP $status)."
}
# Waits until the panel saw the agent join.
wait_for_join() {
  local attempt
  for attempt in {1..60}; do
    ask
    [[ $state != joined ]] || return 0
    sleep 2
  done
  fail "The agent started but did not join. It has to reach $control_plane, over TCP; journalctl -u shipkeep-agent says more."
}
# Ends a run on a server that holds the identity of an agent.
joined_before() {
  [[ -z $secret ]] || ask
  [[ $state != joined ]] || joined
  [[ $state != silent ]] || fail "Cannot reach $origin from this server. $nothing_done"
  fail 'This server already joined a control plane. Remove it there first.'
}
# Stops the agent that an earlier run started and that did not join, so that it cannot join while this
# run asks for another token. When it just did, it goes on.
stop_earlier_agent() {
  systemctl cat shipkeep-agent >/dev/null 2>&1 || return 0
  systemctl stop shipkeep-agent || fail 'Cannot stop the agent that an earlier run started; systemctl status shipkeep-agent says more.'
  [[ -e $credentials_file ]] || return 0
  systemctl start --no-block shipkeep-agent
  joined_before
}
# The end of a pairing: nothing of it stays on the server. The panel says that the agent joined as soon
# as its token is used, and the agent keeps its identity right after: without it, it could not come back.
joined() {
  local attempt
  installing=''
  for attempt in {1..15}; do
    [[ ! -e $credentials_file ]] || break
    ((attempt < 15)) || fail "The panel took the agent of $joined_name, but the agent did not keep its identity; journalctl -u shipkeep-agent says why. Remove this server in the panel. $another_command It goes on from here."
    sleep 1
  done
  rm -rf -- "$pairing_dir"
  if [[ -n $dressed ]]; then
    still
    end_step "$green$tick"
    printf '\n' >&"$screen"
    tell "$green$tick" "$joined_name joined." '' "$bold"
    tell ' ' 'Go back to the panel to deploy your first application.'
    printf '\n' >&"$screen"
  else
    printf '%s joined. Go back to the panel to deploy your first application.\n' "$joined_name"
  fi
  web_note
  mesh_note
  exit 0
}
# Prints the checksum of the agent for this machine, among the pins.
agent_digest() { case $(uname -m) in x86_64) printf '%s\n' "$amd64" ;; *) printf '%s\n' "$arm64" ;; esac; }
# Refuses a gateway address or pins that are not what they should be.
check_pins() {
  local port
  [[ $control_plane =~ ^([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]{1,5}$ ]] || fail 'Invalid gateway address.'
  port=${control_plane##*:}
  ((10#$port > 0 && 10#$port <= 65535)) || fail 'Invalid gateway port.'
  [[ $fingerprint =~ ^sha256:[a-f0-9]{64}$ && $amd64 =~ ^[a-f0-9]{64}$ && $arm64 =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid SHA-256 pin.'
}
# The checks source this file for the functions above, and stop here.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
control_plane='' fingerprint='' amd64='' arm64='' local_control_plane='' agent_file='' control_plane_only='' migrate='' build_disk=''
while (($#)); do
  (($# >= 2)) || fail 'Missing option value.'
  case "$1" in
    --control-plane) control_plane=$2 ;;
    --ca-fingerprint) fingerprint=$2 ;;
    --origin) origin=$2 ;;
    --amd64-sha256) amd64=$2 ;;
    --arm64-sha256) arm64=$2 ;;
    # Set by the control plane installer on a single machine (ADR 0021): the control plane's HTTP
    # address on loopback, and the agent binary it took from its own image (checked like a download).
    --local-control-plane) local_control_plane=$2 ;;
    --agent-file) agent_file=$2 ;;
    # Set by the control plane installer on its own machine when applications run elsewhere
    # (ADR 0028): an agent only, with no Caddy, egress proxy or application of its own.
    --control-plane-only) control_plane_only=$2 ;;
    # Brings a server set up by an earlier version of this installer to the current layout, and
    # keeps its identity, journal, applications and Caddy state (#490, ADR 0028).
    --migrate) migrate=$2 ;;
    # A server added from the panel (ADR 0043), in place of the pins above and of a join token.
    --pairing) pairing=$2 ;;
    # The size in GiB of the builds' filesystem (#548): a fifth of the disk by default.
    --build-disk) build_disk=$2 ;;
    *) fail 'Unknown option.' ;;
  esac
  shift 2
done
if [[ -n $pairing ]]; then
  [[ $pairing =~ ^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$ ]] || fail "Invalid --pairing: the command is not whole. $another_command"
  [[ -z $control_plane$fingerprint$amd64$arm64$local_control_plane$agent_file$control_plane_only$migrate ]] || fail '--pairing goes with --origin and --build-disk only.'
else
  check_pins
fi
[[ $origin =~ ^https://([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(:[0-9]{1,5})?$ ]] || fail 'An HTTPS control-plane origin is required.'
[[ -z $local_control_plane ]] || valid_local_control_plane "$local_control_plane" || fail 'Invalid local control plane address: 127.0.0.1 and a port are required.'
[[ -z $agent_file || ($agent_file =~ ^/[A-Za-z0-9._/-]+$ && -f $agent_file && ! -L $agent_file) ]] || fail 'Invalid agent file: an absolute path to a regular file is required.'
[[ -z $local_control_plane || -n $agent_file ]] || fail 'A single machine installs the agent of its control plane image: pass --agent-file.'
[[ -z $control_plane_only || $control_plane_only == yes ]] || fail 'Invalid --control-plane-only: yes is the only value.'
[[ -z $control_plane_only || -z $local_control_plane ]] || fail 'A control-plane-only machine runs no application: give --local-control-plane on a single machine only.'
[[ -z $control_plane_only || -n $agent_file ]] || fail 'A control plane machine installs the agent of its control plane image: pass --agent-file.'
[[ -z $migrate || $migrate == yes ]] || fail 'Invalid --migrate: yes is the only value.'
if [[ -n $build_disk ]]; then build_disk_gib 0 "$build_disk" >/dev/null || fail 'Invalid --build-disk: a size in GiB, from 5 to 4096.'; fi
# A server for applications migrates, and so does the single machine (#569), through its control
# plane's installer, which gives the agent of its image. A control plane machine runs no application.
[[ -z $migrate || -z $control_plane_only ]] || fail 'Only a server for applications migrates: a control plane machine runs none.'
[[ -z $migrate || -z $agent_file || -n $local_control_plane ]] || fail 'Only a server for applications migrates: --agent-file is for the single machine, with --local-control-plane.'
((EUID == 0)) || fail 'Run with sudo.'
[[ -d /run/systemd/system ]] || fail 'A systemd host is required.'
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail 'This installer supports Ubuntu 24.04.'
case $(uname -m) in x86_64 | aarch64) ;; *) fail 'Unsupported architecture.' ;; esac
digest=$(agent_digest)
if [[ -n $pairing ]]; then
  dress
  draw_mark
fi
if [[ -n $migrate ]]; then
  # Only a server this installer set up for applications, from 0.1.0-alpha.1 on, and nothing else:
  # every check runs before the first change, and anything unexpected is left for the operator.
  for account in shipkeep shipkeep-caddy; do
    [[ $(id -gn "$account" 2>/dev/null) == shipkeep ]] || fail "No $account account in the shipkeep group: this is not a Shipkeep server. Install it without --migrate."
  done
  id -nG shipkeep | tr ' ' '\n' | grep -qx docker || fail 'The shipkeep account is not in the docker group; reconcile it manually.'
  if getent passwd shipkeep-egress >/dev/null; then
    [[ $(id -gn shipkeep-egress) == shipkeep-egress ]] || fail 'The shipkeep-egress account is not in its own group; reconcile it manually.'
  elif getent group shipkeep-egress >/dev/null; then
    fail 'A shipkeep-egress group exists without its account; reconcile it manually.'
  fi
  if getent passwd shipkeep-build >/dev/null; then
    [[ $(id -gn shipkeep-build) == shipkeep-build ]] || fail 'The shipkeep-build account is not in its own group; reconcile it manually.'
    ! id -nG shipkeep-build | tr ' ' '\n' | grep -qx docker || fail 'The shipkeep-build account is in the docker group; reconcile it manually.'
  elif getent group shipkeep-build >/dev/null; then
    fail 'A shipkeep-build group exists without its account; reconcile it manually.'
  fi
  for path in /etc/shipkeep /var/lib/shipkeep /var/lib/shipkeep/bin; do
    [[ -d $path && ! -L $path && $(stat -c %U:%G -- "$path") == shipkeep:shipkeep ]] || fail "$path is not the agent's directory; reconcile it manually."
  done
  for path in /etc/shipkeep/agent.yaml /var/lib/shipkeep/bin/shipkeep-agent /etc/shipkeep-caddy.json /etc/tmpfiles.d/shipkeep.conf /usr/bin/caddy /etc/apt/sources.list.d/shipkeep-caddy.sources; do
    [[ -f $path && ! -L $path ]] || fail "$path is missing: this is not a server this installer set up."
  done
  layout=$(agent_unit_layout /etc/systemd/system/shipkeep-agent.service) || fail 'shipkeep-agent.service is not the unit an installer wrote; reconcile it manually.'
  [[ -f /etc/systemd/system/shipkeep-caddy.service && ! -L /etc/systemd/system/shipkeep-caddy.service && $(</etc/systemd/system/shipkeep-caddy.service) == "$(caddy_unit)" ]] ||
    fail 'shipkeep-caddy.service is not the unit an installer wrote; reconcile it manually.'
  for path in /etc/systemd/system/shipkeep-agent.service.d /etc/systemd/system/shipkeep-caddy.service.d; do
    [[ ! -e $path && ! -L $path ]] || fail "$path changes a Shipkeep unit; reconcile it manually."
  done
  if [[ -n $local_control_plane ]]; then
    # The single machine: its applications' slice, and the configuration its installer wrote.
    [[ -f /etc/systemd/system/shipkeep-workloads.slice && ! -L /etc/systemd/system/shipkeep-workloads.slice ]] ||
      fail 'This machine has no slice for applications beside the control plane: it is not a single machine.'
    single_config_of /etc/shipkeep/agent.yaml ||
      fail '/etc/shipkeep/agent.yaml is not the configuration the installer writes for this single machine; reconcile it manually.'
  else
    [[ ! -e /etc/systemd/system/shipkeep-workloads.slice && ! -L /etc/systemd/system/shipkeep-workloads.slice ]] ||
      fail 'This machine also hosts the control plane: migrate it with the installer of the control plane, --migrate yes (docs/INSTALL.md, Upgrade).'
    server_config_of /etc/shipkeep/agent.yaml "$control_plane" "$fingerprint" ||
      fail "/etc/shipkeep/agent.yaml names another control plane or CA than this command, or a control plane machine. Run the command that this server's control plane shows."
  fi
  # What an earlier migration or a current installation wrote is a regular file, rewritten below.
  for path in /usr/local/libexec/shipkeep-egress /etc/shipkeep-egress.nft /etc/shipkeep-nftables.nft /etc/shipkeep-nftables-stop.nft /etc/systemd/system/shipkeep.slice /etc/systemd/system/shipkeep-egress.service /etc/systemd/system/docker.service.d/shipkeep-egress.conf /etc/systemd/system/nftables.service.d/shipkeep-egress.conf /etc/shipkeep-build/buildkitd.toml /usr/local/libexec/shipkeep-build/buildkitd /usr/local/libexec/shipkeep-build/buildkit-runc /etc/systemd/system/shipkeep-build.service /etc/systemd/system/shipkeep-build.slice "$caddy_sysctl_file"; do
    [[ ! -L $path && (! -e $path || -f $path) ]] || fail "$path is not a regular file; reconcile it manually."
  done
  # The builds' filesystem of an earlier migration or installation (#548) is kept, whatever its size.
  for path in "$build_disk_image" "/etc/systemd/system/$(systemd-escape --path --suffix=mount "$build_disk_mount")"; do
    [[ ! -L $path && (! -e $path || -f $path) ]] || fail "$path is not a regular file; reconcile it manually."
  done
  # Its upgrade guard would put the previous binary back over the one installed here.
  if [[ -e /var/lib/shipkeep/upgrade.json ]] && grep -q '"state":"pending"' /var/lib/shipkeep/upgrade.json; then
    fail 'An agent upgrade is not confirmed yet. Wait until Servers shows it ended, then run this command again.'
  fi
  command -v ss >/dev/null || fail 'Install iproute2 before running this installer.'
  if ! systemctl is-active --quiet shipkeep-egress; then
    listeners=$(ss -H -ltn 'sport = :7480') || fail 'Cannot inspect TCP ports.'
    [[ -z $listeners ]] || fail 'Port 7480 is occupied; the egress proxy of the Docker daemon listens there.'
  fi
  curl --fail --silent --unix-socket /var/run/docker.sock http://localhost/v1.47/info -o /dev/null || fail 'Docker API 1.47 is unavailable.'
  build_disk_check "$build_disk"
  work=$(mktemp -d /var/lib/shipkeep-install.XXXXXX)
  agent_stopped=''
  # Whatever stops the migration, the agent runs again: the old one, or the new one under the old or
  # the new unit, which all run with what is on disk at that point.
  # shellcheck disable=SC2329 # run by the EXIT trap below
  migration_cleanup() {
    rm -rf -- "$work"
    if [[ -n $agent_stopped ]]; then systemctl start shipkeep-agent || true; fi
  }
  trap migration_cleanup EXIT
  export DEBIAN_FRONTEND=noninteractive
  # The single machine's agent comes from its control plane's image, through its installer.
  if [[ -n $agent_file ]]; then
    install -m 0600 -- "$agent_file" "$work/agent"
  else
    curl --fail --silent --show-error --proto '=https' --max-time 300 --max-filesize 50331648 "$origin/install/agent-$digest.bin" -o "$work/agent"
  fi
  printf '%s  %s\n' "$digest" "$work/agent" | sha256sum --check --status || fail 'Agent checksum mismatch.'
  chmod 0700 "$work/agent"
  "$work/agent" --validate --config /etc/shipkeep/agent.yaml >/dev/null || fail 'The new agent refuses /etc/shipkeep/agent.yaml (see above); nothing was changed.'
  # Docker's daemon.json takes the private network's mark, and this Docker knows it (ADR 0034).
  docker_config_with_mark "$work"
  # Changes start here. Each step leaves a server that runs: the old agent, or the new one under
  # the old or the guarded unit, Docker with or without the egress proxy. Running this again goes on.
  # The package lists first: a server installed long ago may hold none for the packages below, or
  # lists whose files its mirror no longer has (nftables, the builder's). A refresh that fails, for
  # one broken source or a release that changed suite, stops nothing: the installs below decide,
  # as they did before, from the lists on disk.
  update_packages ||
    printf 'shipkeep-install: %s\n' 'The package lists could not be refreshed (see above); going on with the lists on disk.' >&2
  # Caddy's configuration loads reset no waiting connection (#517); Caddy itself needs no restart.
  install_caddy_sysctl
  prepare_egress "$work"
  # The builder (ADR 0030), stopped until the guard holds its rule; the agent restarts below in
  # its group, for the socket.
  prepare_builder "$work"
  prepare_build_disk "$build_disk"
  getent passwd shipkeep-egress >/dev/null || useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin shipkeep-egress
  install_guard "$work"
  if systemctl is-active --quiet shipkeep-egress; then systemctl restart shipkeep-egress; fi
  # Docker's restart below gives containers new addresses. The routes an agent of 0.1.0-alpha.3 or
  # earlier wrote have no record to follow them (ADR 0017): they are recorded first, while each
  # container still has its address, with the agent stopped so that nothing changes them meanwhile.
  agent_stopped=yes
  systemctl stop shipkeep-agent
  # Railpack's work directory before the builds' filesystem (#548): what a cut build left there.
  rm -rf -- /var/lib/shipkeep/builds
  printf 'Recording the routes of this server before Docker restarts.\n'
  if ! setpriv --reuid=shipkeep --regid=shipkeep --init-groups -- /usr/local/libexec/shipkeep-egress adopt-routes --config /etc/shipkeep/agent.yaml; then
    fail 'Stopped before the agent and Docker changed: the agent runs as before. Deploy again each application named above (a restart since its route was written sent its traffic elsewhere, or none of its containers runs), then run this command again.'
  fi
  install -m 0755 -o shipkeep -g shipkeep "$work/agent" /var/lib/shipkeep/bin/.shipkeep-agent.migrate
  mv -fT /var/lib/shipkeep/bin/.shipkeep-agent.migrate /var/lib/shipkeep/bin/shipkeep-agent
  # The unit waits for the new agent's READY, which the old agent never sends: binary first.
  agent_unit >"$work/agent.service"
  install -m 0644 "$work/agent.service" /etc/systemd/system/.shipkeep-agent.service.migrate
  mv -fT /etc/systemd/system/.shipkeep-agent.service.migrate /etc/systemd/system/shipkeep-agent.service
  systemctl daemon-reload
  systemctl start shipkeep-agent || fail 'The new agent did not start; inspect journalctl -u shipkeep-agent, then run this command again.'
  agent_stopped=''
  # Restarts Docker unless it already pulls through the proxy and accepts the mark; the agent
  # restarts with it, and its first pass moves each recorded route to its container's new address.
  install_docker_config "$work"
  install_egress "$work"
  start_builder
  # Docker's restart restarts the agent too: it may still be starting.
  for attempt in {1..120}; do
    systemctl is-active --quiet shipkeep-agent && break
    ((attempt < 120)) || fail 'The agent did not come back after Docker; inspect journalctl -u shipkeep-agent, then run this command again.'
    sleep 1
  done
  printf 'Migrated (from the %s layout). Refresh Servers to verify ready; the agent can now be upgraded.\n' "$layout"
  mesh_note
  exit 0
fi
[[ -z $pairing ]] || load_pairing
# The agent may have joined after the earlier run stopped looking.
[[ -z $reached || ! -e $credentials_file ]] || joined_before
for path in /etc/shipkeep /var/lib/shipkeep /var/lib/shipkeep-caddy /run/shipkeep /etc/shipkeep-caddy.json /etc/shipkeep-egress.nft /etc/shipkeep-nftables.nft /etc/shipkeep-nftables-stop.nft /etc/systemd/system/shipkeep.slice /etc/systemd/system/shipkeep-workloads.slice /usr/local/libexec/shipkeep-egress /etc/systemd/system/shipkeep-agent.service /etc/systemd/system/shipkeep-caddy.service /etc/systemd/system/shipkeep-egress.service /etc/systemd/system/docker.service.d/shipkeep-egress.conf /etc/systemd/system/nftables.service.d/shipkeep-egress.conf /etc/tmpfiles.d/shipkeep.conf /etc/shipkeep-build /var/lib/shipkeep-build /run/shipkeep-build /usr/local/libexec/shipkeep-build /etc/systemd/system/shipkeep-build.service /etc/systemd/system/shipkeep-build.slice "$caddy_sysctl_file" "$build_disk_image" "/etc/systemd/system/$(systemd-escape --path --suffix=mount "$build_disk_mount")"; do
  # What this installer put there itself, in the run it goes on from (ADR 0043).
  ! began builds || break
  # A disk the operator mounted for the builds, still empty, is theirs to give (#548).
  if [[ $path == "$build_disk_mount" ]] && mountpoint -q "$path" && [[ -z $(find "$path" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit) ]]; then continue; fi
  [[ ! -e $path && ! -L $path ]] || [[ -z $pairing ]] ||
    fail 'Shipkeep is already installed on this server, and nothing was changed. Its panel shows it under Servers. To add it to another one, start over first: https://docs.shipkeep.dev/start/install#starting-over'
  [[ ! -e $path && ! -L $path ]] || fail 'Existing Shipkeep installation; refusing to overwrite it. To bring a server an earlier version set up to the current layout, run the same command with --migrate yes.'
done
for account in shipkeep shipkeep-caddy shipkeep-egress shipkeep-build; do
  ! began builds || break
  ! getent passwd "$account" >/dev/null || fail 'An installation service account already exists.'
  ! getent group "$account" >/dev/null || fail 'An installation group already exists.'
done
if [[ -n $local_control_plane ]]; then
  # ADR 0021: the reservation needs room beside it, and memory protection needs both of these.
  (($(nproc) >= minimum_cpus)) || fail 'A single machine needs at least 2 CPUs; install the control plane and the applications on two machines.'
  memory=$(memory_total_bytes /proc/meminfo) || fail 'Cannot read the memory of this machine.'
  ((memory >= minimum_memory_bytes)) || fail 'A single machine needs at least 3 GiB of memory; install the control plane and the applications on two machines.'
  cgroup2_recursiveprot /proc/self/mounts || fail 'A single machine needs cgroup v2 mounted with memory_recursiveprot (systemd 247 or later).'
fi
command -v ss >/dev/null || fail 'Install iproute2 before running this installer.'
# Applications beside the control plane, or its own machine: its installer already put it there.
[[ -z $agent_file ]] || nothing_done='The agent was not installed.'
prepare_server
# Said now rather than once an administrator has accepted this server.
[[ -n $reached ]] || command -v docker >/dev/null || refuse_docker_repository /etc/apt
# The edge of a server: its Caddy on 80 and 443, and the egress proxy of its Docker daemon. A
# control plane machine has neither: its ports are the control plane's Caddy's.
if [[ -z $control_plane_only ]]; then
  open_web_ports
  # The builds' filesystem (#548): refused now rather than after the agent is written (#572).
  build_disk_check "$build_disk"
fi
work=$(mktemp -d /var/lib/shipkeep-install.XXXXXX)
cleanup() {
  local ended=$?
  rm -rf -- "$work"
  wind_up "$ended"
}
trap cleanup EXIT
if [[ -n $pairing ]]; then
  pair
  digest=$(agent_digest)
  [[ -z $reached ]] || installing=yes
  open_log
fi
# Never consume the token until package installation and validation have succeeded.
export DEBIAN_FRONTEND=noninteractive
# What a run that stopped left half configured is finished before anything is added to it.
[[ -z $reached ]] || finish_packages || fail 'apt cannot finish what an earlier run left half installed; what it says is above.'
if enter docker; then
  packages=(ca-certificates curl gnupg)
  if [[ -n $again && -e /etc/apt/sources.list.d/shipkeep-docker.sources && -e /etc/apt/keyrings/shipkeep-docker.gpg ]]; then
    # The earlier run may have stopped with Docker half unpacked: apt repairs it from its repository.
    packages+=(docker-ce docker-ce-cli containerd.io)
  elif ! command -v docker >/dev/null; then
    [[ -z $again ]] || rm -f -- /etc/apt/sources.list.d/shipkeep-docker.sources /etc/apt/keyrings/shipkeep-docker.gpg
    install_docker_packages /etc/apt
    packages=()
  fi
  if ((${#packages[@]})); then
    update_packages
    install_packages "${packages[@]}"
  fi
fi
systemctl enable --now docker
# The agent pins Docker API 1.47. Do not silently replace an incompatible existing daemon.
curl --fail --silent --unix-socket /var/run/docker.sock http://localhost/v1.47/info -o /dev/null || fail 'Docker API 1.47 is unavailable.'
if [[ -n $local_control_plane ]]; then
  # With the cgroupfs driver, CgroupParent is a plain path and no slice would hold the containers.
  [[ $(docker info --format '{{.CgroupDriver}}') == systemd ]] || fail "A single machine needs Docker's systemd cgroup driver."
fi
if [[ -n $agent_file ]]; then
  install -m 0600 -- "$agent_file" "$work/agent"
else
  curl --fail --silent --show-error --proto '=https' --max-time 300 --max-filesize 50331648 "$origin/install/agent-$digest.bin" -o "$work/agent"
fi
printf '%s  %s\n' "$digest" "$work/agent" | sha256sum --check --status || fail 'Agent checksum mismatch.'
agent_config >"$work/agent.yaml"
chmod 0700 "$work/agent"
"$work/agent" --validate --config "$work/agent.yaml"
if [[ -z $control_plane_only ]] && enter caddy; then
  # Docker's daemon.json takes the private network's mark, and this Docker knows it (ADR 0034):
  # checked before Caddy is installed, which a second run would refuse.
  docker_config_with_mark "$work"
  # Every pull goes through the egress proxy, and a guard keeps the daemon off loopback (ADR 0023).
  prepare_egress "$work"
  install_caddy "$work"
fi
[[ -n $pairing ]] || read_join_token
if enter builds; then
  create_accounts "$control_plane_only"
  if [[ -z $control_plane_only ]]; then
    install_caddy_sysctl
    # The builder (ADR 0030) starts once the egress guard holds its rule.
    prepare_builder "$work"
    prepare_build_disk "$build_disk"
    install_docker_config "$work"
    install_egress "$work"
    start_builder
  fi
fi
enter agent
[[ -z $again ]] || stop_earlier_agent
install -m 0755 -o shipkeep -g shipkeep "$work/agent" /var/lib/shipkeep/bin/shipkeep-agent
install -m 0600 -o shipkeep -g shipkeep "$work/agent.yaml" /etc/shipkeep/agent.yaml
if [[ -z $pairing ]] || exchange_secret; then
  printf '%s' "$token" > /etc/shipkeep/join-token
  chown shipkeep:shipkeep /etc/shipkeep/join-token
  chmod 0600 /etc/shipkeep/join-token
fi
unset token
printf 'd /run/shipkeep 0770 shipkeep shipkeep -\n' > /etc/tmpfiles.d/shipkeep.conf
systemd-tmpfiles --create /etc/tmpfiles.d/shipkeep.conf
chmod 0644 /etc/tmpfiles.d/shipkeep.conf
# The upgrade guard's copy, which the egress proxy runs too: a control plane machine has no proxy,
# since it pulls no application image, and an installation that goes on may bring another version.
if ! cmp -s "$work/agent" /usr/local/libexec/shipkeep-egress; then
  install_guard "$work"
  [[ -n $control_plane_only ]] || systemctl try-restart shipkeep-egress
fi
if [[ -n $control_plane_only ]]; then
  agent_unit control-plane-only >/etc/systemd/system/shipkeep-agent.service
  chmod 0644 /etc/systemd/system/shipkeep-agent.service
else
  printf '{"admin":{"listen":"unix//run/shipkeep/caddy-admin.sock|0660","origins":["caddy"]}}\n' > /etc/shipkeep-caddy.json
  chmod 0644 /etc/shipkeep-caddy.json
  caddy_unit >/etc/systemd/system/shipkeep-caddy.service
  agent_unit >/etc/systemd/system/shipkeep-agent.service
  chmod 0644 /etc/systemd/system/shipkeep-{agent,caddy}.service
fi
if [[ -n $local_control_plane ]]; then
  workloads_slice_unit "$memory" >/etc/systemd/system/shipkeep-workloads.slice || fail 'No memory is left for applications beside the reservation.'
  chmod 0644 /etc/systemd/system/shipkeep-workloads.slice
  systemctl daemon-reload
  systemctl start shipkeep-workloads.slice
fi
if [[ -n $control_plane_only ]]; then
  systemctl daemon-reload
  systemctl enable --now shipkeep-agent
elif [[ -n $pairing ]]; then
  # The agent says that it is ready once it joined: the panel is asked, instead of a silent wait.
  systemctl enable --now shipkeep-caddy
  systemctl enable shipkeep-agent
  systemctl restart --no-block shipkeep-agent
  [[ -n $dressed ]] || printf 'Waiting for the agent to join.\n' >&2
  wait_for_join
  joined
else
  systemctl enable --now shipkeep-caddy shipkeep-agent
fi
printf 'Services started. Refresh Servers to verify ready; inspect journalctl -u shipkeep-agent on failure.\n'
if [[ -z $control_plane_only ]]; then
  web_note
  mesh_note
fi
