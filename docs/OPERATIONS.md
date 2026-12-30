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

Pick a monitoring service that runs away from the control plane's host and its provider, and that can check an HTTP address with a header, a TLS certificate's expiry, and heartbeats that must keep coming. It alerts the operator by email and by a push to the phone.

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

- **The bucket** is at another provider than the host, in a region that the privacy policy allows. Both providers are sub-processors, named in the privacy policy and the DPA.
- **Its lifecycle** keeps no archive more than 30 days after it was made, copies kept by versioning included: deleted data must leave the archives within 30 days (ADR 0037, section 3).
- **Its access key** reaches the prefix only. A second key, which can only list and read, serves the drill.
- **The identity** is kept in two offline copies, away from the host and from each other. Losing both loses every backup. If it starts with `AGE-SECRET-KEY-1`, it is of the kind made up to `v0.1.0-beta.3`: replace it ([Back up and restore](INSTALL.md#back-up-and-restore)), and keep the earlier one until the last archive made with it is gone.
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
- **Opens and clicks are not tracked**: turn the provider's tracking off. It would rewrite the links of a password reset and add a remote image to messages that load none.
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

## Settings of a shared control plane

What a public service sets in `.env`, beyond the settings above. A self-hosted installation needs none of them. Each is described where it is defined.

| Setting                                                                                              | Shipkeep Cloud                                                                                                                            | Defined in                                                               |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `SHIPKEEP_QUOTA_*`, `SHIPKEEP_MAX_OWNED_ORGANIZATIONS`, `SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY` | The cloud values of the table in SPEC 8.2                                                                                                 | [SPEC 8.2](SPEC.md#82-quotas-and-abuse-limits)                           |
| `SHIPKEEP_REGISTRY_MAX_BLOB`                                                                         | `2GiB`: one layer pushed past the registry quota at most                                                                                  | SPEC 8.2                                                                 |
| `SHIPKEEP_WIREGUARD_RANGES`                                                                          | `per-organization`, set before any organization but the operator's enrolls a server; it cannot go back to `unique` once two ranges repeat | ADR 0037, `.env.example`                                                 |
| `SHIPKEEP_TERMS_*`, `SHIPKEEP_PRIVACY_*`, `SHIPKEEP_DPA_*`                                           | The published texts, below                                                                                                                | [Terms, privacy policy and DPA](INSTALL.md#terms-privacy-policy-and-dpa) |
| `SMTP_*`                                                                                             | Written on the host, but left unset until the opening, below                                                                              | [Accounts without email](INSTALL.md#accounts-without-email)              |

After a change, `sudo docker compose -f compose.yml up -d`. A malformed value stops the control plane at startup: check `sudo docker compose -f compose.yml ps` and the monitor right after.

## Limits and outliers

- **Once a week**, `usage report --top 20` ([Suspend an account or an organization](INSTALL.md#suspend-an-account-or-an-organization)) lists the heaviest organizations: servers, images, logs of the day, deployments and their limits. An organization near a limit is normal use; one far above its peers is worth a look, as an abuse report would be.
- **Once a month**, `journey report --since <the last one>` says how long new organizations took to their first application online, and at which step the others stopped.
- **A request for more** (more servers, a larger registry) is answered with `organization quota` or `account limit` ([Delete, export and limit](INSTALL.md#delete-export-and-limit)), while there are no plans. Write down who asked, what was given and why: the command's audit event records the change, not the reason.
- **`default`** gives an organization or an account the installation's limit back.

## Abuse reports

Reports arrive at the abuse address the terms give. For each one:

1. **Acknowledge it**, and keep the report with its evidence (links, headers, times), outside the control plane.
2. **Find what it is about.** A report names a domain or an address, which leads to an application and its organization. The operator reads an organization's data only for that purpose.
3. **Decide.** A clear breach of the terms (malware, phishing, spam, attacks on others) suspends the organization at once, with the reason `abuse` or `terms`. Its owners are told by mail, and their account too when the account itself is the problem. A doubtful case gets a message to the owners first, with a delay to answer. An order from an authority uses `legal`.
4. **Never act on a customer's server.** A suspension stops new work; what runs keeps running, as ADR 0037 section 7 says. Content that a server serves is for that server's hosting provider to take down: send the reporter to that provider, whose address the server's IP gives (`whois`).
5. **Answer the reporter**: what was done, without the customer's personal data.
6. **Lift it** with `unsuspend` once the cause is gone, and write down why.

A suspension and its end are audited with their reason code. The written notes say the rest: who reported, what was found, what was decided.

## Requests about personal data

A person may ask for their data, or for their account or organization to be deleted (GDPR articles 15, 17 and 20). The owners can do both themselves from the interface, and the answer should say so. When they write to the privacy address instead:

1. **Check who is asking** before any export or deletion. The request must come from the account's own address. Otherwise, write to the account's address, never to the address the request came from, and act only on the answer from it. For an organization, it comes from one of its owners, as in the interface. Nobody else, family or employer included, gets an account's data without that account's consent or a court order.
2. **Act** with the commands of [Delete, export and limit](INSTALL.md#delete-export-and-limit):
   - An **export** goes to the account's address only, as an attachment or a link that expires. It is deleted from the operator's machine once sent.
   - A **deletion** follows the request. Add `--now` when the person asks for it not to wait the 7 days; the purge then runs after the next nightly backup. An account that alone owns an organization with servers asks for that organization's deletion first; the operator's command removes the servers.
3. **Answer** within one month, as the GDPR requires, and say when the data leaves the backups: within 30 days after the purge.
4. **Keep a note** of the request, the check and the answer, without the exported data.

## The legal documents

The terms, the privacy policy and the DPA are published at one address per version, and their versions set in `.env` ([Terms, privacy policy and DPA](INSTALL.md#terms-privacy-policy-and-dpa)).

- **A new version** is a new address. The previous version stays published, unchanged, since some accounts accepted it.
- **Announce it** by mail to the accounts, and on the status page, with the notice the terms and the DPA give, except for a change the law requires sooner.
- **Apply it** by setting its address and version in `.env`, then `docker compose up -d`. For the terms, every account accepts before doing anything else. For the DPA, each organization does nothing new until an owner accepts, and its running applications keep running.
- **The privacy policy** is information: a new version is linked, not accepted.
- **Sub-processors**, the host's provider, the bucket's, the email provider and the monitor, are listed in the DPA's annex. Adding or replacing one is announced to the organizations' owners with the notice the DPA gives, before the change.

## Opening sign-up

Sign-up stays closed while `.env` has no `SMTP_HOST` ([Accounts without email](INSTALL.md#accounts-without-email)): only accounts created on the machine exist. Open it once the sections above are in place: the limits, the operator commands, the backups with a drill that passed, the monitoring, and the documents that people accept.

1. Check `GET /api/v1/ready` and the monitor: everything green, the last backup and its drill recorded.
2. Set the `SMTP_*` settings, then `docker compose up -d`. `GET /auth/options` now answers `"email": true`.
3. Sign up with a new address at two large mailbox providers. The mail must arrive in the inbox, with SPF, DKIM and DMARC passing.
4. Announce the opening on the status page and the landing page.

To close it again, for example during an attack of sign-ups, remove `SMTP_HOST` and run `docker compose up -d`: existing accounts keep signing in, and nobody can sign up or reset a password by mail until it is set again.

## Procedures

- **Upgrades**: released versions only, as [Upgrade](INSTALL.md#upgrade) says, with a backup first and a notice on the status page. Run the archive drill afterwards.
- **A request about personal data**: [Requests about personal data](#requests-about-personal-data).
- **An incident**: post on the status page what is affected, that running applications keep running, and when the next update comes; post again when it is resolved, with the cause.
- **A disaster**: restore the newest archive onto a new machine ([Back up and restore](INSTALL.md#back-up-and-restore)), point the domain at it, and tell users that changes made since that archive are lost (up to a day of them), that images are built again at the next deployment, and that the history of logs and metrics starts over.

Trial of the short path: never merged.
