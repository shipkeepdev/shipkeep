# ADR 0028: Agent and control plane upgrades

- Status: Accepted
- Date: 2026-11-23
- Amended: 2026-12-20, the control plane's own machine runs its upgrade, which starts the new release on hold (#240)

## Context

M8.3b (#240) asks for two upgrades, each with a rollback, tested on a VM by forcing a failure:

- `UpgradeAgent`: replace the agent binary on a server, after checking its signature, and go back to the previous binary if the new one fails.
- `UpgradeControlPlane`: upgrade the control plane, after a snapshot, and go back to it if the new version fails (ARCHITECTURE section 5).

Both actions are in the closed list (`proto/shipkeep/agent/v1/actions.proto`). Neither is implemented: the agent refuses them.

What exists today:

- Releases are signed without a key. Sigstore issues a short-lived certificate to `release.yml`, through GitHub's OIDC identity. The image is signed with `cosign sign`, the control plane bundle with `cosign sign-blob --bundle`, and GoReleaser signs `checksums.txt`, which lists the agent and CLI archives.
- The agent runs as `shipkeep` from `/var/lib/shipkeep/bin/shipkeep-agent`, a file it owns (`deploy/install.sh`). systemd restarts it (`Restart=always`).
- The control plane runs with Docker Compose in `/opt/shipkeep`, which root owns, and `.env` is root's alone. An agent runs on that machine only in the single-machine form (ADR 0021). Upgrading is manual: edit `SHIPKEEP_IMAGE`, `docker compose pull`, `up -d`.

Two choices shape this record:

- the agent verifies a new binary against the release's Sigstore signature, offline;
- the agent upgrades the control plane, as ARCHITECTURE section 5 plans, rather than an operator script.

## Decision

### 1. What the agent trusts

**A release is what `release.yml` signed for its tag.** The agent verifies a Sigstore bundle with `sigstore-go` (Apache-2.0) and refuses anything else. In particular, it checks that:

- the certificate was issued by `https://token.actions.githubusercontent.com` to `https://github.com/shipkeepdev/shipkeep/.github/workflows/release.yml@refs/tags/v<version>`, exactly, for the version the action names;
- the signature is in the transparency log, with the inclusion proof that the bundle carries;
- the signed digest is the digest of the bytes it downloaded.

**The trusted root is embedded.** Each agent build embeds Sigstore's trusted root (the certificate authorities and log keys), taken at build time from Sigstore's TUF repository. Verification needs no network, so no Sigstore service is involved at upgrade time.

- A key that Sigstore rotates is in the roots of the agents built after the rotation.
- An agent too old to know the new key refuses the upgrade, and says so. It is then upgraded by running the installer again.

**Each agent archive is signed on its own.** `release.yml` signs each `shipkeep-agent_<version>_linux_<arch>.tar.gz` with `cosign sign-blob --bundle`, and publishes `<archive>.sigstore.json` next to it. This way the agent does not go through `checksums.txt`.

**Never a downgrade.** The agent refuses a version that is not greater than its own (semantic versioning, prereleases ordered). Going back is the rollback of section 2, never an `UpgradeAgent`.

### 2. `UpgradeAgent`

**The control plane names the version, and the agent builds the rest.**

- `UpgradeAgent` carries `version`, `sha256` and the bundle.
- The agent builds the download address itself: `https://github.com/shipkeepdev/shipkeep/releases/download/v<version>/shipkeep-agent_<version>_linux_<arch>.tar.gz`, with `version` matching `^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$`. It refuses any other `url`.
- It follows HTTPS redirects only to GitHub's release storage hosts, reads at most 64 MiB in at most 10 minutes, and extracts only the `shipkeep-agent` entry, at most 128 MiB, as a regular file.
- The proto keeps its fields; `url` must equal the address the agent builds. Using a mirror would change that rule, by an ADR.

**The swap is journaled.**

1. The agent writes the verified binary to `bin/shipkeep-agent.next`, mode 0755, and syncs it to disk.
2. It records in its journal that an upgrade is pending, from which version to which.
3. It gives the running binary a second name without it ever leaving its path. It removes a stale `bin/shipkeep-agent.previous.new` left by an interrupted attempt, hard-links the running binary there, then renames it over `bin/shipkeep-agent.previous`. A later upgrade replaces the previous one the same way, and a retry after a crash at any of these steps converges.
4. It renames `.next` onto `shipkeep-agent`, then reports the action as succeeded and exits. systemd starts the new binary.

**The rollback does not depend on the new binary.** The agent's unit is `Type=notify`, restarts always (`StartLimitIntervalSec=0`), and runs a guard before each start.

- **The guard.** `ExecStartPre` runs the installer's own copy of the agent, `/usr/local/libexec/shipkeep-egress`, in an `upgrade-guard` mode, as `shipkeep`. Root owns that copy, and an upgrade never replaces it.
  - While an upgrade is pending, the guard counts the starts in a durable record (temporary file, sync, rename).
  - After 3 starts that did not succeed, it renames `.previous` over `shipkeep-agent`, records the rollback, and clears the pending state. The previous binary then starts, and reports the failed upgrade on its next `Hello`.
  - The guard always exits 0, so that it never keeps the agent from starting.
- **Success.** A new agent with an upgrade pending to its own version tells systemd it is ready (`READY=1`) only after its first `Hello` is acknowledged. At that point it marks the upgrade done.
- **Failure.** If that has not happened within 5 minutes, the new agent exits non-zero. If it hangs before that, systemd stops it after `TimeoutStartSec` (6 minutes). Either way systemd starts it again, and the guard counts that start. So every failure is counted, whatever its kind and however long it takes.
- **A normal start** sends `READY=1` as soon as the agent runs, without waiting for the control plane, since agents must run through its outages (CLAUDE.md rule 10). An upgrade started during an outage fails its `Hello`, and the previous binary comes back.

**Rollout.** The control plane sends `UpgradeAgent` to one server at a time.

- It never sends it while a deployment touches that server.
- It waits for that agent to report the new version before the next one.
- It stops at the first failure.
- The UI shows the version of each agent and offers the upgrade once a release is newer.

### 3. `UpgradeControlPlane`

**Every control plane machine runs an agent.**

- The control plane installer installs and enrolls one in the separate form too. Its node carries the `control-plane` role and is not schedulable: placement never puts an application there.
- On the single-machine form, the agent that is already there gets the role.
- The agent needs what every server needs, Ubuntu 24.04 with systemd and Docker API 1.47, while the control plane alone runs on any Linux with Docker. Elsewhere, the installer installs the control plane without an agent and says so; that control plane is upgraded by hand (SPEC, "Open questions").
- An agent accepts `UpgradeControlPlane` only with that role, which is set in its local configuration by the installer, not by the control plane.

**Amended on 2026-12-20: the agent verifies, and the machine's own service upgrades.** This section first had the agent run `docker compose` itself. Two things spoke against it. The agent would have needed to write in `/opt/shipkeep` and to read the passwords in `.env`. And nobody could have asked it to finish an upgrade that was cut short, since the control plane that sends the actions is stopped by then. So:

- **The agent** downloads the bundle of the version, checks its signature (section 1), and leaves it with a request in `/var/lib/shipkeep/control-plane`, a folder of its own. It executes nothing on the host (CLAUDE.md rule 3), and its unit does not change. It waits for the answer in a lane of its own (ADR 0032), so that the server's other actions go on meanwhile.
- **`shipkeep-upgrade.service`**, root's, runs `/usr/local/libexec/shipkeep-upgrade --requested` when a request appears, and a minute after each boot. That program is `upgrade.sh`, as the installer or the last upgrade by hand put it there, apart from the files an upgrade replaces. It copies the request before reading it, follows no link there, checks the digest of the bundle again, and writes its answer where the agent reads it, `/var/lib/shipkeep-upgrade`.
- **By hand**, the script of an unpacked bundle sets up that same service before anything else, and asks it for the upgrade: closing the terminal stops nothing, and a power cut during the very first upgrade is finished too. A machine without an agent has it, and one without systemd runs the upgrade in the command itself.

A request gives an agent nothing it did not have: it is root-equivalent through Docker already (THREAT_MODEL).

**A bundle names its image in its own `compose.yml`.** `.env` named it before, so that replacing the files without changing that line, or the reverse, ran one release's image with another's files. Now the files are the release, and `.env`, with the passwords, is never written.

**The new release starts on hold first.** With `SHIPKEEP_HOLD=upgrade`, the control plane runs its migrations, opens its database, its keys and its agent gateway, and then serves nobody: it answers `503` to every request but its health, refuses agents, runs no job and sends no email. Nothing is written but by the migrations, and nothing is sent to any server. Going back to the copy of the database therefore loses nothing, whatever was under way, so an upgrade does not wait for deployments to end: the agents keep the results they could not report.

**The procedure:**

1. **Check, while everything runs.** The bundle holds every file, and its `compose.yml` the image its `image` file names. The control plane answers. Another major version of PostgreSQL is refused, as is a release that does not know the database's newest migration, which is older. The disk has room for a second copy of the database. The images are pulled. A file changed by hand since the installation stops a request, which says so; by hand, the script says it and goes on. Nothing has changed until here.
2. **Copy, with nothing writing.** Stop the control plane and end the sessions it left, then copy the database inside PostgreSQL, as `shipkeep_before_upgrade_<time>` (`CREATE DATABASE … TEMPLATE shipkeep`). The copy never leaves the database server, is never a file in clear, and needs no key to come back. Keep the files of before under `/opt/shipkeep/upgrades/<time>`. The key-encryption key is not copied: an upgrade never writes it.
3. **Start the new release on hold** with its own files: its migrations run, within 30 minutes, then it must answer within 10.
4. **Open it.** The same containers without the hold, three attempts. Caddy and the registry are created again when their file changed.
5. **Go back on any failure before the opening.** Stop the control plane, put the files back, give the copy its name back in one transaction, and start the previous release. The database the failed release leaves is set aside as `shipkeep_failed_upgrade_<time>`, never dropped here.

**Nothing is taken back by itself after the opening.** From that moment people sign in, deploy and change settings: going back to the copy would erase it, for a container that was slow to start. An opening that does not finish is said, with the commands to try again and to go back.

**Going back later is a person's decision.** `shipkeep-upgrade --go-back`, within 7 days, says from when the data is and wants the words "go back" typed. What was written since is set aside too.

**A run that is cut short is finished by the next one.** Each step is written to disk before it begins. The next run, a minute after the boot, opens a release that was checked, and takes back any other.

**Never beside a backup.** An upgrade holds a lock that `backup.sh` and `registry-gc.sh` share, and waits for them up to an hour.

The copy, a database set aside and the files of before are removed after 7 days. During the upgrade the control plane is closed: agents keep their workloads and routes (CLAUDE.md rule 10) and reconnect.

**Triggered by an owner.** The UI offers it to an organization owner, with a typed confirmation (rule 7). Agents are upgraded afterwards, as in section 2.

- **Who sees it.** The organization that has the control plane's machine among its servers, and no other: several may share one control plane. The role is the agent's own word. A server that claims it without being that machine can only be asked to upgrade a control plane it does not have.
- **Which release.** The newest one of GitHub's list that holds the bundle and its signature, read when a page asks and kept for an hour. A prerelease is offered only to who runs one. Nothing of that list is trusted: the agent checks the signature for the version itself.
- **Where its state is.** In the action, and nowhere else. Going back puts the database of before in place, where the action is unfinished: the agent, which keeps the result, says it again. An upgrade that worked while the agent was away may end as expired: the version that runs then says that it succeeded.
- **Its deadline** is 4 hours and 30 minutes: 10 minutes for the agent's download, the 4 hours the machine's service may take, a backup it waits for included, and 20 minutes for an agent that restarts meanwhile. A shorter one would end the action while the service still works, and lose why it went back.
- **After a return that somebody asked for on the machine,** the version that runs is older than the one the action says it reached. The page then says nothing of that upgrade, and offers the release again.

### 4. Delivery order

1. Release signing of each agent archive, and `UpgradeAgent` with its upgrade guard and installer changes. Tests:
   - malicious inputs: version, URL, redirect, archive entries, sizes, a bundle of another workflow, tag or digest, a downgrade;
   - a real swap and rollback in a container with systemd: a new binary that exits, and one that hangs.
2. The agent on separate control plane machines: installer, role, not schedulable.
3. `UpgradeControlPlane`, with its copy and its way back, tested on the real image from the published beta.3, by hand and through the agent's request, by a return on request, a migration that fails, a release that never answers, an older one, and a run killed on hold; and with Docker replaced, by a cut before and after each command.
4. The VM acceptance of #240, which also needs #200.

## Consequences

- An upgrade depends on GitHub's release downloads being reachable from the server, and from the control plane machine.
- The trust in a release is the trust in Shipkeep's `release.yml` and in Sigstore's public infrastructure, checked offline. A stolen GitHub account that can push a tag can still publish a release. Protecting tags and the release workflow (branch and tag rules, required reviews) carries that risk.
- The agent on the control plane machine can ask for an upgrade of the control plane, to a release whose signature it checked. It was root-equivalent there through Docker already.
- `sigstore-go` and its dependencies enter the agent, and are checked by the license job (Apache-2.0).
- Installations made before this change need the installer's new agent unit, with its guard. The agent refuses `UpgradeAgent` while its unit has no `upgrade-guard` step, and says to run the server installer with `--migrate yes`. An agent of 0.1.0-alpha.3 or earlier does not know `UpgradeAgent` at all, and is migrated the same way (#490).
  - **What is migrated.** Only a server the installer set up for applications, with the agent and Caddy units an installer wrote, unchanged, for the control plane whose command is run. Anything else is refused before any change.
  - **How.** The migration records the routes the old agent left unrecorded (`adopt-routes`, ADR 0017). It then installs the agent the control plane serves and the guarded unit, binary first, since the unit waits for a READY that old agents never send, and finally the egress proxy, whose Docker restart gives containers new addresses.
  - **What is kept.** The node's identity and credentials, the journal, the containers and volumes, Caddy's configuration and certificates.
  - **Interrupted.** Each step leaves a server that runs, and running the migration again goes on from where it stopped. It restarts Docker only while Docker is not behind the proxy yet.
- A control plane upgrade needs room for a second copy of the database, for as long as the copy is kept. It no longer needs a backup key on the server, since the rollback does not decrypt anything.
- The control plane is stopped from the snapshot to the end of the upgrade. Agents keep their workloads and routes meanwhile.
- `SHIPKEEP_IMAGE` is no longer read from `.env` by a bundle: an installation that had it there keeps the line, for the way back to the release that reads it.
