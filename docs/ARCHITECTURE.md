# Shipkeep Architecture

## Overview

The control plane decides and records. Agents execute and route on their own. Every server calls the control plane; the control plane never connects to servers and holds no SSH key.

```mermaid
flowchart TB
  team["Team: web UI, CLI, API"] --> api
  git["GitHub / GitLab / Gitea / Bitbucket<br/>code + shipkeep.yml"] -- "webhook on push / PR" --> recon

  subgraph cp["Control plane (NestJS, TypeScript)"]
    api["API and UI<br/>REST, SSE, RBAC"]
    recon["Reconciler and scheduler<br/>desired vs actual, placement"]
    jobs["Jobs (pg-boss)"]
    pg[("PostgreSQL<br/>state, encrypted secrets, audit")]
    ca["Internal CA<br/>agent certificates"]
    obs["VictoriaLogs + VictoriaMetrics<br/>alert evaluation"]
    reg["OCI registry<br/>(public name, action tokens)"]
  end

  subgraph n1["Node 1"]
    a1["shipkeep-agent (Go)<br/>local SQLite state + op journal"]
    c1["Caddy (admin API)"]
    b1["BuildKit rootless"]
    w1["Apps and databases<br/>(Docker containers)"]
  end

  subgraph n2["Nodes 2..N"]
    a2["shipkeep-agent (Go)"]
    c2["Caddy"]
    w2["Apps and databases"]
  end

  a1 -- "outbound gRPC stream, mTLS" --> api
  a2 -- "outbound gRPC stream, mTLS" --> api
  b1 -- "push, action credentials" --> reg
  w2 -. "pull, action credentials" .-> reg
  n1 <-. "WireGuard mesh, later (M4.1): app traffic" .-> n2
```

## Components

### Control plane (`apps/api`, `apps/web`)

- **API**: NestJS. Public REST API (OpenAPI 3.1), Server-Sent Events for live updates, gRPC server for agents.
- **Command transactions**: participating repositories use `PrismaUnitOfWork.client` inside `run`. The synchronous audit subscriber joins that same transaction through request-local async context, so an audit write failure rolls back the command. Nested calls join the transaction; separate requests never share it. Password hashing and external delivery run outside database transactions. Existing non-participating commands retain their original behavior until migrated explicitly.
- **Private identity delivery**: verification/reset commands enqueue pg-boss jobs in their own transaction through the upstream Prisma adapter. The email address, credential and expiration are envelope-encrypted with associated data bound to the job id; PostgreSQL stores ciphertext only. A separate worker delivers after commit, skips expired credentials and retries failures at most five times. Error text persisted by the queue is opaque. Job data is retained for at most one day while pending and one hour after completion; SMTP delivery remains outside command transactions.
- **Bounded contexts** (one Nest module each): `identity` (users, sessions, 2FA, OIDC, API tokens), `organizations` (orgs, members, roles, projects, environments), `fleet` (nodes, enrollment, certificates, leases, WireGuard), `apps` (applications, services, shipkeep.yml sync, domains), `deployments` (builds, releases, deployment state machine, rollbacks, previews), `data` (managed databases, volumes, backups, restores), `routing` (routing table computation and distribution), `observability` (log and metric queries, alert rules, notifications), `audit`, `imports` (Coolify import, templates).
- **Reconciler**: compares desired state (from shipkeep.yml and UI) with actual state reported by agents, plans changes, and sends actions to agents. Runs as pg-boss jobs.
- **Scheduler**: places allocations on nodes by filtering (constraints: labels, region, disk, ports) then ranking (spread replicas across nodes, then least loaded).
- **Internal CA**: issues agent client certificates and the control plane server certificate for the agent endpoint.
- **Web UI**: Angular, served as static files by the API process.

### The control plane node

- The server that hosts the control plane is always an enrolled node: `control-plane-only` on its own machine, `control-plane` on one machine that also runs applications (ADR 0028). Docker Compose runs its containers (API, PostgreSQL, registry, VictoriaLogs, VictoriaMetrics); its agent hands a verified release to the service of that machine that upgrades them (ADR 0028, `UpgradeControlPlane`).
- Builds run on the server that will run the application, never on a control-plane-only machine, and push to the control plane's registry on its public name (ADR 0030). The private network moves the registry and the observability stack onto WireGuard once it exists (M4.1).
- Control plane maintenance runs on that machine, outside the control plane: `backup.sh` for its backups and restores (ADR 0026), `upgrade.sh` for its upgrades, which an owner can ask for through the agent (`UpgradeControlPlane`, ADR 0028). The NestJS process never spawns processes.
- Today the control plane runs with Docker Compose, on its own machine or on a machine that is also a server (ADR 0021). In the second form the server's Caddy owns ports 80 and 443 and the agent keeps the control plane's route, first among the routes, from its own configuration; the control plane listens on loopback, its containers run in `shipkeep-controlplane.slice` and applications in `shipkeep-workloads.slice`, and placement leaves the reservation free.
- Every machine of the control plane runs an agent (ADR 0028), whose role the installer writes in its local configuration (`node.role`) and the agent reports with its facts (`NodeFacts.role`). The single machine is `control-plane`. A machine that runs the control plane alone is `control-plane-only`: its agent has no Caddy, egress proxy or workload slice of its own, refuses every action but `CollectFacts` and `UpgradeAgent`, and placement never puts an application there. An agent that predates roles reports none and counts as a server.

### Agent (`agent/`)

- One Go binary run by systemd as a dedicated `shipkeep` user with membership in the `docker` group, plus two capabilities: `CAP_NET_ADMIN` (WireGuard, ADR 0033) and `CAP_NET_BIND_SERVICE` (internal DNS on port 53 of each environment network's gateway, ADR 0034).
- The binary lives in `/var/lib/shipkeep/bin/` (owned by `shipkeep`) so `UpgradeAgent` can replace it with an atomic rename, keeping the running one as `shipkeep-agent.previous`. The agent exits once the result is sent, and systemd starts the new version (ADR 0028).
- The unit is `Type=notify`, restarts always and has no start limit. A normal start tells systemd it is ready at once, without the control plane. A new binary does so only once the control plane answers its first `Hello` with `Welcome`, and exits after 5 minutes without that answer. Before each start, the upgrade guard runs from the installer's root-owned copy of the agent, which an upgrade never replaces: it counts a new binary's starts and puts the previous binary back after 3.
- Caddy's admin API listens on `unix//run/shipkeep/caddy-admin.sock|0660`, group `shipkeep`; Caddy's TCP admin endpoint is disabled.
- Containers resolve `*.internal` names because the agent sets their DNS server to the gateway of their environment's network, where its embedded DNS answers the names of that environment only and forwards everything else to the host's resolvers (ADR 0034).
- Note: membership in the `docker` group is root-equivalent. The agent is therefore treated as root in the threat model, which is why its action list is closed and every input is validated.
- Opens a gRPC bidirectional stream to the control plane over mTLS and keeps it alive with reconnect and backoff.
- Executes typed actions (see SPEC, "Agent actions"), journals each one in local SQLite, reports results and actual state.
- Manages: Docker containers, networks and volumes (Docker Engine API); Caddy routes (admin API on a Unix socket); WireGuard interface `shipkeep0` (ADR 0033: one `/24` of `10.210.0.0/16` per organization, peers set by `ConfigurePeers`, nothing accepted on it unless Shipkeep opens it); log shipping. It samples node, container and route metrics every 30 seconds and sends them on its stream; the control plane labels them and writes them to VictoriaMetrics (ADR 0024).
- Keeps serving routing from its local cache if the control plane is unreachable.

### CLI (`cli/`)

- Go binary `shipkeep`. Talks to the public REST API with a personal or project API token.
- Main commands: `login`, `init` (writes shipkeep.yml), `deploy`, `rollback`, `logs`, `status`, `env`, `secrets`, `db`, `backup`, `preview`, `server add`.
- `shipkeep mcp` gives an AI assistant a closed list of tools over the same API, on its standard streams (ADR 0040). It acts with the token's own scopes, deletes nothing and has no way to read a secret's value. The logs that it reads can hold one, when an application printed it.

## Key flows

### 1. Server enrollment

1. An Owner or Admin clicks "Add a server" and gets a command that holds no secret (ADR 0043). On the server, the install script presents it to the control plane and shows a code. The person types that code on the page, with their password and second factor, to accept the server. A script can use a one-time join token instead (15 min, single use).
2. The install script downloads the agent, checks it against the SHA-256 that the command pins, installs Docker if missing and Caddy, and creates the systemd units. It then exchanges its secret for a join token.
3. The agent generates an Ed25519 key pair, sends a CSR plus the join token to the control plane.
4. The control plane validates the token, signs a 30-day client certificate, assigns a WireGuard IP and a node lease epoch, and records an audit event.
5. The agent opens its stream, reports facts (CPU, RAM, disk, architecture, Docker version) and receives its WireGuard peer list and routing table.

### 2. Deploy from git

1. Push to the tracked branch triggers a webhook. The API verifies the webhook signature.
2. The `deployments` context reads `shipkeep.yml` at that commit, validates it against the schema, and creates a Deployment in state `queued`.
3. Scheduling: the scheduler picks nodes for each replica.
4. Build: the control plane sends `BuildImage` to the server of the first replica (ADR 0030). BuildKit rootless builds, and pushes to the control plane's registry with the action's credentials. The build runs in its own lane of the agent's journal, so the server's other actions go on, and its output reaches the deployment page live over the log stream (ADR 0032). State `building` then `built`.
5. Release task (migrations) runs once with `RunReleaseTask` if defined.
6. For each replica: `PullImage`, `CreateContainer`, `StartContainer`, then health check. On success, `UpsertRoute` adds the new upstream; the old upstream is removed and drained; the old container is stopped.
7. The routing table is recomputed and pushed to all agents.
8. On failure at any step the deployment moves to `failed` and the previous release keeps serving traffic. No partial switch.

### 3. Request routing

- DNS for an app domain points to one or more nodes (A/AAAA records the user sets, or a load balancer).
- Caddy on the receiving node terminates TLS (Let's Encrypt via HTTP-01 or DNS-01) and proxies to a local healthy instance if any, else to a healthy instance on another node through WireGuard.
- Private service-to-service traffic uses internal DNS names `<app>.<env>.<project>.internal` resolved by the agent's embedded DNS. Each server's container networks are routed over the WireGuard network, and an environment reaches only itself (ADR 0034).

### 4. Node failure

1. Heartbeats stop. After 15 s the node is `suspect`; routing stops sending new requests to its instances.
2. When the lease expires (60 s default), the node is `down`. Stateless allocations are rescheduled on healthy nodes.
3. Stateful allocations stay put unless the environment policy is `restore-from-backup`; then the latest backup is restored on another node.
4. When the node comes back, the agent checks its lease epoch; if stale, it stops its stateful containers before anything else, then reconciles.

### 5. Control plane upgrade

ADR 0028 holds the design. `upgrade.sh` of a release's bundle sets up a service on the control plane's machine, which upgrades: asked by hand, or through this machine's agent (`UpgradeControlPlane`) for an owner who asks in the interface.

1. It pulls the new images while everything runs, then stops the control plane and copies its database inside PostgreSQL.
2. It starts the new release on hold: the migrations run, and the control plane checks itself without serving anyone or sending anything to a server.
3. It opens the release, or puts the copy and the files of before back, and starts the previous one. Once a release is open, nothing is taken back by itself: people may have written to it. Within 7 days, an operator can still ask for the release and the data of before.
4. Agents are upgraded afterwards with `UpgradeAgent`, one node at a time, never during an active deployment on that node.

## What we take from the best

| Reference                      | What they do                                                                          | What Shipkeep takes                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Fly.io flyd                    | Per-worker orchestrator, source of truth for its machines, resumes work after restart | Agent local state and resumable operation journal                                             |
| Fly.io fly-proxy and Corrosion | Proxy on every server fed by a gossip-replicated catalog; WireGuard backhaul          | Caddy on every node, replicated routing table, cross-node forwarding over WireGuard           |
| Nomad                          | Job = desired state; heartbeats; allocations; bin packing with constraints            | Evaluation, plan, allocation model; heartbeats; placement constraints; leases before failover |
| Uncloud                        | No control plane, Corrosion, WireGuard mesh with NAT traversal, Caddy, Compose        | NAT traversal; Corrosion evaluation for v0.5                                                  |
| Kamal                          | Proxy switches traffic only to healthy instances, then drains the old one             | Deploy contract: mandatory health check, switch then drain, retained images                   |
| Render                         | Destructive changes need explicit confirmation                                        | Confirmation tokens for every destructive action                                              |

Not taken: running without a control plane (agencies need central UI, RBAC and audit), a custom Raft for control plane HA (PostgreSQL primary plus replica is enough), Firecracker microVMs (too heavy for ordinary VPS).

## Resource targets

| Component                                             | Target   |
| ----------------------------------------------------- | -------- |
| Agent idle RAM                                        | < 50 MB  |
| Control plane idle RAM (API + Postgres)               | < 500 MB |
| Observability stack idle RAM                          | < 300 MB |
| Time from push to live (cached build, small Node app) | < 90 s   |
| Failover of a stateless app after node loss           | < 90 s   |
