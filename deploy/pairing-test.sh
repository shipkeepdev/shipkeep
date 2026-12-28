#!/usr/bin/env bash
# Adding a server from the panel (ADR 0043): the functions of deploy/install.sh, sourced by
# install_test.sh, against a panel that a stub of curl plays from files.

# The functions of deploy/install.sh read these variables and call these functions. Each run has its
# own, in a subshell on purpose.
# shellcheck disable=SC2030,SC2031,SC2034,SC2154,SC2329
check_pairing() (
  local dir=$1 pin_a pin_b digest reference=RRRRRRRRRRRRRRRRRRRRRR secret_seen first code_seen
  mkdir -p -- "$dir"
  pin_a=$(printf 'a%.0s' {1..64}) pin_b=$(printf 'b%.0s' {1..64})

  # apps/web/src/app/fleet/install-command.spec.ts expects the same digest for the same pins.
  digest=$(pins_digest panel.example.com:7443 "sha256:$pin_a" "$pin_a" "$pin_b")
  [[ $digest == ISr4OYKhfzKqUbxHEmZiKw ]] || die "the digest of the pins is $digest"
  [[ $(pins_digest panel.example.com:7443 "sha256:$pin_a" "$pin_b" "$pin_a") != "$digest" ]] || die 'two agents that changed places have the same digest'

  # Its command is whole, and carries nothing else that pins or enrolls. The last one is good: here,
  # only sudo is missing.
  local options="--origin https://panel.example.com --pairing" whole=$reference.$digest expected
  while IFS='|' read -r first expected; do
    # shellcheck disable=SC2086 # the options are words on purpose
    if bash deploy/install.sh $options $first >"$dir/output" 2>&1; then die "accepted the options $first"; fi
    grep -qF -- "$expected" "$dir/output" || die "the options $first are refused with $(cat "$dir/output")"
  done <<OPTIONS
$reference|Invalid --pairing
$whole=|Invalid --pairing
$reference.\$(id)|Invalid --pairing
$whole --migrate yes|goes with --origin and --build-disk only
$whole --control-plane panel.example.com:7443|goes with --origin and --build-disk only
$whole --origin http://panel.example.com|An HTTPS control-plane origin is required
$whole --build-disk 20|Run with sudo
OPTIONS

  # The panel. Each answer is a line "<status> <body>" of a file named after the route; the last one
  # goes on being given. What was sent is kept, and so are the arguments, which hold no secret.
  curl() {
    local route=${*: -1} body='' line file
    printf '%s\n' "$*" >>"$dir/arguments"
    if [[ $route == */install/manifest.json ]]; then
      printf '{"installer":"%s","amd64":"%s","arm64":"%s"}\n' "$pin_a" "$pin_a" "$pin_b"
      return 0
    fi
    if [[ $route == https://panel.example.com:7443/ ]]; then return "${gateway:-35}"; fi
    [[ $route == https://panel.example.com/api/v1/server-pairings/* && $* == *'--data-binary @-'* ]] || die "curl $*"
    route=${route##*/}
    body=$(cat)
    printf '%s %s\n' "$route" "$body" >>"$dir/sent"
    file=$dir/answers/$route
    [[ -s $file ]] || return 7
    read -r line <"$file"
    [[ $(wc -l <"$file") == 1 ]] || sed -i 1d "$file"
    [[ $line != 000* ]] || return 7
    printf '%s\n%s' "${line#* }" "${line%% *}"
  }
  sleep() { :; }
  df() { printf '       Avail    1B-blocks\n214000000000 240000000000\n'; }
  gave() { printf '%s\n' "${@:2}" >"$dir/answers/$1"; }
  # Runs $2… as a run of the installer whose command carries $1, and keeps what it says.
  command_run() (
    pairing=$1 origin=https://panel.example.com pairing_dir=$dir/state credentials_file=$dir/credentials.json PRETTY_NAME='Ubuntu 24.04.4 LTS'
    control_plane='' fingerprint='' amd64='' arm64=''
    rm -f -- "$dir/sent" "$dir/arguments"
    : >"$dir/sent"
    exec >"$dir/said" 2>&1
    load_pairing
    "${@:2}"
  )
  fresh() {
    rm -rf -- "$dir/state" "$dir/answers" "$dir/credentials.json"
    mkdir -p -- "$dir/answers"
    gave present "200 $presented"
    gave answer '200 {"state":"waiting","name":null}' '200 {"state":"confirmed","name":"web-1"}'
    gave progress '204 '
  }
  told() { grep -qF -- "$1" "$dir/said" || die "the installer does not say \"$1\": $(cat "$dir/said")"; }
  sent() { grep -qE -- "$1" "$dir/sent" || die "the panel was not sent $1: $(cat "$dir/sent")"; }
  local command=$reference.$digest
  local presented="{\"code\":\"KTR-HXB\",\"caFingerprint\":\"sha256:$pin_a\",\"gatewayAddress\":\"panel.example.com:7443\"}"

  # The first run presents the server, shows the code, waits, and has the pins once it is accepted.
  paired() {
    pair
    [[ "$control_plane $fingerprint $amd64 $arm64" == "panel.example.com:7443 sha256:$pin_a $pin_a $pin_b" ]] || die 'the pins are not those of the panel'
  }
  fresh
  command_run "$command" paired || die "a server that was accepted stopped: $(cat "$dir/said")"
  told '    KTR-HXB'
  told 'Nothing is installed before that.'
  told 'Accepted as web-1. Installing.'
  [[ $(cut -d ' ' -f 1 "$dir/sent" | paste -sd ' ') == 'present answer answer' ]] || die "the panel was asked $(cat "$dir/sent")"
  sent "^present \{\"reference\":\"$reference\",\"secretHash\":\"[a-f0-9]{64}\",\"facts\":\{\"hostname\":\"[A-Za-z0-9][A-Za-z0-9._-]*\",\"system\":\"Ubuntu 24.04.4 LTS\",\"architecture\":\"[a-z0-9_]+\",\"processors\":[1-9][0-9]*,\"memoryBytes\":[1-9][0-9]*,\"diskFreeBytes\":[0-9]+,\"diskTotalBytes\":[1-9][0-9]*\}\}$"
  # Its secret is 32 bytes, in a file that root alone reads, and nowhere else.
  secret_seen=$(<"$dir/state/secret")
  [[ $secret_seen =~ ^[A-Za-z0-9_-]{43}$ && $(stat -c %a "$dir/state/secret" "$dir/state" | paste -sd ' ') == '600 700' ]] || die 'the secret is not a private file'
  grep -qF "\"secretHash\":\"$(printf '%s' "$secret_seen" | sha256sum | cut -d ' ' -f 1)\"" "$dir/sent" || die 'the panel was sent another hash'
  ! grep -qF "$secret_seen" "$dir/arguments" "$dir/said" || die 'the secret is in an argument or on the terminal'
  ! grep -qF "$reference" "$dir/arguments" || die 'the reference is in an argument'

  # The same command goes on without a code; another one is another secret, and keeps the step.
  steps() { pair; for step in $pairing_steps; do ! enter "$step" || printf 'in %s%s\n' "$step" "${again:+ again}"; done; }
  fresh
  command_run "$command" steps || die "the steps stopped: $(cat "$dir/said")"
  [[ $(grep '^in ' "$dir/said" | paste -sd ,) == 'in docker,in caddy,in builds,in agent' ]] || die "the steps were $(cat "$dir/said")"
  for first in docker caddy builds agent; do sent "^progress .*\"step\":\"$first\",\"stopped\":false\}$"; done
  secret_seen=$(<"$dir/state/secret")
  printf 'builds\n' >"$dir/state/step"
  gave answer '200 {"state":"confirmed","name":"web-1"}'
  command_run "$command" steps || die 'the same command did not go on'
  told 'Going on with the installation of web-1.'
  ! grep -q KTR-HXB "$dir/said" || die 'a server that was accepted shows a code again'
  [[ $(grep '^in ' "$dir/said" | paste -sd ,) == 'in builds again,in agent' ]] || die "an installation went on with $(cat "$dir/said")"
  printf 'caddy\n' >"$dir/state/step"
  gave answer '200 {"state":"confirmed","name":"web-1"}'
  command_run "SSSSSSSSSSSSSSSSSSSSSS.$digest" steps || die 'a new command was refused on the same server'
  told KTR-HXB
  ! grep -q 'Nothing is installed' "$dir/said" || die 'a server that holds a part says that nothing is installed'
  [[ $(grep '^in ' "$dir/said" | paste -sd ,) == 'in caddy again,in builds,in agent' ]] || die 'a new command lost the step'
  [[ $(<"$dir/state/secret") != "$secret_seen" ]] || die 'a new command kept the secret of the first one'
  # Waiting is not lost either: the code is asked again, and it is the same for the same secret.
  fresh
  gave answer '000 '
  gave present '000 '
  refused command_run "$command" pair || die 'an unreachable panel was accepted'
  told 'Cannot reach https://panel.example.com from this server. Nothing was installed.'
  secret_seen=$(<"$dir/state/secret")
  gave present "200 $presented"
  gave answer '000 ' '429 {}' '502 <html>' '200 {"state":"confirmed","name":"web-1"}'
  command_run "$command" pair || die 'a panel that comes back was not waited for'
  [[ $(<"$dir/state/secret") == "$secret_seen" ]] || die 'the secret changed between two runs of a command'

  # A server that cannot reach the gateway is told before anybody types its code.
  for first in 6 7 28; do
    fresh
    gateway=$first refused command_run "$command" pair || die "went on without the gateway (curl's $first)"
    told 'cannot open a connection to panel.example.com:7443'
    told 'Let TCP 7443 out of this server'
    ! grep -q KTR-HXB "$dir/said" || die 'the code is shown on a server that cannot join'
  done

  # What ends a command is said, and nothing is entered.
  while IFS='|' read -r route answer words; do
    fresh
    gave "$route" "$answer"
    refused command_run "$command" steps || die "went on after $answer"
    told "$words"
    ! grep -q '^progress' "$dir/sent" || die "a step was entered after $answer"
  done <<'ENDS'
answer|200 {"state":"refused","name":null}|This server was refused in the panel. Nothing was installed.
answer|200 {"state":"expired","name":null}|nobody accepted this server within its hour
answer|409 {"code":"pairing_unavailable"}|nobody accepted this server within its hour
present|409 {"code":"pairing_unavailable"}|This command is over
present|409 {"code":"pairing_full"}|Three servers already answered this command
present|400 {"code":"pairing_facts_invalid"}|The panel did not take this server (HTTP 400)
present|200 {"code":"$(id)"}|The panel answered no code
present|200 {"code":"KTR-HXB","caFingerprint":"x","gatewayAddress":"panel.example.com:7443"}|Invalid SHA-256 pin.
present|200 {"code":"KTR-HXB","caFingerprint":"x","gatewayAddress":"-x$(id):1"}|Invalid gateway address.
ENDS
  # Nothing but what the command pins is taken, from the panel or from the state on disk.
  fresh
  gave present "200 ${presented/panel.example.com:7443/other.example.com:7443}"
  refused command_run "$command" steps || die 'another gateway was accepted'
  told 'does not answer what this command was made with'
  fresh
  command_run "$command" pair || die 'a server that was accepted stopped'
  printf 'other.example.com:7443 sha256:%s %s %s\n' "$pin_a" "$pin_a" "$pin_b" >"$dir/state/pins"
  gave answer '200 {"state":"confirmed","name":"web-1"}'
  refused command_run "$command" steps || die 'pins that changed on disk were accepted'

  # The state is a directory of root's, with a step this installer knows.
  for first in link mode step; do
    fresh
    command_run "$command" pair || die 'a server that was accepted stopped'
    case $first in
      link) mv -- "$dir/state" "$dir/elsewhere" && ln -s "$dir/elsewhere" "$dir/state" ;;
      mode) chmod 0755 "$dir/state" ;;
      step) printf 'caddy; id\n' >"$dir/state/step" ;;
    esac
    refused command_run "$command" pair || die "accepted a state with another $first"
    told 'reconcile it manually'
    rm -rf -- "$dir/state" "$dir/elsewhere"
  done

  # One run at a time: two would install over each other.
  fresh
  command_run "$command" pair || die 'a server that was accepted stopped'
  (
    exec {held}>"$dir/state/lock"
    flock "$held"
    # What the other run is writing is not read: its step here is none.
    printf 'half' >"$dir/state/step"
    refused command_run "$command" pair || die 'two runs of a command go on together'
  ) || exit 1
  told 'already runs on this server'
  # Nor when neither found the state of the other when it started.
  beside() {
    mkdir -m 0700 -- "$pairing_dir"
    if [[ -n $1 ]]; then keep secret "$1"; else exec {held}>"$pairing_dir/lock" && flock "$held"; fi
    pair
  }
  fresh
  refused command_run "$command" beside '' || die 'two first runs go on together'
  told 'already runs on this server'
  [[ ! -s $dir/sent && ! -e $dir/state/secret ]] || die 'the second of two first runs goes on'
  fresh
  refused command_run "$command" beside "$secret_seen" || die 'a first run takes the place of another'
  told 'Another run of the command started on this server meanwhile.'
  [[ $(<"$dir/state/secret") == "$secret_seen" ]] || die 'a first run replaced the secret of another'

  # A server says of itself what the panel takes, whatever its name and its system are.
  # shellcheck disable=SC2016 # a name that is not expanded, on purpose
  hostile() { uname() { if [[ $1 == -n ]]; then printf '"},{$(id)}\n-web é"\n'; else printf 'x86_64\n'; fi; }; PRETTY_NAME=$'"Ubuntu"\\ \n24.04 \033[31m'; server_facts; }
  fresh
  command_run "$command" hostile || die 'a server with a strange name was refused'
  [[ $(<"$dir/said") =~ ^\{\"hostname\":\"id-web\",\"system\":\"Ubuntu\ 24\.04\ 31m\", ]] || die "a strange name became $(cat "$dir/said")"

  # A stop says where on both sides. A panel that no longer expects the server ends it.
  halts() { trap 'wind_up $?' EXIT; pair; enter docker; enter caddy; fail 'Caddy signing key mismatch.'; }
  fresh
  refused command_run "$command" halts || die 'a stop was not a failure'
  told 'Stopped at Caddy.'
  told 'run the same command again'
  [[ $(tail -n 1 "$dir/sent") == progress*'"step":"caddy","stopped":true}' ]] || die 'the panel was not told of the stop'
  fresh
  gave progress '409 {"code":"pairing_unavailable"}'
  refused command_run "$command" halts || die 'went on with a server that was refused'
  told 'The panel no longer expects this server'
  ! grep -q 'Stopped at' "$dir/said" || die 'a refused server is told to run the command again'
  # A panel that does not answer in between stops nothing.
  fresh
  gave progress '000 '
  command_run "$command" steps || die 'the installation stopped because the panel was silent'

  # At a terminal it gets a mark, a frame around the code and one line a step, and what the commands
  # say goes to a log that root alone reads.
  dressed_run() (
    on_screen() { true; }
    stty() { printf '24 %s\n' "$wide"; }
    wide=${1:-80} log_file=$dir/log TERM=xterm-256color LC_ALL=C.UTF-8 NO_COLOR=''
    export LC_ALL
    [[ -z ${2:-} ]] || export "${2?}"
    looks() {
      dress
      # As the installer's own cleanup: dress stops what turns, this one says where it stopped too.
      trap 'wind_up $?' EXIT
      draw_mark
      pair
      open_log
      for step in $pairing_steps; do
        enter "$step" || continue
        [[ $step != "${gone:-}" ]] || exec {screen}>/dev/full
        printf 'Get:1 what apt says \033[31m\a of %s\n' "$step"
        # A subshell of the installer speaks and stops on its own.
        (once_said "$step") || exit "$?"
      done
      gave answer '200 {"state":"joined","name":"web-1"}'
      : >"$credentials_file"
      ask
      joined
    }
    command_run "$command" looks
  )
  once_said() { [[ $1 != docker ]] || tell "$mute$dot" 'Another program installs packages.'; }
  shown() { sed -e $'s/.*\r//' -e $'s/\033\\[[0-9;?]*[A-Za-z]//g' "$dir/said"; }
  fresh
  dressed_run || die "a dressed run stopped: $(shown)"
  secret_seen=$(sed -n 's/.*"secret":"\([^"]*\)".*/\1/p' "$dir/sent" | head -n 1)
  for first in '▄█▀▄▀█▄    S H I P K E E P' 'Adding this server to panel.example.com' '│                    KTR-HXB                     │'; do
    [[ $(shown) == *"$first"* ]] || die "the terminal does not show \"$first\": $(shown)"
  done
  told ' KTR-HXB '
  for first in Docker 'Caddy, which serves your sites over HTTPS' 'The tools that build your applications' 'The agent connects'; do
    [[ $(shown | grep -cE "^  ✓ $first +[0-9]+ s$") == 1 ]] || die "the step $first has no line of its own: $(shown)"
  done
  told 'Another program installs packages.'
  told 'web-1 joined.'
  ! grep -q 'what apt says' "$dir/said" || die 'what apt says covers the steps'
  [[ $(grep -c 'what apt says' "$dir/log") == 4 && $(stat -c %a "$dir/log") == 600 ]] || die 'the log is not whole, or others read it'
  if [[ -z $secret_seen ]] || grep -qF "$secret_seen" "$dir/said" "$dir/log"; then die 'the secret is in the log or on the terminal'; fi
  # The cursor is back, whatever hid it.
  [[ $(grep -oE $'\033\\[\\?25[lh]' "$dir/said" | tail -n 1) == *h ]] || die 'the cursor stays hidden'
  # A stop shows its step, its cause once and the end of the log, without its control characters.
  once_said() { [[ $1 != caddy ]] || fail 'Caddy signing key mismatch.'; }
  fresh
  refused dressed_run || die 'a stop was not a failure'
  shown | grep -qE '^  ✗ Caddy, which serves your sites over HTTPS +[0-9]+ s$' || die "the step that stopped is not marked: $(shown)"
  [[ $(shown | grep -c 'Caddy signing key mismatch') == 1 ]] || die "the cause is not said once: $(shown)"
  [[ $(shown) == *"The end of $dir/log:"*'│ Get:1 what apt says [31m of caddy'*'Stopped at Caddy.'* ]] || die "the end of the log is not shown: $(shown)"
  ! grep -q $'\a' "$dir/said" || die 'a control character of the log reached the terminal'
  # A terminal that went away with its connection does not keep the panel waiting, and the run ends with
  # the status of what failed. It is on its own, as the installer is: in a condition, bash would go on
  # after what it cannot write.
  once_said() { [[ $1 != caddy ]] || exit 100; }
  fresh
  gone=caddy dressed_run &
  wait "$!" && status=0 || status=$?
  [[ $(tail -n 1 "$dir/sent") == progress*'"stopped":true}' ]] || die "the panel was not told of a stop without a terminal: $(cat "$dir/sent")"
  [[ $status == 100 ]] || die "a stop without a terminal ended with $status"
  # What turns is paused while a line is written: a stop in between does not wait for it forever.
  paused() { on_screen() { true; }; dress; turn 'Docker'; kill -STOP "$turning"; still; }
  TERM=xterm-256color LC_ALL=C.UTF-8 command_run "$command" paused &
  first=$!
  for status in {1..50}; do kill -0 "$first" 2>/dev/null || break; command sleep 0.1; done
  if kill -0 "$first" 2>/dev/null; then
    pkill -CONT -P "$first" || true
    die 'a stop waits for what is paused'
  fi
  # Colors and signs follow what the terminal takes, and a line fits it.
  once_said() { :; }
  fresh
  dressed_run 80 NO_COLOR=1 || die 'a run without colors stopped'
  ! grep -qE $'\033\\[[0-9;]*m' "$dir/said" || die 'NO_COLOR is not followed'
  fresh
  dressed_run 80 LC_ALL=C || die 'a run without UTF-8 stopped'
  ! LC_ALL=C grep -q $'[\x80-\xff]' "$dir/said" || die 'a terminal without UTF-8 gets other signs'
  told 'S H I P K E E P'
  # The locale a person's terminal sends is often one the server does not have.
  fresh
  dressed_run 80 LC_ALL=xx_XX.UTF-8 2>/dev/null || die 'a run with an unknown locale stopped'
  iconv -f UTF-8 -t UTF-8 "$dir/said" >/dev/null 2>&1 || die 'a character is cut without the locale of the terminal'
  told '╭─'
  fresh
  dressed_run 40 || die 'a run on a narrow terminal stopped'
  [[ $(shown | wc -L) -le 40 ]] || die "a line is wider than the terminal: $(shown)"
  # A log that cannot be made stops nothing: the terminal shows everything, as a plain run does.
  rm -f -- "$dir/log"
  mkdir -- "$dir/log"
  fresh
  dressed_run &
  wait "$!" || die 'a log that cannot be made stopped the run'
  told 'what apt says'
  rmdir -- "$dir/log"
  # A link in the place of the log is replaced, never followed.
  printf 'kept\n' >"$dir/elsewhere"
  rm -f -- "$dir/log"
  ln -s "$dir/elsewhere" "$dir/log"
  fresh
  dressed_run || die 'a link in the place of the log stopped the run'
  [[ $(<"$dir/elsewhere") == kept && ! -L $dir/log ]] || die 'the log was written through a link'

  # The join token comes last, against the secret, and a server that joined asks for none.
  trades() { pair; exchange_secret && printf 'token %s\n' "${#token}"; }
  fresh
  gave join-token '502 ' "200 {\"token\":\"$secret_seen\",\"expiresAt\":\"2026-12-24T20:00:00.000Z\"}"
  command_run "$command" trades || die 'no token was given'
  told 'token 43'
  ! grep -qF "$secret_seen" "$dir/arguments" "$dir/said" || die 'the token is in an argument or on the terminal'
  fresh
  gave join-token '409 {"code":"pairing_joined"}'
  refused command_run "$command" trades || die 'a server that joined was given a token'
  ! grep -q 'gave no join token' "$dir/said" || die 'a server that joined is an error'
  fresh
  gave join-token '409 {"code":"pairing_unavailable"}'
  refused command_run "$command" trades || die 'a server that was refused was given a token'
  told 'The panel gave no join token (HTTP 409).'
  # Its state goes once it joined, also when it is found out by the next run.
  fresh
  command_run "$command" pair || die 'a server that was accepted stopped'
  gave answer '200 {"state":"joined","name":"web-1"}'
  : >"$dir/credentials.json"
  command_run "$command" pair || die 'a server that joined is an error'
  told 'web-1 joined.'
  [[ ! -e $dir/state ]] || die 'the secret outlives the pairing'
  # The panel says so before the agent kept its identity: it is waited for, and missed when it never comes.
  joins() { sleep() { : >"$credentials_file"; }; pair; }
  for first in joins pair; do
    fresh
    command_run "$command" pair || die 'a server that was accepted stopped'
    gave answer '200 {"state":"joined","name":"web-1"}'
    if [[ $first == joins ]]; then
      command_run "$command" joins || die 'the identity of an agent was not waited for'
      told 'web-1 joined.'
    else
      refused command_run "$command" pair || die 'an agent without an identity passes for one that joined'
      told 'the agent did not keep its identity'
      [[ -s $dir/state/secret ]] || die 'the state is lost before the agent kept its identity'
    fi
  done

  # The agent of an earlier run stops before another token is asked for. When it had just joined, it
  # goes on, and the panel is asked whose it is.
  systemctl() {
    printf '%s\n' "$*" >>"$dir/services"
    [[ $* != "${broken:-}" ]] || return 1
    [[ $* != 'stop shipkeep-agent' || -z ${late:-} ]] || : >"$credentials_file"
  }
  stops() { pair; stop_earlier_agent; printf 'asks for a token\n'; }
  while IFS='|' read -r broken late answer expected status words; do
    fresh
    : >"$dir/services"
    command_run "$command" pair || die 'a server that was accepted stopped'
    gave answer '200 {"state":"confirmed","name":"web-1"}' "200 {\"state\":\"$answer\",\"name\":\"web-1\"}"
    ended=0
    command_run "$command" stops || ended=$?
    told "$words"
    [[ $ended == "$status" ]] || die "ended with $ended: $(cat "$dir/said")"
    [[ $(sed 's/ .*//' "$dir/services" | paste -sd ' ') == "$expected" ]] || die "the services were asked $(cat "$dir/services")"
  done <<'AGENTS'
cat shipkeep-agent||confirmed|cat|0|asks for a token
||confirmed|cat stop|0|asks for a token
stop shipkeep-agent||confirmed|cat stop|1|Cannot stop the agent that an earlier run started
|late|joined|cat stop start|0|web-1 joined.
|late|confirmed|cat stop start|1|This server already joined a control plane.
AGENTS

  # What an earlier run started is not in its own way, and only that.
  mkdir -p -- "$dir/proc/1" "$dir/proc/2"
  printf '0::/system.slice/shipkeep-caddy.service\n' >"$dir/proc/1/cgroup"
  printf '0::/system.slice/web.service\n' >"$dir/proc/2/cgroup"
  proc_dir=$dir/proc
  reached=agent
  ours 1 || die 'a service of Shipkeep is in its own way'
  ! ours 1 2 || die 'a service of the person passes for one of Shipkeep'
  reached=
  ! ours 1 || die 'a new server takes a service of another installation for its own'
)
