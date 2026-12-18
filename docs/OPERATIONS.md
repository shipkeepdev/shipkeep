# Operating a public control plane

What an installation that serves other people needs beyond [the installation](INSTALL.md): Shipkeep Cloud (ADR 0037, section 11), or any control plane whose users are not its operator. A control plane for your own team needs little of it: the nightly backup and its drill are worth having everywhere.

Each setting below is off until it is set, so an installation that sets none of them behaves as before. One change applies to every installation: Docker rotates the containers' own logs.

| Setting                         | What it turns on                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `SHIPKEEP_BACKUP_S3_*`          | The nightly backup to S3, when given to the installer (`shipkeep-backup.timer`)                        |
| `SHIPKEEP_HEARTBEAT_BACKUP_URL` | A heartbeat after each nightly backup that worked                                                      |
| `SHIPKEEP_HEARTBEAT_WATCH_URL`  | The host check every 5 minutes and its heartbeat, when given to the installer (`shipkeep-watch.timer`) |
| `SHIPKEEP_MONITOR_TOKEN`        | `GET /api/v1/health/components`, for a monitor that sends this token                                   |
| `SHIPKEEP_LOG_DRIVER`           | Where the containers' own logs go: `local` (the default) or `journald`                                 |

They live in `.env`, in the installation directory, which is readable by root only. Each heartbeat address is a secret of the monitor: whoever has it can make a heartbeat look alive.

## The external monitor

Pick a monitoring service that runs away from the control plane's host and its provider, and that can check an HTTP address with a header, a TLS certificate's expiry, and heartbeats that must keep coming. It alerts the maintainer by email and by a push to the phone.

**Every minute, from outside:**

- `https://<domain>/api/v1/health` answers 200: the control plane is up.
- `https://<domain>/api/v1/health/components` answers 200 with the header `Authorization: Bearer <SHIPKEEP_MONITOR_TOKEN>`. It says `ok` or `failing` for each dependency, and answers 503 when any is failing:

  | Component         | `ok` when                                              |
  | ----------------- | ------------------------------------------------------ |
  | `database`        | PostgreSQL answers                                     |
  | `jobQueue`        | no job has waited more than five minutes past its time |
  | `registry`        | the registry's API answers                             |
  | `victoriaLogs`    | VictoriaLogs answers                                   |
  | `victoriaMetrics` | VictoriaMetrics answers                                |
  | `agentGateway`    | the agent gateway accepts connections, on port 7443    |

  It says nothing else: no version, address or error. Without the setting the route does not exist (404), and a request without the token, or with another one, gets 401.

- The certificate of `<domain>`: an alert when it expires in less than 14 days. Caddy renews it about 30 days before it expires: an alert means that renewals failed.

**Heartbeats**, which alert when they stop:

- the nightly backup's, `SHIPKEEP_HEARTBEAT_BACKUP_URL`: at most 26 hours apart;
- the host check's, `SHIPKEEP_HEARTBEAT_WATCH_URL`: at most 15 minutes apart.

A heartbeat is one HTTPS GET with no data, within 10 seconds, sent only when what it vouches for succeeded. A failed check and a dead host raise the same alert: the heartbeat stops.

Set the token, then apply it:

```sh
cd /opt/shipkeep
sudo sh -c 'printf "SHIPKEEP_MONITOR_TOKEN=%s\n" "$(openssl rand -hex 32)" >>.env'
sudo docker compose up -d
sudo grep '^SHIPKEEP_MONITOR_TOKEN=' .env    # to copy into the monitor
```

## The host check

`watch.sh`, next to `backup.sh`, checks what the monitor cannot see from outside, then calls `SHIPKEEP_HEARTBEAT_WATCH_URL`:

- less than 80 % of the disk in use where Docker keeps its data, and where PostgreSQL's volume is;
- every container of the control plane running, and healthy when it has a health check; the one-time steps (`kek`, `migrate`, `database-role`) exited without an error.

The installer adds `shipkeep-watch.timer`, every 5 minutes, when it is given `--heartbeat-watch-url`. `journalctl -u shipkeep-watch` says what failed. To add it to an installation, copy `watch.sh` of the release bundle into the installation directory (`install -m 0755`), add `SHIPKEEP_HEARTBEAT_WATCH_URL=https://…` to `.env`, then, as root, with `dir` set to the installation directory:

```sh
dir=/opt/shipkeep
cat >/etc/systemd/system/shipkeep-watch.service <<EOF
[Unit]
Description=Shipkeep: check the disk and the control plane, then send the heartbeat
Requires=docker.service
After=docker.service
[Service]
Type=oneshot
WorkingDirectory=$dir
ExecStart=$dir/watch.sh
EOF
cat >/etc/systemd/system/shipkeep-watch.timer <<'EOF'
[Unit]
Description=Shipkeep: the host check, every 5 minutes
[Timer]
OnCalendar=*:0/5
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now shipkeep-watch.timer
```

## The status page

Fed by the monitor, on a host other than the control plane's and at another provider, so that it stays up when they are down. It shows the control plane, and says during an incident what is known and what users can do. Running applications keep running while the control plane is down: say so.

## Backups

The nightly backup and its bucket are in [Back up and restore](INSTALL.md#back-up-and-restore). For a public control plane:

- **The bucket** is at another provider than the host, in an EU region for Shipkeep Cloud. Both providers are sub-processors, named in the privacy policy and the DPA.
- **Its lifecycle** keeps no archive more than 30 days after it was made, copies kept by versioning included: deleted data must leave the archives within 30 days (ADR 0037, section 3).
- **Its access key** reaches the prefix only. A second key, which can only list and read, serves the drill.
- **The identity** is kept in two offline copies, away from the host and from each other. Losing both loses every backup.
- **Each nightly run is recorded** by the control plane (`backup.sh create --s3 --record`, [Nightly backups](INSTALL.md#nightly-backups)): a purge waits for a backup that began after its request, and a success marks its own run only. The heartbeat comes only when the backup and its record both worked.

**The drills:**

- The archive drill, `backup.sh drill` ([The restore drill](INSTALL.md#the-restore-drill)), runs every month and after each upgrade, on a machine that holds the identity.
- A full restore onto a scratch machine, which re-adopts one test server, runs before the opening, then twice a year: install the same release there, restore the newest archive ([Back up and restore](INSTALL.md#back-up-and-restore)), point a test name at it, and check that the server reconnects.

Write down the date and the result of each, and what was fixed.

## Transactional email

Sign-up and password resets need mail that arrives.

- **The provider** speaks SMTP over implicit TLS (port 465, SPEC 8.1), processes data in the EU, and offers a DPA. It is a sub-processor too.
- **The sending domain**, the domain of `SMTP_FROM`, has:
  - an SPF record that names the provider, for example `v=spf1 include:<provider's domain> -all`;
  - the DKIM records the provider gives;
  - a DMARC record, first `v=DMARC1; p=none; rua=mailto:<reports address>` while reports are read, then `p=quarantine` once SPF and DKIM pass for all of it.
- **Bounces and complaints** are watched in the provider's console, and the addresses that bounce are not sent to again.

Check a message from sign-up in a mailbox at two large providers before the opening: it should arrive in the inbox, with SPF, DKIM and DMARC passing.

## The host

- **SSH** with keys only, from known addresses (`PasswordAuthentication no`). Ports 80, 443 and 7443 open to everyone, 22 to those addresses, nothing else.
- **Security updates** installed automatically (`unattended-upgrades` on Ubuntu), with reboots at a quiet hour.
- **The clock** synchronized (`systemd-timesyncd` or `chrony`): certificates, sessions and the restore's checks compare times.
- **Logs.** The control plane's process logs hold request paths and client addresses. They are kept 14 days at most: send the containers' logs to the journal, and keep the journal 14 days.

  ```sh
  sudo mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nMaxRetentionSec=14day\n' | sudo tee /etc/systemd/journald.conf.d/shipkeep.conf >/dev/null
  sudo systemctl restart systemd-journald
  cd /opt/shipkeep
  sudo sh -c 'printf "SHIPKEEP_LOG_DRIVER=journald\n" >>.env'
  sudo docker compose up -d
  ```

  `docker compose logs` keeps working. With the default `local` driver, Docker keeps the newest 100 MB of each container's log instead, which a quiet installation can take longer than 14 days to fill.

## Procedures

- **Upgrades**: released versions only, as [Upgrade](INSTALL.md#upgrade) says, with a backup first and a notice on the status page. Run the archive drill afterwards.
- **A request about personal data**: export the account or the organization, or delete it, with the commands of [Delete, export and limit](INSTALL.md#delete-export-and-limit). Add `--now` to a deletion when the request asks for it: the purge then runs after the next nightly backup.
- **An incident**: post on the status page what is affected, that running applications keep running, and when the next update comes; post again when it is resolved, with the cause.
- **A disaster**: restore the newest archive onto a new machine ([Back up and restore](INSTALL.md#back-up-and-restore)), point the domain at it, and tell users that changes made since that archive are lost (up to a day of them), that images are built again at the next deployment, and that the history of logs and metrics starts over.
