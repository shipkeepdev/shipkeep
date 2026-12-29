# ADR 0037: A shared control plane for many organizations

- Status: Accepted
- Date: 2026-12-18
- Amended: 2026-12-19, what concerns one installation alone is out of this record: who hosts it, its providers and its order of work
- Issues: #618, #619, #620, #621, #622, #255
- Amends: ADR 0033 (an organization's range of the private network, #620)

## Context

Shipkeep is self-hosted software. Some people want to use it without running the control plane, and bring their servers alone. Shipkeep Cloud is such a service, and anyone may run one for others: a company for its subsidiaries, a host for its customers. Then people who do not know each other share one control plane, which was built for one team.

**What Coolify Cloud does.** One shared instance serves every customer, and customers bring their own servers. The instance reaches each server over SSH with a private key it stores, root by default.

**What Shipkeep's architecture changes.** Agents connect out over mTLS and the control plane holds no SSH key (ADR 0002, CLAUDE.md rule 4). The container spec cannot express privileged mode, host namespaces, devices or bind mounts. A shared control plane, compromised or misused, gets no shell on a customer's host. It is not harmless either: it can run containers on every server connected to it, and it holds the applications' secrets.

**What was missing for a shared service** (2026-12-18):

- No quota. One organization can fill the shared disk with images (ADR 0030) or logs (ADR 0029).
- No limit on the organizations an account creates, and no way to suspend an account.
- No route deletes or exports an account or an organization (#255). The audit log has no delete path (SPEC 4), so an erasure has nowhere to go.
- No acceptance of terms, privacy policy or DPA.
- No operator role beyond the command line of ADR 0020. SPEC 16 proposes an installation administrator held by the first owner, in the web interface.
- Backups run from a cron line (ADR 0026, INSTALL.md). Nothing watches the control plane from outside.
- The WireGuard pool holds 256 organizations (ADR 0033), and enrollment takes a range even though v0.1.0 runs no private network (`WireGuardAddresses.nextAddress` in `EnrollNode`). On a public service, the first server of the 257th organization would be refused with `wireguard_pool_exhausted`.

## Decision

### 1. The model

- **One shared control plane serves many organizations,** and users bring their own servers.
- **Agents connect out over mTLS,** and the control plane holds no SSH key. That is the difference with Coolify Cloud.
- **Anyone may sign up** where the operator opens sign-up. What follows has to exist before:
  1. quotas per organization (section 6);
  2. abuse controls (section 7);
  3. export and deletion of an account and of an organization, with an announced retention (sections 3 and 8);
  4. terms of service, privacy policy and DPA accepted at sign-up (section 9);
  5. operations: monitoring with alerts, a status page away from the control plane, an off-site backup whose restore is tested, and reliable email (section 11);
  6. private ranges that do not run out (section 10).

A control plane for each customer (#619) stays the answer for those who cannot accept a shared one (THREAT_MODEL, "The operator of a shared control plane").

### 2. What its host needs

- **The control plane alone** (ADR 0028), from a signed release bundle. No customer's workload ever runs there. If an agent runs on that machine, it refuses every action but `CollectFacts` and `UpgradeAgent`, and belongs to an organization of the operator's own.
- **Never the single machine of ADR 0021:** it would run customers' code beside the key-encryption key.
- **Ports.** 80 and 443 for the interface, the API and the registry, 7443 for the agents, and 22 from known addresses only.
- **Names.** Customers' applications are never served under the domain of the control plane. A generated name for them, if one comes, needs a registrable domain of its own, for the reasons #619 gives.
- **The disk** is what quotas share (section 6), so it is the first limit to watch.
- **A nightly encrypted backup** at another provider than the host, with a restore tested regularly.
- **No SMTP until the opening.** Sign-up is then closed, and accounts are created on the server (ADR 0020). Setting SMTP opens it.
- **A lost host.** The newest archive is restored on a new one, the name points there, and the agents reconnect with their certificates (ADR 0026). What is lost:
  - up to a day of changes;
  - the images, which the next deployment builds again (ADR 0030). Until then, a rollback to a release whose image is gone is refused;
  - the history of logs and metrics.

  An agent whose certificate was renewed after the archive was taken presents a serial that the restored control plane does not know. It stays disconnected until an administrator of its organization adopts it again (ADR 0026).

### 3. What the control plane holds

- **On the users' servers:** the applications' data (their volumes, their databases, their containers) and the applications' traffic.
- **On the control plane:** accounts, organizations, configuration, encrypted secrets, the audit log, built images (the registry), logs and metrics.

Retention, which the privacy policy announces:

| Data                                                                | Where                                                       | Kept                                       |
| ------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------ |
| Accounts, organizations, configuration, releases, deployments       | PostgreSQL                                                  | While they exist, then section 8           |
| Secrets, registry credentials, GitHub App keys, second-factor seeds | PostgreSQL, encrypted under the key-encryption key (SPEC 9) | While they exist                           |
| An organization's audit log                                         | PostgreSQL                                                  | While the organization exists              |
| An account's own events (no organization)                           | PostgreSQL                                                  | While the account exists                   |
| An account's ended sessions (address, browser)                      | PostgreSQL                                                  | 90 days after they end                     |
| Expired verification and reset links                                | PostgreSQL, as hashes                                       | 30 days after they expire                  |
| Sign-ups never confirmed, in no organization                        | PostgreSQL                                                  | 30 days, or until their last link expires  |
| Built images                                                        | The registry's volume                                       | While a rollback can reach them (ADR 0030) |
| Application logs, build and release output                          | VictoriaLogs                                                | 30 days                                    |
| Metrics                                                             | VictoriaMetrics                                             | 30 days                                    |
| Nightly archives                                                    | Off-site storage, encrypted to a key kept off the host      | 30 days                                    |
| The control plane's process logs (request paths, client addresses)  | The host                                                    | 14 days                                    |

- **30 days for logs and metrics** is what PRODUCT.md (principle 5) and SPEC 12 promise. It stays one setting of the installation.
- **Deleted data leaves the archives within 30 days.**
- **Logs can hold personal data of the users' own users.** For those, the customer is the controller and the operator a processor, under the DPA.

### 4. Self-hosted first

Shipkeep is self-hosted software first. A shared service is one installation of it, running the same Apache-2.0 code with nothing gated (ADR 0010).

**Hosted-only behaviors are settings.** Each is off or unlimited when unset, so a self-hosted installation behaves as it does today:

- the quotas and the organization limits (sections 6 and 7);
- legal acceptance (section 9): asked only when the documents' addresses and versions are set;
- ranges per organization (section 10): `unique` stays the default;
- the monitoring token and the heartbeat addresses (section 11).

**What serves every installation is not a setting.** Every installation has an operator, and its users have rights over their data. So these exist everywhere:

- deletion and export of accounts and organizations (section 8);
- the operator commands (section 5).

### 5. The operator

**No privileged web role.**

- No account, however it was created, holds a capability above its organizations. There is no installation administrator in the interface, no impersonation, and no support access to an organization through the product. Adding one needs an ADR.
- SPEC 16's proposal of an installation-administrator capability, held by the first owner, is withdrawn. On a shared installation it would make one web session, open to phishing and session theft, an authority over every organization, for actions that are rare and can wait for the host.

**Operator actions run on the host,** through the control plane's command line (ADR 0020), which no route reaches. Whoever can run it already holds the database and the key-encryption key. The closed list of commands grows:

```
node main.js account suspend --email <address> --reason <code>
node main.js account unsuspend --email <address>
node main.js account export --email <address>
node main.js account delete --email <address> --confirm <address> [--now]
node main.js account limit --email <address> --organizations <n|default>
node main.js organization suspend --id <id> --reason <code>
node main.js organization unsuspend --id <id>
node main.js organization export --id <id>
node main.js organization delete --id <id> --confirm <slug> [--now]
node main.js organization quota --id <id> --<quota> <value|default>
node main.js usage report [--top <n>]
node main.js audit system [--since <time>]
```

**How they behave:**

- **Audit.** Each command that changes state is audited like every state change (CLAUDE.md rule 6), and a failed audit fails it.
  - The actor is of a new kind, `operator`, distinct from `system`, which marks what Shipkeep did on its own.
  - An organization's events go to its log, where its owners read them; an account's are account events.
- **Reasons are a closed list:** `abuse`, `terms`, `legal`, `request` and `security`. Owners see the code. Nothing the operator types reaches them unchecked.
- **Exports** are written to standard output only when it is not a terminal, like a join token: to a file, which the operator sends to the person who asked.
- **Destructive commands** need the name typed again (`--confirm`), as the interface does (rule 7). `--now` skips the grace period of section 8, for a request that asks for it.
- **`usage report`** prints, for each organization, its servers, registry bytes, log bytes of the day, deployments of the last 24 hours and its quotas: what the operator needs to find an outlier.
- **`audit system`** reads the events that belong to no organization. No role could read them so far (SPEC 4).

### 6. Quotas (#621)

The control plane's disk, memory and bandwidth are shared: no organization may fill them for all.

**Settings.**

- Each limit has an installation default, unlimited when unset, and an override per organization, which section 5's command sets and plans set later (#622).
- The numbers below are a starting point for a public service. They are settings, not code.

| Limit                                | Checked at                                                                     | A public service     |
| ------------------------------------ | ------------------------------------------------------------------------------ | -------------------- |
| Servers per organization             | Join token issue, enrollment                                                   | 3                    |
| Registry storage per organization    | A deployment's admission, before its build is queued                           | 5 GiB                |
| Log volume per organization          | `ShipLogs`, as batches are charged (ADR 0029)                                  | 512 MiB a day (UTC)  |
| Deployments per organization         | A deployment's creation; rollbacks never count                                 | 30 an hour           |
| API requests per organization        | After authentication, before the route; never a rollback or the reads it needs | 1,200 a minute       |
| Organizations an account owns        | Creation, and the transfer of ownership                                        | 3 (section 7)        |
| New organizations per client network | Creation                                                                       | 10 a day (section 7) |

**Why these numbers:**

- **3 servers.**
  - Multi-node operation is the product's point (PRODUCT.md): two servers for failover (M4.5), and a third to spread replicas.
  - Each server costs the control plane a stream, a metrics frame every 30 seconds and its logs.
- **5 GiB of images.**
  - Retention keeps about six images per application (ADR 0030). A small web image is commonly 100 to 300 MB compressed, and releases share their base layers, so one application with its rollbacks takes well under 1 GiB. 5 GiB holds several applications.
  - No organization can take more than a small share of the disk. The sum is watched (section 11), not reserved.
- **512 MiB of logs a day.**
  - A node may send 512 KiB a second (ADR 0029), over 40 GiB a day. A small application writes far less.
  - 30 days of a full quota are 15 GiB, before VictoriaLogs' compression.
- **30 deployments an hour.**
  - One every two minutes is more than a team that deploys every push.
  - It bounds a deployment loop: each turn builds, pushes, logs and pulls on every server.
  - Rollbacks never count, since they are how a team repairs.
- **1,200 requests a minute.** 20 a second covers a team in the interface and the CLI, and stops a script in a loop.

**Not limited:**

- **Metrics.** ADR 0024 bounds them per server: one report every 30 seconds, of at most 256 containers and 64 host names. The server quota therefore bounds them.
- **Members and applications.**
  - Members are accounts, which sign-up limits already bound (SPEC 8.1).
  - Applications cost the control plane through their images and deployments, which are limited.
- **Builds' CPU and disk.** Builds run on the customer's server (ADR 0030).

**Measuring:**

- **Registry usage** is read from the registry: the sizes of the layers and configurations that the organization's tags name, each counted once for the organization. It is read again after each push and during the daily retention run (ADR 0030).
- **A push is bounded while it runs.** Each blob upload is capped per request where the registry traffic passes through the control plane, and a build is admitted only while the organization is under its quota. An organization can therefore go over its quota by at most one layer cap for each build it may run at once, a bound SPEC states with the numbers. Uploads that never complete leave uncommitted blobs, which the registry's upload purging removes. The free disk is watched besides (section 11).
- **Log volume** is counted as ADR 0029 charges a batch: all its bytes, at least 16 KiB. The count lives in memory and is written every minute, so a restart can forget up to a minute of it.
- **Rates** are counted in the API process. They move to a shared store when the API runs as several instances (after the MVP).

**At the limit, refuse new work and never break what runs:**

- **Refused:** a new server, a build, a deployment, an API request, an organization. The answer carries a stable code: `409 quota_exceeded` with the quota's name, or `429 rate_limited` with `Retry-After`.
- **Logs past the day's volume** are acknowledged and dropped, so the agent moves on. They stay in Docker's files on the server for a while (ADR 0029), and the log view marks the gap.
- **Never:**
  - a container stopped;
  - an image a rollback needs deleted;
  - a log line removed before its retention;
  - a server revoked;
  - a certificate renewal or a rollback refused.
- **A quota lowered below the usage removes nothing.** New work waits until the usage is under it.
- **Audit.** A refusal changes no state, and a client in a loop would turn one event per refusal into a flood. So:
  - the first refusal of each quota, per organization and per hour, is audited as `quota.exceeded`;
  - a day's log volume reached is audited once, as `observability.log_volume_reached`.
- **Visible before it bites.** Owners see each quota and its usage on the organization's page (`GET /organizations/{id}/usage`, `organization.read`).

### 7. Abuse controls

**Creation limits:**

- **Organizations an account owns:** 3 on a public service.
  - The limit is checked when the account creates an organization and when it receives ownership (`409 quota_exceeded`, `organizations_owned`).
  - Three covers a person's own work and a few clients. More is granted on request (section 5) until plans exist.
- **New organizations per client network:** 10 a day, counted per IPv4 address or IPv6 `/64` as sign-up is (SPEC 8.1), on top of sign-up's own limits.

**Suspending an account** (section 5):

- The account's status becomes `suspended`.
- Its sessions and tokens are refused while the suspension lasts, and work again when it ends. A suspension ends nothing for good, so it can be undone.
- Sign-in says the account is suspended, and only after the right password.
- The organizations it alone owns are suspended with it. Otherwise their project tokens would keep acting for it.

**Suspending an organization:** it keeps what runs, and does nothing new.

- **Members** can sign in, read, export and delete it. They cannot deploy, build, enroll servers, issue join tokens, or change configuration, secrets or members. Its API tokens are held to the same rule.
- **Deployments:** queued ones are cancelled; one under way finishes.
- **Agents** stay connected and renew their certificates, so the organization can resume. They get no new action, and their logs and metrics are no longer accepted.
- **GitHub webhooks** are ignored.

**How suspension stays fair and limited:**

- **Transparency.** A suspension and its end are audited with their reason code. With SMTP, they are also mailed to the account, or to the organization's owners.
- **Never on a customer's server.** A suspension never stops a container. Content that a customer's server serves is for that server's hosting provider to take down, as the terms will say. The operator never turns the agents against a customer's workloads.
- **The registry is no public file host.** It serves no anonymous pull: its tokens are minted per action (ADR 0030). Its storage is bounded by section 6.

### 8. Deletion and export

This is what GDPR asks for: an account and an organization can be exported and deleted, from the interface by their owners, or by the operator on request (section 5).

**Deleting an account:**

- **The request.** `POST /auth/account/delete`, from a browser session with Origin and CSRF. It needs the password, the second factor, and a confirmation of `account.delete` with the account's address typed (rule 7).
  - The confirmation catalog (SPEC 3.6) gains actions at the account level. They carry no organization, and only the control plane checks them: the agent never sees them.
- **Refused** with `409 account_sole_owner`, naming the organizations, while the account is the only owner of an organization that is not being deleted: that organization would be left without an owner. The account first hands it over (#255, done) or deletes it.
- **At once:** the status becomes `deleting`, and every session, API token and pending link ends. Signing in leads only to the choice of keeping the account.
- **After 7 days, the purge,** in one transaction:
  - its memberships go, each audited in its organization as `membership.removed`;
  - its API tokens, sessions, second factor, recovery codes, links, confirmations and acceptances go, then the account itself. Tokens owned by a project stay with the project;
  - in the audit events of the organizations it acted in, which stay:
    - its address and display name are removed from the metadata;
    - its IP addresses are cleared;
    - its id is replaced by a pseudonym, random and one per organization.

    The history still shows that one deleted account did these things. It links them neither to a person nor across organizations.

  - its account events (no organization) go, except one system event, `identity.account_deleted`, with its former id and the time: proof that the erasure happened, with no personal data.

**Deleting an organization (#255):**

- **The request.** `POST /organizations/{id}/delete`, by an owner, from a browser session. It needs the password, the second factor, and a confirmation of `organization.delete` with the slug typed.
- **Refused** with `409 organization_has_servers` while a server is enrolled and not removed. Removing each server is a decision of its own, with its own confirmation, and leaves its applications running on it (rule 10). The operator's command removes them as part of the deletion, which revokes their certificates and touches nothing on the servers.
- **At once:**
  - the status becomes `deleting`;
  - queued deployments are cancelled;
  - its API tokens and webhooks are refused;
  - its members lose access, except the owners: they see the date of the purge and can cancel it, with the same re-authentication (`organization.deletion_cancelled`).
- **After 7 days, the purge.** It claims the organization first, under the lock a cancellation takes too, so that a deletion is either cancelled whole or carried out (#864). It runs as durable external operations (ADR 0036), so a failure resumes instead of leaving half a deletion:
  1. **The registry:** every tag of `<organization id>/…` is deleted, and the nightly collection frees the layers (ADR 0030).
  2. **VictoriaMetrics:** its series are deleted by their organization label (`delete_series`).
  3. **VictoriaLogs:** its lines are deleted by their organization label. The pinned v1.56.0 has a delete API behind `-delete.enable`, which runs as an asynchronous task. An accepted task is not completion: the step is done only when the task reports success, polled until then, and a failed task is started again.
  4. **PostgreSQL, last:** every row of the organization, its audit events included, then the organization, and a system event `organization.purged` with its id and the time. This step never drops an operation that has not ended, so a pending deletion of logs cannot be lost by it.
- **The organization's GitHub App** (ADR 0031) belongs to the customer's GitHub account. The control plane deletes its private key with the rows, and the page says to delete the App on GitHub.

**One path changes audit rows.**

- The runtime role keeps no UPDATE or DELETE on audit events (SPEC 4).
- Both purges run through one database function, owned by the migration role (`SECURITY DEFINER`, fixed search path).
- The runtime role may call it only for an account or an organization in state `deleting` whose grace period has passed, or whose purge the operator asked with `--now`.
- **`--now` skips the grace period, never the backup.** The purge waits until a backup taken after the request has succeeded, so the newest archive that predates the purge holds the `deleting` state; older archives keep the data until they age out. Without a backup destination, as on a self-hosted installation that keeps none, `--now` purges at once, and the runbook says what that means.
- No other code changes an audit row.

**Why 7 days:**

- **A mistake can be undone,** and so can a stolen session that also has the password and the second factor.
- **A restore never brings erased data back.** 7 days are longer than the interval between backups, so a request made before the newest archive is in that archive. A restore (ADR 0026) brings back the `deleting` state, and the purge runs again. `--now` keeps this guarantee by waiting for the next backup.
  - A restore loses only the requests made after its archive, like every other change of that day. The runbook says to tell users so.
- **GDPR asks for erasure without undue delay.** 7 days, then up to 30 for the archives to age out, is what the privacy policy announces.

**Export:**

- **An account.** `POST /auth/account/export` returns the account's own data, as JSON:
  - its address, name and status;
  - its sessions: times, addresses and browser;
  - its API tokens: names, scopes and times, never a secret;
  - its memberships and its acceptances (section 9);
  - its account events.
- **An organization.** `POST /organizations/{id}/export`, for owners, returns JSON Lines:
  - the organization, its members, projects, environments and role bindings;
  - its applications and their configuration, releases, deployments, domains and servers;
  - its quotas and usage, and its whole audit log.

  It never holds a secret value: secrets are write-only (SPEC 7), so their names and versions are exported instead. Images, logs and metrics are not in it. Images stay on the servers that run them and can be built again from their commits; logs and metrics are read through their routes within their retention.

- **Both exports:**
  - need a browser session, the password and the second factor;
  - are limited to one an hour;
  - are audited (`identity.exported`, `organization.exported`);
  - stream their answer without holding a transaction across it.

### 9. Terms, privacy policy and DPA

They are accepted at sign-up, versioned, and accepted again when they change.

- **Settings.** Each document has an address and a version: `SHIPKEEP_TERMS_URL` and `SHIPKEEP_TERMS_VERSION`, `SHIPKEEP_PRIVACY_URL` and `SHIPKEEP_PRIVACY_VERSION`, `SHIPKEEP_DPA_URL` and `SHIPKEEP_DPA_VERSION`. With none set, nothing is asked.
- **The texts live outside the control plane,** at one address per version, so that what was accepted can always be read again.
- **Who accepts what:**
  - sign-up carries the versions of the terms and of the privacy policy that the person accepted. A version other than the current one is refused (`409 legal_version_changed`);
  - the DPA binds an organization: the owner who creates one accepts the current DPA for it.
- **Acceptances are rows** (account or organization, document, version, time). They are audited (`identity.legal_accepted`, `organization.dpa_accepted`) and never updated.
- **When a version changes:**
  - an account's next request answers `403 legal_acceptance_required` until it accepts. It may still read its session, accept, sign out, and export or delete itself: GDPR rights never wait for a new contract;
  - an organization whose DPA changed refuses new work, as a suspended one does (section 7), until an owner accepts.
- **An account created on the server** (ADR 0020) accepts at its first sign-in.

### 10. The private network's ranges (#620)

**The current rule.** ADR 0033 gives each organization a `/24` of the pool, unique in the installation, at its first enrollment, and the pool cannot change. A range, once given, never changes. Enrollment takes one even without a private network, so this lands before sign-up opens, not when the private network does.

**Why ranges are unique today.**

- An organization's servers peer only with each other (ADR 0033).
- ADR 0034 already lets container blocks repeat across organizations.
- Uniqueness only matters to a machine that peers with servers of several organizations: the control plane. ADR 0033 lets it join the mesh later, to move the registry and observability onto it (ADR 0030).

**A setting, `SHIPKEEP_WIREGUARD_RANGES`:** `unique` (the default, as today) or `per-organization`.

- **With `per-organization`, ranges repeat across organizations.**
  - The pool no longer bounds the number of organizations: the installation holds as many as its database does.
  - The pool becomes the set of `/24`s an organization's range is chosen from.
- **Such a control plane never joins an organization's mesh.** Its registry and observability stay on its public name (ADR 0030). A machine on thousands of customers' private networks would be the wrong trust anyway.
- **`unique` stays the default because it is the reversible choice.** An installation can move from `unique` to `per-organization` later. The way back is closed once two ranges repeat.

**A range that suits the organization's first server.**

- **Reported prefixes.** The first server reports the IPv4 prefixes of its interfaces and routes that are in private or shared space (RFC 1918, `100.64.0.0/10`), at most 64.
  - They travel in a new field of its facts: an additive change, so `buf breaking` passes, and no action is added.
  - The agent already lists them for its own check (ADR 0033).
- **The choice.** The organization gets the lowest `/24` of the pool that overlaps none of these prefixes, among the free ones in `unique` mode.
  - When every `/24` overlaps, or the agent predates the field, it gets the lowest. The server then shows the mesh as unavailable, with its reason, as today (ADR 0033).
  - This applies in both modes, so self-hosters gain it too.
- **A later server whose networks overlap the range** keeps its mesh down, as today: the range never changes (no renumbering, ADR 0033).

**The default pool stays `10.210.0.0/16`.** No IPv4 block is free of customers' networks:

- `10.0.0.0/8` holds most cloud networks: consoles commonly propose `10.0.0.0/16`, and Google Cloud's auto-mode subnets sit in `10.128.0.0/9`;
- `172.16.0.0/12` holds Docker's own bridges and AWS's default VPC (`172.31.0.0/16`);
- `192.168.0.0/16` holds home networks;
- `100.64.0.0/10` holds Tailscale.

A high, uncommon block of `10.0.0.0/8` keeps a collision with the default rare. The choice above settles the rest for the first server.

**The container pool** (ADR 0034) already repeats across organizations and stays one per installation.

- A server whose networks overlap it keeps its private network down, as today.
- If that proves common, the same choice applies to it. `ConfigurePeers.container_pool` already travels per organization, so the change stays on the control plane.

**IPv6 is left for later.**

- A random ULA `/48` per organization (RFC 4193) would make overlaps vanishingly rare and organizations countless.
- But ADR 0033 and 0034 are IPv4 throughout: container addresses, routed Docker networks, firewall rules, names and Caddy upstreams.
- Many applications listen on IPv4 only.
- An IPv6 mesh that carries IPv4 container traffic would leave the host to pick an IPv4 source address.
- It needs its own ADR, if overlaps prove common.

### 11. Operations

**What the repository automates:**

- **A backup timer.** Given S3 settings, the control plane's installer writes `shipkeep-backup.timer`, which runs `backup.sh create --s3` every night (ADR 0026). It writes it the way it writes the registry's collection timer. INSTALL.md's cron line stays for older installations.
- **A restore drill, `backup.sh drill s3:NAME`** (by default, the newest archive).
  - **Where:** on a machine that holds the identity, never on the production host, which never holds it (ADR 0026).
  - **What:**
    1. it fetches the archive;
    2. it restores it into a throwaway PostgreSQL container;
    3. it runs ADR 0026's checks: the manifest's migration, an account, the time of the newest audit event;
    4. it prints the counts of organizations, accounts and servers;
    5. it deletes everything.
  - It exits with an error at the first failure.
- **Component health, `GET /api/v1/health/components`.**
  - It answers only with a monitoring token (`SHIPKEEP_MONITOR_TOKEN`, compared in constant time), and not at all when the token is unset.
  - It says `ok` or `failing` for the database, the job queue's lag, the registry, VictoriaLogs, VictoriaMetrics and the agent gateway, with no versions or details.
  - `GET /api/v1/ready` keeps its meaning: the database.
- **Heartbeats.** Two checks call a heartbeat address each when they succeed:
  - the backup timer (`SHIPKEEP_HEARTBEAT_BACKUP_URL`);
  - a host check every 5 minutes, `shipkeep-watch.timer` (`SHIPKEEP_HEARTBEAT_WATCH_URL`): under 80 % of the disk used on Docker's data root and on PostgreSQL's volume, and every container of the control plane healthy.

  Neither calls anything when its address is unset. A monitor away from the host alerts when a heartbeat stops, so a failed check and a dead host raise the same alert.

**What the operator does** is in [OPERATIONS](../OPERATIONS.md): the external monitor, the status page, the bucket, the drills, email, the host, and the procedures for upgrades, incidents, abuse reports, data requests and the restore after a disaster.

**Targets:**

- up to 24 hours of changes lost (the nightly archive);
- a few hours to restore, by hand.

An outage of the control plane stops deployments, logs, metrics and the interface. Running applications keep running (rule 10).

## Consequences

- **One control plane for everyone.** A compromise of the control plane or its host reaches every organization at once (THREAT_MODEL). Dedicated control planes (#619) and self-hosting stay the answer for those who cannot accept it.
- **Self-hosted installations do not change.** Every new setting is off or unlimited when unset.
- **New data:**
  - an organization's status and the date of its purge;
  - an account's `suspended` and `deleting` statuses;
  - quota overrides and usage counters;
  - acceptances;
  - one database function that purges;
  - an actor kind, `operator`.
- **New routes:** deletion, export, usage and acceptance. SPEC grows with each issue. SPEC 16's installation-administrator proposal is withdrawn (section 5).
- **The agent contract** gains one additive field in the facts (section 10). The closed action list does not change.
- **VictoriaLogs and VictoriaMetrics.** VictoriaLogs runs with `-delete.enable`, and VictoriaMetrics' delete API is used. Both stay on the internal network with no published port, and only the API reaches them (ADR 0024, ADR 0029).
- **A single host.**
  - An outage stops everything but the running applications.
  - A disaster loses up to a day of changes, the images, and the history of logs and metrics.

## Alternatives considered

- **Dedicated control planes first (#618's proposal).** Isolation per customer, and no code change. But it needs a machine for each customer, whatever they use.
- **An installation administrator in the web interface** (SPEC 16). One web session with power over every organization, for actions that are rare and can wait for the host.
- **Immediate deletion.** Simpler, but a restore from the night before would bring erased data back, and a mistake could not be undone.
- **For a deleted account's audit events:**
  - **deleting them** leaves holes in histories that organizations rely on;
  - **keeping them as they are** keeps personal data the person asked to erase.

  Pseudonymization keeps the history and drops the person.

- **Retention per organization in VictoriaLogs** (several instances, or its tenants). An installation with several retentions will need it. One with a single retention does not.
- **A `/8` pool with unique ranges** (65,536 organizations). It collides with more customers' networks, and still caps the count.
- **An IPv6 mesh** (section 10).
