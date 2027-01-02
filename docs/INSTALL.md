# Installing Shipkeep

> **Status: a prerelease.** A control plane installed with [`v0.1.0-beta.3`](https://github.com/shipkeepdev/shipkeep/releases/tag/v0.1.0-beta.3) runs on a real server with a public certificate, upgraded since to [`v0.1.0-beta.15`](https://github.com/shipkeepdev/shipkeep/releases/tag/v0.1.0-beta.15), from its own web interface or by hand. Two servers of two other providers, attached to it over the internet and joined by the private network, have run applications and databases, with encrypted backups to a real bucket and restores, and a single machine was installed from scratch (see [What has been tested](#what-has-been-tested)). A real mail provider has not been tried yet. Use it on servers you can afford to lose, and please [report](https://github.com/shipkeepdev/shipkeep/issues) where it breaks.

A Shipkeep installation has two kinds of machines:

- **One control plane**: the web UI, the API and PostgreSQL. It runs with Docker Compose, and an installer sets it up, below.
- **One or more servers** that run your applications. Each runs the Shipkeep agent, which connects out to the control plane. The Servers page gives the command that installs it.

One machine can be both: the installer asks whether applications also run on the machine of the control plane, and says yes by default (see [One machine for everything](#one-machine-for-everything)). A separate machine for the control plane stays possible, and is safer when the applications run code you trust less than the control plane.

## What you need

- A Linux machine, amd64 or arm64, with 2 GB of memory or more. On Ubuntu 24.04 the installer adds Docker when it is absent; on another system, install Docker Engine and its Compose plugin first.
- A DNS name pointing at that machine, for example `shipkeep.example.com`.
- Ports **80** and **443** (web UI, HTTPS certificate) and **7443** (agents) reachable from where they are needed.
- No email account. The installer creates the first account itself. An SMTP account with implicit TLS (port 465) is optional: with it, people sign up and reset their password by email (see [Accounts without email](#accounts-without-email)).

> **`v0.1.0-alpha.2` and earlier need an SMTP account**: their installer asks for one, and the first account is created in the browser and confirmed by email. Follow [the guide of that release](https://github.com/shipkeepdev/shipkeep/blob/v0.1.0-alpha.2/docs/INSTALL.md). What follows describes the releases after it.

## Install the control plane

Each release since `v0.1.0-alpha.2` carries a bundle, `shipkeep-control-plane_<version>.tar.gz`: the installer, the two files it installs and the image it runs, by tag and digest. `v0.1.0-alpha.1` has none: [install it by hand](#install-by-hand).

1. On the machine, download the bundle of a release from the [releases page](https://github.com/shipkeepdev/shipkeep/releases), with its signature:

   ```sh
   VERSION=<version>
   BUNDLE="shipkeep-control-plane_${VERSION}.tar.gz"
   curl -fsSLO "https://github.com/shipkeepdev/shipkeep/releases/download/v${VERSION}/${BUNDLE}" &&
   curl -fsSLO "https://github.com/shipkeepdev/shipkeep/releases/download/v${VERSION}/${BUNDLE}.sigstore.json"
   ```

2. Check that the bundle was built by this repository's release workflow for exactly this version, and unpack it only then. The check uses [cosign](https://github.com/sigstore/cosign); the first command downloads version 3.1.4 and deletes it unless its SHA-256 is the one written here. Skip it if `cosign` 3.1 or newer is already installed, and write `cosign` instead of `./cosign`.

   ```sh
   case "$(uname -m)" in
     x86_64) COSIGN=amd64 COSIGN_SHA256=424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa ;;
     aarch64 | arm64) COSIGN=arm64 COSIGN_SHA256=ade83b7aac62e131cacfe96d958948b2150cc9efec46a570a2649b8e27dedad2 ;;
   esac
   curl -fsSLo cosign "https://github.com/sigstore/cosign/releases/download/v3.1.4/cosign-linux-${COSIGN}" &&
   echo "${COSIGN_SHA256}  cosign" | sha256sum --check --strict &&
   chmod +x cosign || rm -f cosign
   ```

   ```sh
   ./cosign verify-blob "$BUNDLE" --bundle "$BUNDLE.sigstore.json" \
     --certificate-identity "https://github.com/shipkeepdev/shipkeep/.github/workflows/release.yml@refs/tags/v${VERSION}" \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com &&
   tar -xzf "$BUNDLE"
   ```

   If cosign stops on `tuf-repo-cdn.sigstore.dev` with `http status code: 403`, it could not read Sigstore's current trusted root: Google refuses the IPv6 addresses of some hosting providers. Give it the trusted root the release's own agents check upgrades with, then run the command above again with `--trusted-root trusted_root.json` after `--bundle "$BUNDLE.sigstore.json"`:

   ```sh
   curl -fsSLo trusted_root.json "https://raw.githubusercontent.com/shipkeepdev/shipkeep/v${VERSION}/agent/internal/upgrade/trusted_root.json"
   ```

   `Verified OK`, then nothing else, means the bundle is unpacked. Any error means it is not: a modified file, a signature for another version or from another workflow, or a missing signature. Do not go on. What this proves: the file is the one that this repository's release workflow signed when it ran for the tag `v<version>`. It relies on GitHub for this page and the SHA-256 of cosign, and on Sigstore for the signature.

3. Run the installer and answer its questions: whether this machine runs applications too (see [One machine for everything](#one-machine-for-everything); the default is yes), the DNS name, the email address and the password of the first account, then on Ubuntu 24.04 with systemd the name of the first organization. The address is the sign-in name, nothing is sent to it. The password has 15 characters or more and is not shown while you type it.

   ```sh
   sudo ./shipkeep-control-plane/install.sh
   ```

4. Open `https://shipkeep.example.com` and sign in with that address and password. Then [back up the key-encryption key](#back-up-the-key-encryption-key).

What the installer does, in order:

| Step     | What it does                                                                                                                                                                                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checks   | Ports 80, 443 and 7443 are free, the DNS name resolves, no earlier installation or its Docker volumes exist, and the installation directory and every directory above it belong to root alone. A refusal here leaves the machine as it was.                                                                           |
| Docker   | On Ubuntu 24.04, installs Docker from Docker's own repository when it is absent, and gives apt the pinned signing key only. Volumes of an earlier installation that show again with Docker stop the run before anything is written.                                                                                   |
| Settings | Writes `compose.yml`, `Caddyfile`, `registry.yml` and `.env` in `/opt/shipkeep` (`--dir` changes it), with two generated database passwords. `.env` is readable by root only.                                                                                                                                         |
| Start    | Downloads the images and starts the stack (see the steps under [Install by hand](#install-by-hand)).                                                                                                                                                                                                                  |
| Timers   | Adds the registry's daily garbage collection, and with the options below the nightly backup and the host check, as systemd timers.                                                                                                                                                                                    |
| Account  | Creates the first account with the command line of the control plane. The password goes to it on standard input, never as an argument or a variable.                                                                                                                                                                  |
| Agent    | On Ubuntu 24.04 with systemd, creates the first organization (asked, or `--organization`) and installs this machine's agent from the control plane image, enrolled over loopback (ADR 0028). It runs no application: no Caddy, no egress proxy, and placement never picks it. On another system this step is skipped. |
| HTTPS    | Waits until `https://<name>` answers with a valid certificate.                                                                                                                                                                                                                                                        |

It never overwrites an installation: run again, it refuses. If the certificate has not arrived after two minutes, it says so and exits with an error while the control plane keeps running; see [Troubleshooting](#troubleshooting). The first account exists by then: do not create it again.

The questions are checked before anything is installed, with rules no wider than the control plane's: the password has 15 to 128 characters on one line, and the address is a name of letters, digits and `_ % + -` joined by single dots, then a domain. An address the installer refuses and the control plane accepts (other punctuation in the name) can be given to an account [created afterwards](#accounts-without-email).

Without a terminal, give the answers as options: `--single-machine yes` or `no`, `--domain`, `--email`, and `--organization` on Ubuntu 24.04 with systemd, where the installer also sets up an agent. The password of the first account is read from standard input, its first line, never from an option. A missing option stops the installer before it changes anything.

For an installation that sends email, add `--smtp-host`, and optionally `--smtp-port` (465 by default), `--smtp-from` and `--smtp-user` (empty when the server asks for no login). The installer then asks for what is missing; without a terminal, give `--smtp-from` and `--smtp-user` too. The SMTP password is read from standard input too, after the password of the first account.

For [nightly backups](#nightly-backups) to an S3-compatible storage, add `--backup-s3-bucket` and `--backup-s3-access-key-id`, and optionally `--backup-s3-endpoint` (the storage's `https://` address, none for AWS), `--backup-s3-region` and `--backup-s3-prefix` (`shipkeep/` by default). The secret of the access key is read from standard input, after the passwords. For an external monitor ([Operating a public control plane](OPERATIONS.md)), `--heartbeat-backup-url` is called after each nightly backup that worked, and `--heartbeat-watch-url` adds a check of this machine every 5 minutes, which calls it when the check passes. Without these options, none of it is set up.

### Install by hand

The installer only automates these steps. They need Docker Engine and the Compose plugin.

1. Pick a release on the [releases page](https://github.com/shipkeepdev/shipkeep/releases). Get its bundle and check it, as in steps 1 and 2 above. Copy `compose.yml`, `compose.single-machine.yml`, `Caddyfile`, `registry.yml`, `.env.example` and the scripts (`backup.sh`, `registry-gc.sh`, `watch.sh`) into one directory, for example `/opt/shipkeep`. The bundle's `compose.yml` names the image of its release, by tag **and digest**. The one in the repository does not: it needs `SHIPKEEP_IMAGE` in `.env`.
2. Copy `.env.example` to `.env` and fill it in. Keep the file private: `chmod 600 .env`.
   - You can check that the image was built by this repository's release workflow, with the reference in the `image` file of the bundle:

     ```sh
     cosign verify "$(cat image)" \
       --certificate-identity-regexp '^https://github.com/shipkeepdev/shipkeep/\.github/workflows/release\.yml@refs/tags/v' \
       --certificate-oidc-issuer https://token.actions.githubusercontent.com
     ```

   - Generate the two database passwords with `openssl rand -hex 32`.
3. Start it:

   ```sh
   docker compose up -d
   ```

   Compose starts PostgreSQL, then runs three one-shot steps, then starts the control plane and Caddy:

   | Step            | What it does                                                       |
   | --------------- | ------------------------------------------------------------------ |
   | `kek`           | Creates the key-encryption key once, in the `keys` volume.         |
   | `migrate`       | Applies the database migrations as the database administrator.     |
   | `database-role` | Creates the restricted login the API uses, and applies its grants. |

4. Check that everything is up:

   ```sh
   docker compose ps
   curl -fsS https://shipkeep.example.com/api/v1/health
   ```

   The three one-shot steps show `Exited (0)`. The first HTTPS request can take a few seconds while Caddy obtains the certificate.

5. Create the first account, then open `https://shipkeep.example.com` and sign in. The command asks for the password without showing it:

   ```sh
   docker compose -f compose.yml run --rm --no-deps control-plane node main.js account create --email you@example.com
   ```

## One machine for everything

When the installer asks **Run applications on this machine too?** and you answer yes (the default, or `--single-machine yes`), it also makes this machine a server (ADR 0021):

- It asks for the name of the first organization (or `--organization`), creates it with the first account as owner, and installs the agent and the server's Caddy from the control plane image, enrolled over loopback with a join token that never shows on the screen.
- The server's Caddy owns ports 80 and 443. The control plane runs without its own Caddy and listens on `127.0.0.1:3000` only, and its registry on `127.0.0.1:5000`; the agent keeps their routes in Caddy (`/v2/` of the control plane's name to the registry, the rest to the control plane), puts them back if Caddy loses them, and refuses that name to applications.
- 0.5 CPU and 1 GiB stay reserved for the control plane: applications are placed in what is left, and a redeployment whose old and new releases do not fit together beside the reservation is refused before anything starts, with the reason.
- Builds from a repository run on this machine, and get their own filesystem as on any server ([below](#add-a-server)): a fifth of the disk that holds `/var/lib` by default. Pass `--build-disk <GiB>` (5 to 4096) to the control plane installer for another size. `--resume yes` keeps the size the interrupted run was given, and takes `--build-disk` to change it (#572).
- PostgreSQL and the API run in `shipkeep-controlplane.slice`, whose memory up to the reservation the kernel reclaims last, and their containers are the least likely the out-of-memory killer picks. Applications run in `shipkeep-workloads.slice`, limited to the rest of the memory, and are the most likely. This is a preference the kernel follows, not a guarantee: under enough pressure it can still reclaim protected memory or stop a process of the control plane.

It needs Ubuntu 24.04 with systemd (the system every server needs), at least 2 CPUs and 3 GiB of memory, cgroup v2 mounted with `memory_recursiveprot` (systemd 247 or later, as on Ubuntu 24.04), Docker's `systemd` cgroup driver (the default with cgroup v2), Docker Engine 29 or later (older engines let other machines of the local network reach ports published on `127.0.0.1`, where the control plane listens, before 28, and cannot accept the private network's firewall mark before 29) and Docker Compose 2.24.4 or later (the first that reads the `!override` of `compose.single-machine.yml`), with ports 3000, 5000 and 7480 free, and room on `/var/lib` for the builds' filesystem and 5 GiB more. The installer checks all of them before it changes anything and refuses the single-machine form otherwise; answer no to install the control plane alone, on any Linux with Docker.

On such a machine, give Docker Compose both files: `sudo docker compose -f compose.yml -f compose.single-machine.yml <command>`, for example to upgrade. The certificate comes from the server's Caddy: `sudo journalctl -u shipkeep-caddy` shows its reasons.

The control plane and the applications then share a kernel: an application that escapes its container reaches the key-encryption key and the database. Use two machines for code you do not trust as much as the control plane.

## Accounts without email

An installation whose `.env` has no `SMTP_HOST` sends no email. Nobody can sign up or ask for a reset link there: the sign-up and "forgot password" requests are refused, and accounts are handled on the machine that runs the control plane. Whoever can run these commands already holds the database and the key-encryption key.

Create an account for someone else. The command asks for a password of 15 characters or more, without showing it:

```sh
cd /opt/shipkeep
sudo docker compose -f compose.yml run --rm --no-deps control-plane node main.js account create --email person@example.com
```

That person signs in with the address and the password, and can change the password afterwards. To give them access to an organization, add them under Members & access, as for any account.

Give an account a new password when its owner lost it:

```sh
sudo docker compose -f compose.yml run --rm --no-deps control-plane node main.js account reset-password --email person@example.com
```

Its sessions and API tokens stop working at once. A second factor stays as it is: the recovery codes of the account are the way back.

To turn email on later, set `SMTP_HOST` and `SMTP_FROM` in `.env`, and `SMTP_USER` and `SMTP_PASSWORD` if the server asks for a login, then run `sudo docker compose -f compose.yml up -d`. The same accounts keep working, and people can then sign up and reset their password by email. `SMTP_FROM_NAME` is the name shown next to the address, `Shipkeep` when it is empty.

## Terms, privacy policy and DPA

Only for an installation that offers its service to other people, as Shipkeep Cloud does (ADR 0037). An installation for yourself or your team leaves these settings empty, and nothing is asked.

Publish each text on your own site, one address per version, so that what someone accepted can always be read again. Then set its address and version in `.env`, both together:

```sh
SHIPKEEP_TERMS_URL=https://example.com/legal/terms/2026-12-18
SHIPKEEP_TERMS_VERSION=2026-12-18
SHIPKEEP_PRIVACY_URL=https://example.com/legal/privacy/2026-12-18
SHIPKEEP_PRIVACY_VERSION=2026-12-18
SHIPKEEP_DPA_URL=https://example.com/legal/dpa/1.0
SHIPKEEP_DPA_VERSION=1.0
```

and run `sudo docker compose -f compose.yml up -d` (on [one machine](#one-machine-for-everything), `sudo docker compose -f compose.yml -f compose.single-machine.yml up -d`).

- **Terms of service.** Sign-up requires accepting them. After a new version, every account accepts it before anything else, existing accounts and accounts created on the server included. Signing out stays possible.
- **Privacy policy.** Linked at sign-up and on the acceptance screen. It is information: nobody is asked to accept it.
- **Data processing agreement.** The owner who creates an organization accepts it for the organization. After a new version, the organization does nothing new until one of its owners accepts it: no deployment, from the interface, the API or a push; no new server, even with a join token issued before; no change of settings. What runs keeps running, and the organization can still be read, exported or deleted.

A new version is a new address and a new version together. Each acceptance is recorded once per version and audited.

## Suspend an account or an organization

The operator of an installation, whoever can run the control plane's commands on its machine, can suspend an account or an organization, for example after an abuse report (ADR 0037). No page of the web interface can. A suspension is reversible: it removes nothing, and never stops a container on anyone's server.

```sh
cd /opt/shipkeep
run() { sudo docker compose -f compose.yml run --rm --no-deps control-plane node main.js "$@"; }
run account suspend --email person@example.com --reason abuse
run account unsuspend --email person@example.com
run organization suspend --id <organization id> --reason terms
run organization unsuspend --id <organization id>
```

- The reason is one of `abuse`, `terms`, `legal`, `request` and `security`. The account, or the organization's owners, see that code, and with email they are told by mail.
- A suspended account cannot sign in, and its sessions and API tokens are refused. The organizations it alone owns are suspended with it. Once it ends, the same sessions and tokens work again.
- A suspended organization can still be read by its members, and exported or deleted by its owners, and nothing else: no deployment, build, server, token or change. Its queued deployments are cancelled; what runs keeps running.
- Each command is audited with the actor `operator`: an organization's in its audit log, an account's as an event of no organization.

Three more commands read and change nothing:

```sh
run usage report --top 20            # the heaviest organizations first: images, logs, servers, deployments, quotas
run journey report                   # how long each organization took to its first application online
run audit system --since 2026-12-01  # the events of no organization, as JSON Lines
```

`journey report` tells where people stop. For each organization, the newest first, it gives the minutes between its creation and the first time a server was asked for, a server was ready, an application was created, a deployment started and one succeeded, then how many deployments failed before that. A `-` is a step nobody reached. It reads the audit log of the installation: nothing is recorded for it, and nothing is sent anywhere.

## Delete, export and limit

The operator also answers the requests the owners can make from the interface, such as a person who asks for their data or for their account to be deleted, and sets limits (ADR 0037). Use the `run` function above, and for an export `exported`, which gives the container no terminal (`-T`): the command refuses to write an export to one. Each change is audited with the actor `operator`.

```sh
exported() { sudo docker compose -f compose.yml run --rm --no-deps -T control-plane node main.js "$@"; }
exported account export --email person@example.com >~/person.json
exported organization export --id <organization id> >~/organization.jsonl
run account delete --email person@example.com --confirm person@example.com
run organization delete --id <organization id> --confirm <its slug>
run account limit --email person@example.com --organizations 5
run organization quota --id <organization id> --registry 10GiB
```

- **An export** is the same JSON (an account) or JSON Lines (an organization) that its owners download, without a secret value, token or key. It is written to standard output only when that is a file or a pipe, never a terminal: send the file to the person who asked. Each is audited, and has no hourly limit.
- **A deletion** takes the account's address again, or the organization's slug, with `--confirm`. At once, the account's sessions, API tokens and links end, or the organization's queued deployments are cancelled and only its owners can still read it. Deleting an organization also removes its servers: their certificates are revoked, and their applications keep running where they are. An account that alone owns an organization is refused: delete that organization first, or have the account hand it over.
- **The purge** is due 7 days later; until then the account, by signing in, or the owners can cancel it. Add `--now` for a request that asks for it: the purge is then due at once. Either way it also waits until a backup that began after the request has succeeded ([Nightly backups](#nightly-backups)). That backup still holds the data, and its deletion request with it: restoring it brings the request back, and the purge runs again. Archives older than the request keep the data until the bucket's lifecycle removes them, 30 days at most with the rule [The bucket](#the-bucket) shows. An installation that never recorded a backup has none to wait for. Due purges run every hour.
- **A limit** replaces the installation's for one account or organization; `default` gives the installation's back. `--organizations` is the number of organizations the account may own. `organization quota` sets one quota at a time: `--servers`, `--deployments` (an hour) and `--api_requests` (a minute) are counts, `--registry` and `--logs` (a day) are bytes, or a size with `KiB`, `MiB`, `GiB` or `TiB`. A limit lowered below what is used removes nothing: new work waits until the use is under it.

## Add a server

Each server needs a fresh Ubuntu 24.04 (amd64 or arm64) with `curl` and `sudo`, free ports 80 and 443 (and 7480 on loopback), UDP port 51820 free for the private network between servers (ADR 0033), and outbound access to the control plane on ports 443 and 7443, and to `github.com` while it installs (the builder's BuildKit, below). The control plane never connects to it. An existing Docker must be Docker Engine 29 or later. If `/etc/docker/daemon.json` exists, it must not set a proxy (`proxies`, `http-proxy`, `https-proxy`, `no-proxy`): the installer refuses it. It must also be readable by everyone, in a directory everyone can search, and set `bridge-accept-fwmark` to nothing else than `0x1000000/0x1000000`; Docker must write its firewall rules (not `"iptables": false`) (below).

New in `v0.1.0-beta.13`; an older control plane gives a command and [a token to paste](#with-a-join-token).

1. In the web UI, open **Servers** and choose **Add a server**, then **Copy the command**. Run it on the server, with an account that can use `sudo`. It holds no secret, and works for an hour, for one server.
2. The command downloads the installer from your control plane and checks its SHA-256. If the checksum does not match, nothing runs. **Read the script** opens the same file: it is [`deploy/install.sh`](../deploy/install.sh) of your version, byte for byte.
3. The installer looks at the server first. When something is in the way, such as a port in use, [it says what, and helps](#when-the-server-is-not-ready). Then the terminal shows a code of six letters in a frame, such as `KTR-HXB`, and waits. Nothing is installed yet.
4. The page shows the server: what it says of itself, and the address its request came from. Type the code, check the name and the public address, and confirm with your password, and your second factor if your account has one.
5. The installer adds Docker (when absent) and Caddy, creates the `shipkeep-agent`, `shipkeep-caddy`, `shipkeep-egress` and `shipkeep-build` services and starts them. The page and the terminal follow each step, then the page checks that the internet reaches the server. You can close it: the installation goes on.

**Why a code?** It proves that the server on the page is the one whose terminal you read. The page never shows it. If a server you do not know appears there, choose **This is not my server: refuse it**: the code of your terminal can only accept yours. After five wrong codes, the command stops working, and nothing is installed.

**If the installation stops**, the terminal says why, with the end of its log, and the page says where. Since `v0.1.0-beta.15`, the whole log is `/var/log/shipkeep-install.log`, which `root` alone reads. Settle it, then run the same command again: it goes on from there. For an hour after the confirmation, it asks for nothing more; after that, make another command, which also goes on from what is already installed.

### When you create the server

Most hosting providers run a script the first time a server starts, and call it cloud-init, user data or a startup script. In **Add a server**, choose **Another provider**, copy the script and paste it there, with Ubuntu 24.04 as the system. Create the server within the hour that the page shows.

The server then runs the same command by itself, and waits for its code. Nobody has its terminal open, so read the code at the end of its log, over SSH or in the console of your provider's site:

```sh
sudo tail /var/log/cloud-init-output.log
```

A provider keeps the scripts it is given, which is why this one holds no secret. When something on the server is in the way, the log says what and nothing is installed: settle it, then run the command from **I have a server** there.

A new server often installs its own updates while it starts. The installer waits for them, 15 minutes at most.

### With a join token

For a script. In **Servers**, open **Add a server**, then **Use a token instead**, type your password and choose **Create a join token**. The token is shown once and expires after 15 minutes. Run the command of that page on the server, and paste the token when it asks: its input is hidden, and it never appears in the command. The server then takes its host name, and you set its public address on its page.

### When the server is not ready

New in `v0.1.0-beta.13`: before it, the installer stopped at the first thing in its way.

A new server that serves nothing else is the simplest. On any other, the installer first lists everything in its way, before it installs anything. At the terminal, it then asks:

- **A port in use** (80, 443, 7480, or UDP 443 and 51820). The list gives the command that shows what uses it. When a service of the system holds it, the installer names it and offers to stop it, now and when the server starts. What that service serves goes offline. Its files stay, and the installer prints the command that brings it back. It never offers to stop Docker, whose containers hold ports too, nor SSH.
- **A package source that changed its name.** Ubuntu refuses to refresh its package lists until someone accepts it. The installer shows the change and offers to. When the source changed its release instead, it only shows it.
- **The server's own firewall** (`ufw`), when it keeps visitors out of ports 80 and 443: the installer offers to open them.
- **The rest**, such as a Caddy already there, a disk too small or an old Docker, it explains. Fix it from another terminal, then press Enter: it checks again.

Every answer is no unless you type `y`. Nothing is ever removed. Without a terminal, in a script for example, the installer asks nothing: it prints the list and stops.

It cannot see a firewall in front of the server, at your provider: open the two ports there yourself, as below.

### Open ports 80 and 443

Visitors reach your applications on TCP ports 80 and 443. Two firewalls can close them, and an application then runs perfectly while its page never loads:

- **The server's own**, often `ufw`. `sudo ufw status` shows it, and `sudo ufw allow 80,443/tcp` opens the two ports.
- **Your provider's**, set in its web console: the "firewall", "security group" or "network rules" of the server. Allow incoming TCP 80 and 443 from everywhere. Nothing on the server shows that this one exists.

New in `v0.1.0-beta.13`: once the server has its **Public address**, its page says under **From the internet** whether the two ports answer, and the page of an application says when it runs behind a closed one. The control plane asks, by opening a connection from where it runs. It does not ask its own machine, since that connection would cross no firewall.

### What it sets up

Docker pulls every image through `shipkeep-egress`, a proxy on `127.0.0.1:7480` that connects only to public addresses over HTTPS, and an nftables table, `inet shipkeep_egress`, keeps the Docker daemon off the server's loopback (ADR 0023). This holds for every pull of this Docker daemon, including any you run yourself. The installer restarts Docker once to apply it, so containers already running restart with it.

- Before each pull, the agent checks that Docker still goes through the proxy. If a later change to `daemon.json` or to another drop-in of `docker.service` sets a proxy, the deployment fails, saying that Docker does not go through its egress proxy. Remove that setting and restart Docker.
- The Docker daemon runs in its own slice, `shipkeep.slice`. `nftables.service` loads the guard together with `/etc/nftables.conf` whenever it starts, reloads or stops. Do not flush the whole ruleset by hand (`nft flush ruleset`): it removes the guard until Docker starts again (`sudo systemctl restart docker`).
- Registries on a private network are not supported yet.
- A server installed before this change has neither the proxy nor the guard. Its agent keeps pulling as before until it is upgraded; an agent from this release refuses to pull on it. Install the server again to get them.

Builds from a repository run on the server that runs the application, in `shipkeep-build`: rootless BuildKit (ADR 0030), as the `shipkeep-build` account, which is in no group that reaches Docker.

- The installer downloads BuildKit's official release from GitHub and checks it against a SHA-256 written into the installer, which is itself checked by its own digest. It installs `rootlesskit`, `slirp4netns`, `uidmap` and `git` from Ubuntu, and gives the account 65536 subordinate ids after every range already given.
- A build reaches public addresses only, on any port. The `build` chain of `inet shipkeep_egress` refuses loopback, private, shared and link-local ranges (cloud metadata included), and the server's own addresses except port 443, where its Caddy serves only what the internet sees. The name servers of `/etc/resolv.conf` stay reachable on port 53.
- Builds run in `shipkeep-build.slice`, at most half the memory, and are the first the kernel kills.
- Builds have a disk of their own: `/var/lib/shipkeep-build.img`, an ext4 image that the installer mounts on `/var/lib/shipkeep-build`. Builds never hold more than its size: a fifth of the disk that holds `/var/lib`, between 10 and 100 GiB, or less on a short disk. That size is a limit, not a reservation: the image takes little at first (about 70 MiB for 10 GiB, 130 MiB for 20 GiB), grows as you build, and gives the space back when the builds' cache goes. Pass `--build-disk <GiB>` (5 to 4096) for another size; the installer refuses before it changes anything when `/var/lib` lacks that size and 5 GiB more. BuildKit keeps its cache there, within 70 % of it, and the agent the copy of the repository a Railpack build reads. A build that fills it fails with "no space left on device". Applications and databases come first on the server's disk: when it runs short, the agent removes the builds' cache, and refuses or stops a build that would still take their room. The server's page says how much of the disk builds take. To give builds a disk of your own, mount it on `/var/lib/shipkeep-build`, empty, before running the installer: it is used as it is. An existing builds filesystem is kept: `--build-disk` applies to a new one only.
- The agent holds two capabilities, and no other, for the private network: `CAP_NET_ADMIN` for the network between servers (ADR 0033) and `CAP_NET_BIND_SERVICE` for the internal DNS on port 53 of each environment's gateway (ADR 0034). It sets that network up itself, starting with its firewall table, `inet shipkeep_mesh`. When a server has a public address, let UDP 51820 in from your other servers: in a cloud firewall or a router, which the installer cannot open.
- Docker drops forwarded traffic to ports that are not published, and the agent's table lets some through between the containers of one environment on different servers (ADR 0034). The installer therefore sets `"bridge-accept-fwmark": "0x1000000/0x1000000"` in `/etc/docker/daemon.json`: Docker accepts the packets with that mark, which only the agent's table sets. It creates the file when absent, or adds that key after the others and keeps every other byte, its mode and its owner. It checks the result with `dockerd --validate` before it writes the file, and on a new server before it installs Caddy, though it may have installed Docker by then; after Docker restarts, it checks that Docker's firewall rules hold the mark. A file it cannot read as one JSON object, or that sets the key to another value, is refused with what to fix, and so is a Docker that writes no firewall rules. To undo it, remove the key and restart Docker: the private network then stays off on that server.
- An application server installed before the private network or its internal DNS gets both capabilities and the mark with `--migrate yes` on the installation command, and a single machine from the control plane installer with `--migrate yes`, the same way as the builder. Docker restarts once if it did not accept the mark yet, so running containers restart with it. Until then its agent logs once what it lacks, and the server creates no network for the private network while its applications keep running.
- An application server installed before builds gets the builder with `--migrate yes` on the installation command. A single machine gets it from the control plane installer, with `--migrate yes` too ([Upgrade](#upgrade)). Until then, builds there fail with "The server's builder does not answer".

On failure, `journalctl -u shipkeep-agent` (or `-u shipkeep-egress` for a refused pull, `-u shipkeep-build` for a build) on the server says why. The installer refuses a server that already has Shipkeep or Caddy; [`deploy/README.md`](../deploy/README.md) lists what to remove to start over.

## Back up and restore

`backup.sh`, next to `compose.yml`, saves what the control plane cannot recreate: its database, which holds the certificate authority and every secret, and the key-encryption key those secrets are encrypted with (ADR 0026). The archive is encrypted to a key pair that you keep off this server. Run it with `sudo` from the installation directory. An installation made before this script existed takes it from the release bundle.

Once, create the key pair:

```sh
sudo ./backup.sh keygen backup-identity.txt
```

Copy `backup-identity.txt` to a password manager or another place that is not this server, then delete it here. Whoever holds it can read every backup and every secret in it, and a restore needs it. The server keeps only what making backups needs, in the `keys` volume: the public key they are encrypted to, and a key derived from the identity that authenticates each archive. A restore refuses an archive it does not authenticate, so someone who knows the public key and can replace an archive where you keep it still cannot have it restored. Running `keygen` again replaces that pair for the backups that follow; earlier archives open with the identity they were made for.

The key pair is age's hybrid kind, which a future quantum computer cannot open either (identities that start with `AGE-SECRET-KEY-PQ-1`). Up to `v0.1.0-beta.3`, `keygen` made an earlier kind (`AGE-SECRET-KEY-1`). Such a server keeps backing up, and each backup says to replace the key: run `sudo ./backup.sh keygen backup-identity-2.txt`, copy that file off this server like the first one, and keep the first identity for as long as you keep the archives made with it. To open an archive by hand, the `age` tool must be 1.3 or later.

Create a backup, then copy it off this server:

```sh
sudo ./backup.sh create shipkeep.age
```

The archive is written under the name given, with the time and a random part added: `shipkeep-20261123-100000-3f9a1c2e.age`. The script prints that path, alone on its standard output, for a script that copies it elsewhere. A restore asks for that exact name, so no two archives ever share one, even with a fixed name such as `daily.age` in a cron line. Delete old archives by age, not by name, for example with `find /var/backups/shipkeep -name 'daily-*.age' -mtime +7 -delete`.

`pg_dump` runs in the PostgreSQL container and streams through the encryption. No plaintext dump is written to disk.

To send backups to S3 instead, or as well, set the `SHIPKEEP_BACKUP_S3_*` settings in `.env` (`.env.example` lists them). They work with any S3-compatible storage: AWS, Backblaze B2, Cloudflare R2, Scaleway, Wasabi or MinIO. Give the access key the right to write, read, list and delete objects under the prefix, then check the settings:

```sh
sudo ./backup.sh check
sudo ./backup.sh create --s3    # streams straight to the storage; the archive is never a file here
sudo ./backup.sh list
```

The archive is encrypted before it leaves this server, and the container that uploads it never sees the key. An archive is never replaced. If a backup fails after its upload, the script deletes what it stored, or names it for you to delete when it cannot.

### Nightly backups

An installation given an S3 destination by the installer has `shipkeep-backup.timer`. Every night, between 02:00 and 02:30 UTC, or at boot when the machine was off then, it runs `backup.sh create --s3 --record`. Once a backup worked, and only then, it calls `SHIPKEEP_HEARTBEAT_BACKUP_URL` when `.env` sets it, so that a monitor notices the nights without one. It needs the backup key: run `keygen` once, as above. `systemctl list-timers shipkeep-backup.timer` shows the next run, `journalctl -u shipkeep-backup` how the last ones went, and `systemctl start shipkeep-backup.service` runs one now.

With `--record`, the backup tells the control plane about itself, in that one command: `node main.js backup started` before the dump, in a container of the control plane, which answers the run's id, then `node main.js backup succeeded --run <id>` once the archive is stored. Each is audited. A success marks its own run only, so two backups at once, the timer's and one run by hand, never vouch for each other. A purge waits for a backup recorded this way that began after its request ([Delete, export and limit](#delete-export-and-limit)): that archive holds the data and the request together, so restoring it purges again. Older archives keep the data until retention removes them. A start that cannot be recorded does not stop the backup: the archive is stored, but no success is recorded for it, and the command fails at the end, without the heartbeat.

To add it to an installation, set the `SHIPKEEP_BACKUP_S3_*` settings in `.env`, check them with `./backup.sh check`, and copy `watch.sh` of the release bundle next to `backup.sh` if it is not there (`install -m 0755`): it sends the heartbeat. Then, as root, with `dir` set to the installation directory:

```sh
dir=/opt/shipkeep
cat >/etc/systemd/system/shipkeep-backup.service <<EOF
[Unit]
Description=Shipkeep: back up the control plane to the S3 destination
Requires=docker.service
After=docker.service
[Service]
Type=oneshot
WorkingDirectory=$dir
ExecStart=$dir/backup.sh create --s3 --record
ExecStartPost=$dir/watch.sh heartbeat backup
EOF
cat >/etc/systemd/system/shipkeep-backup.timer <<'EOF'
[Unit]
Description=Shipkeep: the backup to the S3 destination, nightly
[Timer]
OnCalendar=*-*-* 02:00:00 UTC
RandomizedDelaySec=30min
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now shipkeep-backup.timer
```

systemd runs `ExecStartPost` only once `ExecStart` succeeded. A unit written before `--record` existed backs up without telling the control plane: write it again as above, then run `systemctl daemon-reload`. On a machine without systemd, a line in root's crontab (`sudo crontab -e`) does the same:

```text
0 2 * * * cd /opt/shipkeep && ./backup.sh create --s3 --record && ./watch.sh heartbeat backup
```

### The bucket

Keep the archives at another provider than this machine's, so that one incident does not take both.

- **The access key** can write, read, list and delete objects under the prefix, and nothing else. Whoever holds it can delete backups.
- **Versioning or object lock** keeps a deleted archive recoverable for a while: turn one on. `backup.sh` never replaces an archive.
- **A lifecycle rule** deletes archives once they are old enough, and the copies versioning keeps after them. With S3's lifecycle, for archives gone at most 30 days after they were made, and recoverable for 7 days after a deletion:

  ```json
  {
    "Rules": [
      {
        "ID": "shipkeep-archives",
        "Status": "Enabled",
        "Filter": { "Prefix": "shipkeep/" },
        "Expiration": { "Days": 23 },
        "NoncurrentVersionExpiration": { "NoncurrentDays": 7 }
      }
    ]
  }
  ```

  Backblaze B2 says the same with a lifecycle rule of the prefix: 23 days from uploading to hiding, 7 from hiding to deleting.

- **A second key, which can only list and read,** serves [the drill](#the-restore-drill).

### The restore drill

A backup is known to work once it has been restored. `backup.sh drill` restores an archive into a throwaway PostgreSQL and checks it, and never touches an installation. Run it on a machine that holds the identity, which this server never does: a Linux machine with Docker, such as a workstation or a scratch VM. It refuses to run where it finds an installation's directory, its volumes or its containers.

1. Unpack there the bundle of the release the installation runs, or a later one, as in [Install the control plane](#install-the-control-plane), steps 1 and 2.
2. For archives in S3, write the settings of the destination in `shipkeep-control-plane/drill.env`, one `NAME=value` per line, without quotes, with a key that can list and read, and keep it to yourself (`chmod 600 drill.env`). Nothing but these settings is accepted:

   ```text
   SHIPKEEP_BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com
   SHIPKEEP_BACKUP_S3_REGION=eu-central-003
   SHIPKEEP_BACKUP_S3_BUCKET=example-shipkeep-backups
   SHIPKEEP_BACKUP_S3_PREFIX=shipkeep/
   SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID=<a read-only key id>
   SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY=<its secret>
   ```

3. Run it as a user who can use Docker, with the newest archive of that destination, one of them, or a file:

   ```sh
   ./shipkeep-control-plane/backup.sh drill backup-identity.txt
   ./shipkeep-control-plane/backup.sh drill backup-identity.txt s3:shipkeep-20261218-021403-3f9a1c2e.age
   ./shipkeep-control-plane/backup.sh drill backup-identity.txt shipkeep-20261218-021403-3f9a1c2e.age
   ```

It:

1. fetches the archive into a private temporary directory;
2. checks it as a restore does: who made it, its name, every chunk;
3. starts a PostgreSQL of the image the bundle pins, without a network, and restores the archive into it. Owners and grants are left out: they name the installation's roles, which a real restore has;
4. runs the restore's checks: the archive's migration, at least one account, no audit event later than the archive;
5. prints `The drill passed:` with the archive's time and migration, and the number of organizations, accounts, servers and applications it holds;
6. removes the container, its volume and the archive, whatever happened, an interruption included.

It stops at the first failure, with an error that names it. [Operating a public control plane](OPERATIONS.md#backups) says how often to run it.

Restore into a fresh installation of the same version or a later one, on the same domain:

1. Install the control plane on the new machine with the installer.
2. Copy the archive and the identity file there.
3. Run:

```sh
sudo ./backup.sh restore shipkeep-20261123-100000-3f9a1c2e.age backup-identity.txt
# or, from the S3 destination (the same settings in .env):
sudo ./backup.sh restore s3:shipkeep-20261123-100000-3f9a1c2e.age backup-identity.txt
```

It asks you to type `replace`, then:

1. stops the control plane;
2. restores the database into a new one, and checks it against what the archive says: the schema it was at, at least one account, and no audit event more than five minutes later than the backup. A database that does not match is dropped, and nothing else changes. An archive made before this check names the newest migration of the image that made it, not its database's: when it was taken during an upgrade, as [Upgrade](#upgrade) says to, its database is behind that migration, and the check accepts it, as long as the database is not ahead. Then it records the restore in each organization's audit log (`instance.restored`, with the archive's name and creation time), and the new database takes the place of the current one. The current one is kept as `shipkeep_before_restore_…`, to drop once you are satisfied (the script prints the command);
3. replaces the key-encryption key, keeping the previous one beside it (and the one of a rotation that was cut short), and keeps backing up to the identity you restored with;
4. starts everything again, which applies the migrations of this version.

Restore an archive under the name it was created with. The archive records that name. Before it changes anything, the restore checks the whole archive, and refuses one that was changed, one that the server of this identity did not make, and one created under another name. Someone who can write where archives are kept can therefore not put another archive in the requested one's place: every archive's name is its own, since `create` adds the time and a random part to it, to a file as to an object in S3. Archives made before that (`v0.1.0-alpha.8` and earlier) kept the name given, so an older one under a name used again passes. An archive renamed since is refused: give it back its name. Archives made before this check (`v0.1.0-alpha.7` and earlier) have no name, and this protection does not apply to them: the restore warns that it cannot tell which archive it is, and prints the time it was made. Check that it is the one you meant.

Point the domain to the new machine: the servers reconnect on their own, with the identity they already have. A server whose certificate was renewed after the backup was made (every 20 days) presents one the restored installation does not know, and is refused. **Servers** then lists it under _Servers to re-adopt_. An administrator who recognizes it chooses **Re-adopt**, checks on that server that the serial shown is its certificate's (the page gives the command), and gives their password: the same server comes back with its applications, which kept running meanwhile. If another certificate takes its place before the confirmation, nothing is re-adopted and the page asks for a new check. An agent of `v0.1.0-alpha.7` or earlier connects once it is restarted on that server (`sudo systemctl restart shipkeep-agent`); later ones connect within 5 minutes. Everyone signs in again: the restore ends every session.

**The agent of the new machine.** Its installer enrolled it in the installation it set up first, whose certificate authority the restore replaced, so it does not connect, and the restored installation still names the lost machine as its own. Enroll it in the restored installation, from the directory where you unpacked the bundle, with the identifier of the organization that lists the lost machine on its **Servers** page (it follows `/orgs/` in the address of its pages):

```sh
sudo ./shipkeep-control-plane/install.sh --rejoin <organization id>
```

It changes the agent's settings and credentials, and nothing else. Once the lost machine shows as `down` on **Servers**, open it there and remove it in its **Danger zone**, by typing its name: from then on, the control plane is upgraded from the interface through the agent of the new machine.

The restore brings back the installation as it was when the backup was made. A password changed since then is the previous one again, an API token revoked since is valid again, and a member removed since is back. After a compromise, change those passwords, revoke those tokens and remove those members again. A backup from a newer version is refused. Sessions come back with the database, ended: everyone signs in again. Deployments made after the backup are unknown to it, but their containers keep running on the servers: each of them makes one deployment of that application fail, in turn, saying that another container already has its name, and each of those containers keeps running. A server's page lists them under _Untracked containers_, and an administrator removes each one there, by typing its name. Its volumes stay ([#501](https://github.com/shipkeepdev/shipkeep/issues/501)). Metrics, Caddy's certificate and the `.env` settings do not: the SMTP settings are typed again.

If a step fails, the script says what state it left and stops there, with the control plane stopped. Until the restored database takes the place of the current one, the current one is unchanged. If the key step fails after that, the restored database is in place, and the key file holds this installation's key or the restored one, never neither: run the restore again before starting the control plane. The previous database is kept under the name the script prints.

### Back up the key-encryption key

The `kek` step prints `Back it up: it cannot be recreated.` The archive above holds the key. To keep a copy of the key alone as well:

Run this command, and the `docker compose` commands of the next sections, from the installation directory: `/opt/shipkeep` when the installer made it. After the installer, run them with `sudo`, also when your user can use Docker: `.env` is readable by root only, and it is edited as root.

```sh
docker compose run --rm --no-deps -T kek node -e "process.stdout.write(require('node:fs').readFileSync('/var/lib/shipkeep/kek').toString('base64'))"
```

Store the output in a password manager or another place that is not this server. Do not put it in a file next to the database backups.

### Replace the key-encryption key

Replace it when someone who could read it should not any more: a person who administered this server has left, or a copy of the key was lost. Run this from the installation directory:

```sh
sudo ./backup.sh rotate-key
```

The web interface closes for a moment, and applications keep running. Every secret is then under the new key, and nothing is typed again. If the command is stopped, it starts the control plane again: run it once more to finish. After a power cut, the web interface stays closed until you do.

Then:

1. Make a [backup](#back-up-and-restore). The archives made before still open with your identity: each holds the key of its time.
2. If you keep a copy of the key alone, replace it, as [above](#back-up-the-key-encryption-key).
3. The previous key stays beside the new one, as `/var/lib/shipkeep/kek.before-rotation-<time>` in the `keys` volume. It opens only the copies of the database made before, outside `backup.sh`. Once you need none, delete it, with the name the command printed:

   ```sh
   sudo docker compose run --rm --no-deps -T kek rm /var/lib/shipkeep/kek.before-rotation-<time>
   ```

For 7 days after an upgrade, the command refuses: the upgrade can still be undone, with a copy of the database that only the previous key opens. It says how to go on without waiting.

**If the key and a copy of the database leaked together,** a new key does not take back what was read: also replace the secrets themselves, at the services they open, then in Shipkeep.

## Upgrade

**From the interface.** On Ubuntu 24.04 with systemd, an owner of the organization that has the control plane's server opens **Servers**, then that server. When a newer release is out, its page names it, links to its notes and has the button **Upgrade to …**, which asks for the server's name. The server's agent downloads the release and checks its signature, then the machine does what is described below, with the same way back. The interface closes for a minute or two; the page waits, comes back by itself and says how it ended. An installation made with `v0.1.0-beta.3` or earlier is upgraded by hand once first, then its agents with **Upgrade agents**: the next upgrades can start from the interface. A prerelease is offered only to an installation that runs one.

**By hand.** Download the bundle of the new release and check it, as in steps 1 and 2 of [Install the control plane](#install-the-control-plane). Then, from the directory where you unpacked it:

```sh
sudo bash shipkeep-control-plane/upgrade.sh --dir /opt/shipkeep
```

It sets up a service, `shipkeep-upgrade`, which does the work while the command shows its progress: closing the terminal stops nothing. The service downloads the images while the installation keeps running. Then it closes the web interface, copies the database, and starts the new release apart from everyone, to check it. A release that works is opened; the whole takes a minute or two. **When the check fails, it puts the database and the files back and starts the release you had.** Applications keep running throughout. Servers reconnect by themselves.

- **If it stops halfway,** because the machine lost power, the service finishes it a minute after the next boot: a release that was checked is opened, any other is undone. If only its process was killed, by the out-of-memory killer for example, systemd starts it again a minute later and it does the same (systemd 244 or later, as on Ubuntu 24.04; older ones wait for the next boot). That comes with the service of 0.1.0-beta.7 or later, which an upgrade by hand installs; an upgrade from the web interface keeps the service it finds. To install it without upgrading, run once, from the verified bundle of the release that runs: `sudo bash shipkeep-control-plane/upgrade.sh --enable --dir /opt/shipkeep`. To finish an upgrade at once: `sudo systemctl start shipkeep-upgrade`.
- **Once the new release is open, nothing is taken back by itself,** since people use it. If you want the release of before after all, you have 7 days for `sudo /usr/local/libexec/shipkeep-upgrade --go-back`. It puts back that release **with its data of that time**, and asks you to type `go back`. What was written since is set aside for 7 days, in the database `shipkeep_failed_upgrade_<time>`.
- **The copy of the database** stays 7 days in PostgreSQL, as `shipkeep_before_upgrade_<time>`, and the files of before in `/opt/shipkeep/upgrades`. The disk needs room for that copy, and the service checks it first.
- **A file you changed** in the installation directory is replaced by the one of the release. The service names it, and yours is in `/opt/shipkeep/upgrades/<time>`. On an installation that comes from a beta, it cannot tell which files you changed: look there if you changed one. `.env` is never changed.
- **A backup under way** is waited for, up to an hour; a backup started during an upgrade waits for its end.
- **It is not a backup.** The copy is on the same disk. Keep your [backups](#back-up-and-restore).
- **On a separate control plane machine or on [one machine for everything](#one-machine-for-everything),** the command is the same.

`journalctl -u shipkeep-upgrade` shows what the service did. Since the bundle's `compose.yml` names the image of its release, the line `SHIPKEEP_IMAGE` that earlier installers wrote in `.env` is no longer read.

When `net`, the container that holds the published ports, is created again by a release that changes it, the ports close for a few seconds. VictoriaMetrics keeps 30 days of metrics in its own volume, `victoriametrics-data`; it is not in a PostgreSQL backup, and losing it loses that history only (ADR 0024). VictoriaLogs keeps 30 days of application logs in `victorialogs-data`, likewise (ADR 0029). Once the disk is 80 % full it drops its oldest days, and below 1 GiB free it accepts no new line, so that logs never take the space PostgreSQL needs. The registry keeps the images builds push in `registry-data` (ADR 0030); they are not in the backup either, since each one can be built again from its commit.

Three minutes after it starts, the control plane looks for idle sessions of its database role that began before it did, idle in a transaction included (#626). Most likely a previous control plane left them: within those three minutes, a session drained normally has ended, and one that lost its network too, unless the keepalive settings of the `postgres` service are not in effect. It then logs `idle PostgreSQL sessions of this role began before the control plane started`, with their number and the age of the oldest, never their addresses. Each one holds a connection slot until it ends. To list them, with the time of the upgrade in UTC:

```sh
docker compose exec postgres psql -U shipkeep_admin -d shipkeep -c "SELECT pid, application_name, state, backend_start, state_change FROM pg_stat_activity WHERE usename = 'shipkeep_app' AND datname = current_database() AND state LIKE 'idle%' AND backend_start < '2026-12-11 09:00:00+00'"
```

`SELECT pg_terminate_backend(pid)` with the same condition ends them. The running control plane's own sessions are named `shipkeep-control-plane-` followed by 12 hexadecimal characters, new at each start, and began after the upgrade. Only one control plane runs per installation; if you started another process with the same role yourself, make sure it is not among them first. The control plane also writes, every minute, `shipkeep_postgres_idle_sessions` and `shipkeep_postgres_oldest_idle_seconds` (label `role`) to VictoriaMetrics, so an alert can catch slots leaking at any other time.

**Nightly backups.** If `/etc/systemd/system/shipkeep-backup.service` does not run `backup.sh create --s3 --record`, write it again as [Nightly backups](#nightly-backups) shows, after `docker compose up -d`: until then the control plane learns of no backup, and a purge waits for none.

**From `v0.1.0-alpha.7` or earlier**, also add the timer of the registry's nightly garbage collection (ADR 0030), which only the installer writes. Run this once as root, after `docker compose up -d`, with `dir` set to the installation directory:

```sh
dir=/opt/shipkeep
cat >/etc/systemd/system/shipkeep-registry-gc.service <<EOF
[Unit]
Description=Shipkeep: free the layers of the images the registry no longer keeps
Requires=docker.service
After=docker.service
[Service]
Type=oneshot
WorkingDirectory=$dir
ExecStart=$dir/registry-gc.sh
EOF
cat >/etc/systemd/system/shipkeep-registry-gc.timer <<'EOF'
[Unit]
Description=Shipkeep: the registry garbage collection, daily
[Timer]
OnCalendar=*-*-* 03:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now shipkeep-registry-gc.timer
```

To try it once, `systemctl start shipkeep-registry-gc.service` runs it, and `journalctl -u shipkeep-registry-gc` shows how it went. The registry refuses pushes for the minute it runs.

A server's agent can replace itself with a signed release (ADR 0028). After a control plane upgrade, from the interface or by hand, **Servers** lists the agents that run an older release, and **Upgrade agents** upgrades them to the control plane's version, one server at a time. The first server that fails stops the rollout, and the page names it with the reason.

- **How it goes.** The agent checks the release's signature and keeps its running binary as `/var/lib/shipkeep/bin/shipkeep-agent.previous`. It restarts on the new one, which has 5 minutes to reach the control plane. A new binary that fails 3 starts is replaced by the previous one, and `journalctl -u shipkeep-agent` says that the upgrade was rolled back.
- **Builds, on servers installed before `v0.1.0-alpha.8`.** Upgrading an agent does not install the builder (ADR 0030) or the builds' filesystem. Such a server deploys images as before. A build there fails with "The server's builder does not answer". On each server that builds Git applications, run the migration below: it adds both. On a single machine, the control plane installer runs it ([#569](https://github.com/shipkeepdev/shipkeep/issues/569)). Once `docker compose up -d` has started the new release, run the installer of the new bundle, from the directory where you unpacked it, with the installation's directory:

  ```bash
  sudo bash shipkeep-control-plane/install.sh --dir /opt/shipkeep --migrate yes
  ```

  It takes the server installer and the agent of the image that runs, and migrates this machine's server part as described below. It asks for no join token. Add `--build-disk <GiB>` to size the builds' filesystem. It accepts only a finished single machine whose agent configuration and units are the ones the installers wrote, and it can run again.

- **Space kept for builds, on servers installed before `v0.1.0-beta.15`.** Their builds' filesystem took all of its size at installation, 10 GiB on a 40 GB disk, used or not. It keeps working as it is. To give back what it does not use, upgrade the server's agent first, which then guards the disk, and run these commands once on the server. Nothing stops, and nothing is lost:

  ```sh
  sudo sed -i 's/nodiscard/discard/' '/etc/systemd/system/var-lib-shipkeep\x2dbuild.mount'
  sudo systemctl daemon-reload
  sudo mount -o remount,discard /var/lib/shipkeep-build
  sudo fstrim -v /var/lib/shipkeep-build
  ```

  A server whose builds have a disk you mounted yourself has nothing to give back: it has no such unit.

- **Servers installed with `v0.1.0-alpha.3` or earlier.** Their agent does not know the upgrade: the rollout stops on its server with "not supported by this agent", and nothing changes there. Until it is migrated, that agent keeps running applications for the upgraded control plane. Migrate it in place, keeping its identity, its applications, their routes and Caddy's certificates:
  1. In **Servers**, open **Add a server**, then **Use a token instead**, and choose **Create a join token**. The page then shows the installation command. The migration does not ask for the token, which expires after 15 minutes.
  2. Run that command on the server, with `--migrate yes` added at the end of the `sudo bash` line.
  3. Refresh **Servers**: the server is `ready` again, on the control plane's version, and can be upgraded from then on.

  The migration checks everything before changing anything. It accepts only a server this installer set up for applications, for the control plane that shows the command. Its units must be unchanged. Otherwise it refuses and names what to reconcile.

  It records the route of each application on the server, then installs the new agent, its service with the upgrade guard, the egress proxy of the Docker daemon (ADR 0023), and the builder behind its own network rule (ADR 0030). The builds get their filesystem as on a new server, `--build-disk` included; the builder's cache of before is dropped once. Docker restarts once, and running containers restart with it. Routes follow them to their new addresses. A route whose traffic already goes elsewhere stops the migration before the agent or Docker changes. So does an application none of whose containers runs. Deploy that application again, then run the command again.

  If the migration stops, the agent runs again, and running the same command again goes on from where it stopped. An agent that says its service predates upgrades is migrated the same way.

## Troubleshooting

- **The installer refuses to start:** it names the reason (a busy port, a name that does not resolve, a directory that is not root's alone or lies below one, an earlier installation or its Docker volumes) and has changed nothing. Fix it and run the installer again. One refusal comes later: when Docker was removed and the volumes of an earlier installation remain, they only show once the installer has put Docker back.
- **`cosign` ends with `tuf-repo-cdn.sigstore.dev` and `http status code: 403`:** Google, which serves Sigstore's keys, refuses the IPv6 addresses of some hosting providers. The bundle is not at fault. Run the commands of steps 1 and 2 on another machine, then compare `sha256sum "$BUNDLE"` on both: the same digest is the same file. Then unpack it with `tar -xzf "$BUNDLE"`. Installing does not need Google.
- **Docker packages could not be downloaded:** both installers remove the Docker apt source and keyring they added during the failed setup or download. Both APT steps use the normal package cache. HUP/TERM cleanup requires the signal to reach the package-download process. If only the parent installer was terminated, wait for `apt-get` and `dpkg` to stop before retrying. Run the same installer again once the network is back.
- **Docker package application failed or was interrupted:** keep the signed source and keyring. After downloads succeed, the installer keeps them conservatively for the offline APT step, even if a changed package plan, a missing cached archive or a lock prevents `dpkg` from starting. Wait for other `apt-get` and `dpkg` processes to stop, then finish the installation from the retained repository:

  ```sh
  sudo dpkg --configure -a
  sudo apt-get update
  sudo apt-get --fix-broken install
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io
  sudo systemctl enable --now docker
  sudo docker info
  ```

  For the control plane, also run `sudo apt-get install -y docker-compose-plugin` and verify `docker compose version`. Resolve any errors before running the installer again. A partially installed `docker` command makes the installer skip repository setup; repairing only pending packages does not necessarily install every missing Docker package.

- **Power loss or `kill -9` left Docker repository files:** reconcile `/etc/apt/sources.list.d/shipkeep-docker.sources` and `/etc/apt/keyrings/shipkeep-docker.gpg`. Remove them and run the installer again only if you can confirm they were left before package application. If package application may have started, keep them and finish installing and verifying Docker as described above before retrying. Once the old installer, `apt-get` and `dpkg` have stopped, use that attempt's `Docker signing-key workspace:` output to identify and remove its temporary directory under `/tmp`.
- **The installer stopped after writing `.env`** (while starting the stack, creating the account or the organization, or adding this machine as a server): keep `.env`, since the database is created with the passwords it holds. Once the cause is fixed, run the same installer again with `--resume yes`, as it says:

  ```sh
  sudo bash install.sh --dir /opt/shipkeep --resume yes
  ```

  It reads the settings of the interrupted run from `install-state` in that directory, starts the stack and runs only the steps not done yet. It asks for the password again only when the account was not created, and keeps an account, an organization or a server installation that the interrupted run had finished without recording it. When installing this machine's agent stopped after the server installer had begun writing, that installer refuses to run again: remove [the server part, or on a separate machine the agent part](#starting-over), then resume. A run stopped before writing `.env` started nothing: run the installer again, as at first.

- **`migrate` or `database-role` exited with an error:** `docker compose logs migrate database-role`. A changed `POSTGRES_APP_PASSWORD` is the usual cause: an existing login keeps its password, so put the original value back.
- **`control-plane` keeps restarting:** `docker compose logs control-plane`. The first line names every invalid or missing setting.
- **No certificate:** the DNS name must point at this machine and ports 80 and 443 must be reachable from the internet. `docker compose logs caddy` shows the reason, or `sudo journalctl -u shipkeep-caddy` on [one machine for everything](#one-machine-for-everything). The installer exits with an error when the certificate has not arrived after two minutes; the control plane is running all the same, and Caddy keeps trying, so nothing has to be run again.
- **Starting over, on a machine you can afford to lose:** `docker compose down --volumes` in the installation directory (`-f compose.yml -f compose.single-machine.yml` on [one machine](#one-machine-for-everything)), then remove that directory. This deletes the database and the key-encryption key, and with them everything Shipkeep stored. See [Starting over](#starting-over) for the services it set up, and for the server part of one machine.

### Starting over

On [one machine for everything](#one-machine-for-everything), the machine is also a server: the agent, its Caddy, the egress guard and the applications' containers live on the host, outside Compose, and the installers refuse to run while any of it remains. A separate control plane machine on Ubuntu 24.04 has its agent there too, alone.

**The agent part, on a separate machine.** To resume after installing its agent failed halfway, remove it, as root, then run the installer with `--resume yes`. Its node stays on the Servers page until you remove it there:

```sh
systemctl disable --now shipkeep-agent
rm -rf /etc/shipkeep /var/lib/shipkeep /run/shipkeep /usr/local/libexec/shipkeep-egress /etc/tmpfiles.d/shipkeep.conf \
  /etc/systemd/system/shipkeep-agent.service
userdel shipkeep
systemctl daemon-reload
```

**The server part.** To resume after adding this machine as a server failed halfway, remove only this part, as root, then run the installer with `--resume yes`. It stops and deletes every application on the machine, and keeps the control plane, its slice and its directory:

```sh
systemctl disable --now shipkeep-agent shipkeep-caddy shipkeep-egress shipkeep-build
# The builds' filesystem, once its builder is stopped.
systemctl disable --now 'var-lib-shipkeep\x2dbuild.mount' 2>/dev/null || true
docker ps -aq --filter label=sk.managed=true | xargs -r docker rm -f
nft delete table inet shipkeep_egress 2>/dev/null || true
rm -rf /etc/shipkeep /var/lib/shipkeep /var/lib/shipkeep-caddy /run/shipkeep \
  /etc/shipkeep-caddy.json /etc/shipkeep-egress.nft /etc/shipkeep-nftables.nft /etc/shipkeep-nftables-stop.nft \
  /usr/local/libexec/shipkeep-egress /etc/tmpfiles.d/shipkeep.conf /etc/sysctl.d/60-shipkeep-caddy.conf \
  /etc/systemd/system/shipkeep-agent.service /etc/systemd/system/shipkeep-caddy.service /etc/systemd/system/shipkeep-egress.service \
  /etc/systemd/system/shipkeep.slice /etc/systemd/system/shipkeep-workloads.slice \
  /etc/systemd/system/docker.service.d/shipkeep-egress.conf /etc/systemd/system/nftables.service.d/shipkeep-egress.conf \
  /etc/shipkeep-build /var/lib/shipkeep-build /var/lib/shipkeep-build.img /usr/local/libexec/shipkeep-build \
  /etc/systemd/system/shipkeep-build.service /etc/systemd/system/shipkeep-build.slice \
  '/etc/systemd/system/var-lib-shipkeep\x2dbuild.mount'
# The kernel keeps the edge's setting until the next boot: put its default back.
sysctl -q -w net.ipv4.tcp_migrate_req=0
apt-get purge -y caddy
rm -f /etc/apt/sources.list.d/shipkeep-caddy.sources /etc/apt/keyrings/shipkeep-caddy.gpg /etc/apt/keyrings/shipkeep-caddy.asc
userdel shipkeep-build; userdel shipkeep-egress; userdel shipkeep-caddy; userdel shipkeep
# shipkeep was in the builder's group, which userdel kept for that reason.
groupdel shipkeep-build 2>/dev/null || true
systemctl daemon-reload
systemctl restart docker
# The installer restarts Docker too: forget the restarts counted so far, or systemd refuses one.
systemctl reset-failed docker
if systemctl is-active --quiet nftables; then systemctl restart nftables; fi
```

**Everything, on a machine you can afford to lose.** This deletes the database and the key-encryption key, and with them everything Shipkeep stored. Set `dir` to the directory the installer used (`--dir`, `/opt/shipkeep` by default), remove the stack and its volumes, then the server part above, then the rest:

```sh
dir=/opt/shipkeep
# Stop the timers first, a run in progress included: the registry's collection brings the registry back.
systemctl disable --now shipkeep-registry-gc.timer shipkeep-backup.timer shipkeep-watch.timer shipkeep-upgrade.timer shipkeep-upgrade.path 2>/dev/null || true
systemctl stop shipkeep-registry-gc.service shipkeep-backup.service shipkeep-watch.service shipkeep-upgrade.service 2>/dev/null || true
(cd "$dir" && docker compose -f compose.yml -f compose.single-machine.yml down --volumes)
# ... the server part above (on a separate machine: -f compose.yml only, then the agent part) ...
rm -f /etc/systemd/system/shipkeep-controlplane.slice /etc/systemd/system/shipkeep-registry-gc.service /etc/systemd/system/shipkeep-registry-gc.timer \
  /etc/systemd/system/shipkeep-backup.service /etc/systemd/system/shipkeep-backup.timer /etc/systemd/system/shipkeep-watch.service /etc/systemd/system/shipkeep-watch.timer \
  /etc/systemd/system/shipkeep-upgrade.service /etc/systemd/system/shipkeep-upgrade.timer /etc/systemd/system/shipkeep-upgrade.path
systemctl daemon-reload
rm -rf -- "$dir" /usr/local/libexec/shipkeep-upgrade /var/lib/shipkeep-upgrade
```

Docker stays installed. The installer then runs again as on a new machine.

## What has been tested

On every change, in CI, a restore on a new machine as [Back up and restore](#back-up-and-restore) describes it (`deploy/control-plane/restore_real_test.sh`), in Ubuntu 24.04 containers with systemd, with both installers. A server runs an application, and its certificate is renewed after the backup. The control plane's machine is then removed, and another one is installed under the same name. Its restore refuses an archive of another installation and changes nothing, then restores the backup, and the name is pointed to it. The server waits under _Servers to re-adopt_ with the serial of its certificate, and comes back by itself once re-adopted, with the same replica in the same container. A new deployment then succeeds, and the application answers every second throughout. The agent of the new machine then joins the restored installation with `--rejoin`, which takes it as its own, and the lost machine is removed once it shows as down.

With the published artifacts of `v0.1.0-beta.15`, on 28 December 2026:

- The checksums of its 16 files and the attestations of the bundle, of both agents and of the CLI for Linux were verified. The control plane below went from `0.1.0-beta.14` to `0.1.0-beta.15` with `upgrade.sh`, in 36 seconds in all. The web interface answered 502 or 503 for about 15 of them, and three sites on its servers answered each time they were asked. The agents of its four servers connected again by themselves.
- **Not tried yet:** a real order at Hetzner.

With the published artifacts of `v0.1.0-beta.14`, on 26 December 2026:

- The checksums of its 16 files and the attestations of the bundle, of both agents and of the CLI for Linux were verified. The control plane below went from `0.1.0-beta.13` to `0.1.0-beta.14` with `upgrade.sh`, in 35 seconds in all. The web interface answered 502 or 503 for about 15 of them, and three sites on its servers answered each time they were asked. The agents of its three servers connected again by themselves.
- **A real server added by typing its code,** on 28 December 2026: a fresh Ubuntu 24.04 at a hosting provider, added to the control plane below. It was ready 3 minutes 8 seconds after the page was opened, 1 minute 30 seconds after its code was typed.

With the published artifacts of `v0.1.0-beta.13`, on 25 December 2026:

- The checksums of its 16 files and the attestations of the bundle, of both agents and of the CLI for Linux were verified. The control plane below went from `0.1.0-beta.12` to `0.1.0-beta.13` with `upgrade.sh`, in 66 seconds in all. The web interface answered 502 or 503 for about 45 of them, and three sites on its servers answered each time they were asked. The agents of its three servers connected again by themselves.
- The control plane serves the installer of its release, byte for byte: the one that the command of **Add a server** checks.

With the published artifacts of `v0.1.0-beta.12`, on 24 December 2026:

- The checksums of its 16 files and the attestations of the bundle, of both agents and of the CLI were verified. The control plane below went from `0.1.0-beta.11` to `0.1.0-beta.12` with `upgrade.sh`, in 38 seconds in all. The web interface answered 502 or 503 for about 15 of them, and four sites on its servers answered each time they were asked. The GitHub App in place stayed connected, with its installation.
- **A wrong port,** with the agents on `0.1.0-beta.11`, on a server for applications: a release set to port 81 for a program that listens on 80 failed after two minutes, and its deployment said that nothing answers on `run.port` but that the container answers on port 80. The previous release kept serving.
- **A repository deployed from one screen,** by an outside tester, on a server of their own: a github.com repository without a `shipkeep.yml`. Shipkeep proposed the file, built the image on the server with Railpack, deployed it in 2 minutes 40 seconds, showed the state on the commit, and opened the pull request that adds the file. The firewall of the server's provider still kept visitors out, and nothing said so: since `v0.1.0-beta.13`, [the page does](#open-ports-80-and-443).
- **Not tried yet:** two real GitHub accounts in one organization.

With the published artifacts of `v0.1.0-beta.11`, on 24 December 2026:

- The checksums of its files and the attestations were verified. The control plane below went from `0.1.0-beta.10` to `0.1.0-beta.11` with `upgrade.sh`, in 37 seconds in all, and the sites on its servers answered each time they were asked.
- **An application stays on its server.** The case that failed with `v0.1.0-beta.10`, below, was run again: with two servers able to run it, a test application was redeployed eight times, and stayed on its own each time. The heartbeats of three servers were recorded every 10 seconds.

With the published artifacts of `v0.1.0-beta.10`, on 24 December 2026:

- The checksums of its 16 files and the attestations of the bundle, of both agents and of the CLI were verified. The control plane below went from `0.1.0-beta.9` to `0.1.0-beta.10` with `upgrade.sh`, in 35 seconds in all. The web interface did not answer for part of them, and the sites on its servers answered each time they were asked.
- **What that showed:** redeployed two minutes later, a test application moved to the other server, though its own was healthy. A server's heartbeats were recorded every 15 seconds, and one reads as suspect from 15 seconds: the deployment fell in the few milliseconds between the two. Fixed in `v0.1.0-beta.11`, where a deployment also waits for a server that is quiet for a moment.

With the published artifacts of `v0.1.0-beta.9`, on 23 December 2026:

- The bundle, the checksums and the image verified with cosign as written above. The control plane below went from `0.1.0-beta.8` to `0.1.0-beta.9` with `upgrade.sh`, in 38 seconds in all. The web interface answered 502 for part of them, and three sites on its servers answered each time they were asked.
- `shipkeep logs` and `shipkeep db logs` of that release showed the lines of two applications and of a PostgreSQL there, one replica alone, and an error for a name that does not exist. `--follow` waited for new lines until it was stopped; none came meanwhile.
- **Two servers of two providers,** on two continents, joined by the private network: each answered the other in about 220 ms, and an application on one read its MongoDB on the other through the internal DNS. The port of a database there stayed closed to the internet.
- **Moving data between them,** from backups in a real bucket: PostgreSQL, MySQL, MariaDB, Redis and MongoDB were each restored on the other server and read back there, a PostgreSQL was restored in place on the other server in 109 seconds, and an application with a volume moved in 68 seconds with the same file.
- **What that showed:** with two servers, a new deployment could send an application to the other one, away from the address its domain points at. `v0.1.0-beta.10` keeps it where it runs, but for the case below.

With the published artifacts of `v0.1.0-beta.8`, on 23 December 2026:

- The control plane below went from `0.1.0-beta.7` to `0.1.0-beta.8` with `upgrade.sh` from the bundle, in 37 seconds in all. The web interface answered 502 for part of them, and three sites on its servers answered each time they were asked.
- **An assistant over MCP** (`shipkeep mcp`, with a token for one environment), driven by a script that speaks the protocol as an assistant does, on the server for applications below, whose agent was still on `0.1.0-beta.6`. It created an application from an image and deployed it: the site answered 20 seconds later. A new release with a wrong port failed after two minutes while the previous one kept serving, then a corrected one replaced it, and a rollback brought the first one back. Asked to delete the application, it deleted nothing and gave the page where a person does it.

With the published artifacts of `v0.1.0-beta.7`, on 23 December 2026, the control plane below went from `0.1.0-beta.6` to `0.1.0-beta.7` with the same button: 67 seconds in all, of which the web interface was closed for about 45, while the applications of its server kept answering.

With the published artifacts of `v0.1.0-beta.5` and `v0.1.0-beta.6`, on 21 and 22 December 2026, on real Ubuntu 24.04 virtual servers at three providers:

- **The upgrade from the web interface.** The control plane of before (4 CPUs, 8 GB) went from `0.1.0-beta.5` to `0.1.0-beta.6` with the button on its server's page, then **Upgrade agents** took its two agents there. The applications kept answering.
- **A server for applications** (1 CPU, 2 GB), attached to that control plane over the internet: an image deployed, rolled back and replaced, with a failure injected at each step before the switch leaving the previous release serving; a public repository on github.com built on the server with its Dockerfile, then deployed again on a push, with its state on the commit; a private one, the same way; a container killed and started again while routing kept serving; a volume detached and attached again with the same files (same SHA-256), then backed up to the bucket in 7 seconds and restored in place in 88 seconds, with the same SHA-256 again.
- **Databases on that server, backed up to a real S3-compatible bucket.** PostgreSQL 18, MySQL, MariaDB, Redis and MongoDB, each backed up, encrypted, while a client wrote to it. PostgreSQL was restored into a new database (91 seconds) and in place (80 seconds), MySQL, MariaDB and Redis in place, MongoDB into a new database (153 seconds), and each read back with only what it held at the backup. A restore on a server without room for both copies is refused, and says which resource is short.
- **A single machine from scratch** (3 CPUs, 4 GB, IPv4 only), installed from the bundle of `v0.1.0-beta.5`, then upgraded to `0.1.0-beta.6` from its web interface: 30 seconds, of which the web interface answered 502 for about 14, while its application kept answering. An upgrade killed during its check, then started again, put back the release of before in 20 seconds; an agent upgrade whose new binary could not reach the control plane was undone by its guard. Applications stay in their own systemd slice with their limits; under memory pressure from an application, the kernel killed that application's processes alone and the control plane answered throughout. After a reboot, everything answered again within 42 seconds.

With the published artifacts of `v0.1.0-beta.4`, on 20 December 2026:

- The upgrade from `v0.1.0-beta.3` on a real server: a control plane on its own, on an Ubuntu 24.04 virtual server (4 CPUs, 8 GB), installed with `v0.1.0-beta.3` that morning with a public certificate. Following [Upgrade](#upgrade): the bundle's signature checked on the server, with the trusted root of step 2 since Sigstore's CDN refused the server's IPv6, and refused under the identity of `v0.1.0-beta.3`; a backup with the `backup.sh` in place; then `upgrade.sh`. It downloaded the images in 19 seconds, then the web interface was closed for 19 seconds. It came back on `0.1.0-beta.4` with its certificate, the server's agent connected again within 25 seconds, and the copy of the database and the files of before were kept. **Upgrade agents** then took that agent to `0.1.0-beta.4`: it restarted on the new binary within 5 seconds and confirmed the upgrade once the control plane welcomed it.
- In CI, on real containers with systemd, the upgrade from the published bundle of `v0.1.0-beta.3`, on a control plane alone and on a single machine: by hand, then back to `v0.1.0-beta.3` on request, then forward again; one asked through the agent's request; a release whose migration fails and one that never answers, each followed by the release of before with all its data; an older release refused; and the service killed while the new release was on hold, as by a power cut, then finished by its next run.

With the published artifacts of `v0.1.0-beta.3`, on 19 December 2026, in Ubuntu 24.04 containers with systemd (amd64):

- The bundle's signature checks out against the release workflow of the tag, and is refused under another version's identity. The image is public, and its tag names the digest written in the bundle.
- The upgrade from `v0.1.0-beta.2`, on a control plane with two separate servers running an application with a replica on each, following [Upgrade](#upgrade): the bundle's signature checked on the machine, a backup with the new `backup.sh`, then `docker compose up -d`. **Upgrade agents** took the three agents to `0.1.0-beta.3`. Each server asked the application for a page five times a second, through its own Caddy: none of about 2,500 requests per server failed.
- The private network, with `--migrate yes` on the installation command of both servers. Docker restarts once, as this page says: one request per server failed at that moment. Both servers then joined the WireGuard network, and the next deployment moved the application to it. From a container on one server, the application's internal name gave both replicas, and the one on the other server answered, with the caller's own address. The name of another environment did not resolve.
- With the control plane stopped, the application, the internal names and the traffic between servers kept working, and an agent restarted meanwhile brought them all back. A server restarted whole came back by itself, with its application and the private network.
- A new single machine installed from this bundle with `--build-disk 5`: its agent, Caddy, the egress proxy and the builder started, and an application with two replicas answers through its Caddy.
- The operator's `usage report` and `audit system`.

The test name was not public, so each Caddy used its internal certificate authority, set by hand: the only change made outside this page. Nightly backups to a real S3 storage were not part of this run.

With the published artifacts of `v0.1.0-beta.2`, on 2 December 2026, in Ubuntu 24.04 containers with systemd (amd64):

- The bundle's signature, the signature of `checksums.txt` and the agent archives' checksums check out against the release workflow of the tag, as do an agent archive's own signature, the image's signature, and the build provenance of the bundle and the agents.
- The upgrade from `v0.1.0-alpha.8`, on a control plane with a separate server running an application, following [Upgrade](#upgrade): the bundle's signature checked on the machine, then a backup with the new `backup.sh`, which wrote it under its new name (`before-upgrade-<time>-<random>.age`) and printed that path. The control plane came up on `0.1.0-beta.2` with all its services. **Upgrade agents** took both agents, the control plane machine's and the server's, from `0.1.0-alpha.8` to `0.1.0-beta.2`, keeping the previous binary. The application answered before, during and after.
- A new single machine installed from this bundle with `--build-disk 5`: its agent, Caddy, the egress proxy and the builder started, and an application deployed on it answers through its Caddy.

The test name was not public, so Caddy used its internal certificate authority, set by hand: the only change made outside this page.

With the published artifacts of `v0.1.0-alpha.8`, on 29 November 2026, in Ubuntu 24.04 containers with systemd (amd64):

- The bundle's signature, its checksums, its build provenance and the image's signature check out against the release workflow of the tag.
- The upgrade from `v0.1.0-alpha.7` with a separate server, following [Upgrade](#upgrade): the new bundle's `compose.yml`, `Caddyfile`, `registry.yml`, `backup.sh` and `registry-gc.sh` copied, a backup taken while `v0.1.0-alpha.7` kept running, then `docker compose up -d`. Every service came back up, the registry among them, and the control plane reports `0.1.0-alpha.8`. The first run of the registry's collection failed, because nothing had been pushed to the registry yet ([#573](https://github.com/shipkeepdev/shipkeep/issues/573)).
- On the server, `--migrate yes` refused to create the builds' filesystem: its default size, a fifth of a 460 GiB disk, did not fit in the free space. `--migrate yes --build-disk 20` then installed the builder and a 20 GiB builds filesystem. The application kept answering throughout.
- A new single machine on the same disk stopped at its last step for the same reason, after its control plane had started, and its control plane installer had no way to pass another size ([#572](https://github.com/shipkeepdev/shipkeep/issues/572)). Given 20 GiB, this release's server installer finished the machine, and its builder runs.

With the published artifacts of `v0.1.0-alpha.5`, on 25 November 2026, in fresh Ubuntu 24.04 containers with systemd and without Docker (amd64), following this page from its first command and without any email account:

- The download and the verification step as written: cosign 3.1.4 matched its SHA-256, and the bundle signature verified. Outside the test machines, the image signature verified with `cosign verify` for the release workflow of the tag, the bundle's provenance with `gh attestation verify`, and the image's manifest lists amd64 and arm64.
- The installer through a terminal, answering its questions with the defaults: one machine for everything, the DNS name, the address and the password of the first account, and the name of the first organization. The password did not appear in its output, and nothing was asked about email. Docker, the control plane, PostgreSQL, VictoriaMetrics and VictoriaLogs started, the control plane reports `0.1.0-alpha.5`, and the machine's own server is `ready`, with its agent, Caddy, the egress proxy, the three slices and the `inet shipkeep_egress` table. The test name was not public, so the run ended the way this page describes for that case. Its agent failed its first start because the control plane was still starting, then enrolled 5 seconds later ([#500](https://github.com/shipkeepdev/shipkeep/pull/500) makes that message say so).
- Once the server's Caddy used its internal certificate authority (by hand, for the test): sign-in with the account the installer created, and a deployment of `docker.io/traefik/whoami:v1.10.3`, pulled through the egress proxy. It answers over HTTPS through that Caddy, and plain HTTP redirects to HTTPS. Its log line reached the Logs search, and the server and application charts had points within a minute.
- `backup.sh keygen`, `create`, then `restore` of that archive after a change: the change was gone, earlier sessions were refused, the account signed in again, the server reconnected and a new deployment succeeded. A deployment made between a backup and its restore makes the next deployment fail once ([#501](https://github.com/shipkeepdev/shipkeep/issues/501)).
- Without a terminal, `--domain` and `--email` alone stopped at the first question before any change: hence `--single-machine` (and `--organization`) in [Install the control plane](#install-the-control-plane).

The upgrade from `v0.1.0-alpha.3`, on the same day: its published bundle installed as this page describes, a separate server added with the command and the token copied from the Servers page, and an application deployed. Then [Upgrade](#upgrade) as written: `compose.yml` and `SHIPKEEP_IMAGE` of `v0.1.0-alpha.5`, `docker compose pull`, a backup with the new bundle's `backup.sh` while `v0.1.0-alpha.3` kept running, then `docker compose up -d`.

- Every migration applied, and the control plane reports `0.1.0-alpha.5`.
- The session, the data and the server stayed. The application kept answering while the control plane restarted, and the `v0.1.0-alpha.3` agent reconnected on its own and ran a new deployment.
- **Upgrade agents** stopped on that server with "not supported by this agent" and changed nothing there.
- Restoring the backup taken before the upgrade into `v0.1.0-alpha.5` applied the migrations again, and the account signed in.

The verification step of [Install the control plane](#install-the-control-plane), on 19 November 2026, with the blocks of this page run as written in fresh Ubuntu 24.04 containers (amd64), on the published `v0.1.0-alpha.3` bundle: cosign 3.1.4 matched its SHA-256, the signature verified and the bundle was unpacked. Each refusal left no installer to run: a bundle with one byte added, a signature for another version (the same bundle under the name and identity of `v0.1.0-alpha.2`), a missing signature, and a cosign whose SHA-256 does not match (the file is deleted, and the check then fails). The arm64 SHA-256 comes from cosign's signed checksum file, verified with cosign; it was not run on arm64.

With the published artifacts of `v0.1.0-alpha.3`, on 19 November 2026, in fresh Ubuntu 24.04 containers with systemd and without Docker, following this page from its first command and without any email account:

- The bundle downloaded from the release, and the `cosign verify-blob` command above: it succeeds, and it fails when given another identity or a modified file. The image signature verifies with `cosign verify`, and fails for another identity.
- The installer through a terminal, answering its three questions: the DNS name, the address and the password of the first account. It asked nothing about email, the password did not appear in its output, the account was created, and the control plane reports `0.1.0-alpha.3` with email off. The test name was not public, so no certificate could be issued and the run ended the way this page describes for that case.
- On that installation, once Caddy was switched to its internal certificate authority (by hand, for the test): sign-in with the account the installer created, an organization, a server added with the command and the token copied from the Servers page (its agent reports `0.1.0-alpha.3`, the token does not appear in the installer's output), and a deployment of `docker.io/traefik/whoami:v1.10.3` that succeeded and answers through that server's Caddy. It answers on plain HTTP as well, instead of redirecting to HTTPS ([#342](https://github.com/shipkeepdev/shipkeep/issues/342)).

With the published artifacts of `v0.1.0-alpha.2`, on 15 November 2026, in fresh Ubuntu 24.04 containers with systemd and without Docker, following this page from its first command:

- The bundle downloaded from the release, and the `cosign verify-blob` command above: it succeeds, and it fails when given another identity or a modified file. The image signature verifies the same way.
- The installer through a terminal, left alone until it ended: Docker 29 and Compose 5.7 installed, the image pulled by tag and digest without credentials, the settings written, the three one-shot steps exiting 0, the control plane healthy and reporting `0.1.0-alpha.2`. The test name was not public, so no certificate could be issued and the run ended the way this page describes for that case. Run again, it refuses the existing installation.
- On that installation, once Caddy was switched to its internal certificate authority and a local mail server that checks the login was added (both by hand, for the test): sign-up with the confirmation email, sign-in, a server added with the command from the Servers page (its agent reports `0.1.0-alpha.2`), and a deployment of `docker.io/traefik/whoami:v1.10.3` that succeeded and answers through that server's Caddy.

With the published artifacts of `v0.1.0-alpha.1`, on 13 November 2026, on one machine with Docker Engine 29 and Compose 2.40, in a single run that started from nothing, with `compose.yml` and `.env.example` taken from the tag:

- The image pulled by tag and digest without credentials, and the `cosign verify` command above: it succeeds, and it fails when given another identity.
- `docker compose up -d`: the three one-shot steps exit 0, the control plane becomes healthy and answers over HTTPS through Caddy (with Caddy's internal certificate authority, since the test name was not public).
- Sign-up with the confirmation email (a local mail server with implicit TLS), sign-in, an organization, a project and an environment.
- The install command copied from the Servers page, run in an Ubuntu 24.04 container with systemd: it exits 0, Docker and Caddy are installed, the agent enrolls with version `0.1.0-alpha.1`, the server shows as `ready` and the token file is removed. Run again on that server, it refuses and exits 1.
- A deployment of `docker.io/traefik/whoami:v1.10.3`: network, pull by digest, container, health check, route, state `succeeded`, and the application answering through the server's Caddy.
- A restart of the server's container, with Docker's storage on disk. It is the closest this setup gets to a reboot, and it is not one: the three services come back, the application's container restarts, Caddy serves its route again, and the server shows as `ready` again. Then a second deployment, and a rollback to the first release.
- The agent and CLI archives of the release: their checksums match `checksums.txt`, and both binaries report the release version.

With an image built from the same code (`main` at `8eeef12`) on 12 November 2026, on the same machine:

- Restarting the control plane, restarting Caddy, and the control plane process exiting on its own: the site answers again each time without manual action. After a reboot of the machine itself, the whole stack came back and sign-in worked with the same account.
- The install command with a wrong checksum: it reports the mismatch, runs nothing and exits 1.
- Deployments of images written as `owner/image`, `index.docker.io/owner/image`, `nginx` and `docker.io/library/nginx`.
- On the server: restarting Caddy and killing it with `kill -9` (the route keeps serving and the admin socket keeps mode 0660, with no TCP admin listener), and restarting the agent (it reconnects).

The control plane installer, on 15 November 2026, from a bundle built with `deploy/control-plane/build-bundle.sh` around the published `v0.1.0-alpha.1` image, in fresh Ubuntu 24.04 containers with systemd and without Docker:

- A run through a terminal: an invalid answer is asked again, the SMTP password is not shown, Docker 29 and Compose 5.7 are installed, the settings are written (`.env` readable by root only), the three one-shot steps exit 0 and the control plane becomes healthy. The test name was not public, so no certificate could be issued and the run ended the way this page describes for that case: an error after two minutes, with the control plane running.
- On that installation, once Caddy was switched to its internal certificate authority and a local mail server that checks the login was added (both by hand, for the test): sign-up with the confirmation email, with an SMTP password made of quotes, a dollar sign, a backslash, a `#` and spaces that reached the mail server unchanged; sign-in; a server added with the command from the Servers page, through port 7443, with the settings as the installer wrote them; a deployment of `docker.io/traefik/whoami:v1.10.3` answering through that server's Caddy.
- The installer's HTTPS check: it refuses Caddy's internal certificate, accepts it once that authority is trusted, and refuses another name.
- Its refusals, each leaving the machine as it was: without `sudo`, a bundle from a dry run, an incomplete bundle, a directory that belongs to a regular user or lies below such a directory, below a world-writable one or below a link, a link in place of the directory, a leftover settings draft, a busy port, a name that does not resolve, an invalid answer without a terminal. Run again after an installation, it refuses the directory, and with another directory it refuses the Docker volumes.
- Docker removed while the volumes of an earlier installation remained: the installer puts Docker back, then refuses those volumes and writes nothing.
- Starting over as described under [Troubleshooting](#troubleshooting), then a second installation without a terminal (options, and the password on standard input) with Docker already present.

Not tested yet:

- A real SMTP provider.
- Railpack and Nixpacks on a real server: they build in continuous integration.
- arm64 at run time, an agent upgrade from a release before `v0.1.0-alpha.8` (servers installed with `v0.1.0-alpha.4` to `v0.1.0-alpha.7`), removing a server, and the released CLI against an installation.
