# Architecture decision records

A decision record says what was decided about Shipkeep, why, and what it costs. Read one when the code makes you ask "why not the obvious way?". Write one when a later contributor would ask it.

## When to write one

For a decision that is hard to reverse, surprising without its context, or made after a real trade-off. Always for what [CLAUDE.md](../../CLAUDE.md) says needs one: a change to the agent's action list, to an invariant of the data model, or to the allowed licenses.

Not for a detail of implementation, nor for what follows from a record that exists. How something works now belongs in [SPEC](../SPEC.md) or [ARCHITECTURE](../ARCHITECTURE.md), and the order of work in [PLAN](../PLAN.md).

## What stays out

These records are public and permanent, like everything in this repository. They are about the software, which anyone can run. What concerns one installation belongs to whoever runs it, not here:

- who hosts it, where, at what size and at what price;
- its providers, its contracts and its sponsors;
- its accounts, its domain registrar and the people who hold its keys;
- what is still missing before one company opens or sells a service.

Write the requirement instead. "The backup is at another provider than the host" helps everyone who runs Shipkeep; the name of that provider helps nobody. A provider is named when the code depends on it, such as GitHub or an S3 storage that behaves in its own way. The same goes for secrets and for a weakness that is not fixed yet, which goes to [SECURITY.md](../../SECURITY.md).

## How

- The next number and a short slug: `0039-short-slug.md`. The file keeps its name once merged: code and documents point to it.
- A header with the status and the date, then **Context**, **Decision** and **Consequences**. Add **Alternatives considered** when there were some. One page is usually enough.
- **Status:** `Proposed`, `Accepted`, or `Superseded by ADR NNNN`. A record that a later one changes in part says so in its header, and in place.
- One decision for each record, when they can be reversed on their own.
- The reader was not there. Say what was decided and why, not who said it in which conversation.

## Index

| Record                                                        | Decision                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------- |
| [0001](0001-monorepo-nx-and-go-workspace.md)                  | Monorepo with Nx for TypeScript and a Go workspace              |
| [0002](0002-outbound-mtls-agent-and-closed-action-list.md)    | Outbound mTLS agent with a closed list of typed actions         |
| [0003](0003-go-for-agent-and-cli.md)                          | Go for the agent and the CLI                                    |
| [0004](0004-postgres-only-control-plane.md)                   | PostgreSQL as the only stateful dependency of the control plane |
| [0005](0005-caddy-via-admin-api.md)                           | Caddy on every node, configured through its admin API           |
| [0006](0006-local-state-and-routing-replication.md)           | Agent local state, resumable operations and replicated routing  |
| [0007](0007-config-as-code-shipkeep-yml.md)                   | Configuration as code with shipkeep.yml                         |
| [0008](0008-failover-leases-and-fencing.md)                   | Failover with heartbeats, leases and fencing                    |
| [0009](0009-angular-web-ui.md)                                | Angular for the web UI                                          |
| [0010](0010-apache-2-license.md)                              | Apache-2.0 without exceptions                                   |
| [0011](0011-observability-stack.md)                           | Built-in observability with VictoriaLogs and VictoriaMetrics    |
| [0012](0012-builds-and-registry.md)                           | Rootless BuildKit builds and an internal registry               |
| [0013](0013-confirmation-for-in-place-restores.md)            | Confirmation tokens for in-place restores                       |
| [0014](0014-dependency-license-exceptions.md)                 | Dependency license exceptions                                   |
| [0015](0015-fleet-tenant-isolation.md)                        | Tenant isolation of fleet records                               |
| [0016](0016-developer-certificate-of-origin.md)               | Contributions under the Developer Certificate of Origin         |
| [0017](0017-container-upstreams.md)                           | Route upstreams that name a local container                     |
| [0018](0018-ai-code-review.md)                                | CodeRabbit as an optional review assistant                      |
| [0019](0019-registry-credentials.md)                          | Registry credentials per organization                           |
| [0020](0020-accounts-without-email.md)                        | Accounts without email, created on the server                   |
| [0021](0021-single-machine-installation.md)                   | The control plane and applications on one machine               |
| [0022](0022-application-disk-budget.md)                       | A disk budget per application container                         |
| [0023](0023-registry-egress-at-the-pull.md)                   | The registry address policy at the node's pull                  |
| [0024](0024-metrics-through-the-control-plane.md)             | Metrics reach VictoriaMetrics through the control plane         |
| [0025](0025-maintenance-page-served-by-caddy.md)              | A maintenance page served by Caddy                              |
| [0026](0026-instance-backup-as-an-encrypted-export.md)        | Instance backup as an encrypted export                          |
| [0027](0027-documentation-site.md)                            | Documentation site                                              |
| [0028](0028-agent-and-control-plane-upgrades.md)              | Agent and control plane upgrades                                |
| [0029](0029-logs-through-the-control-plane.md)                | Logs reach VictoriaLogs through the control plane               |
| [0030](0030-builds-and-registry-without-a-private-network.md) | Builds and the registry without a private network               |
| [0031](0031-a-github-app-per-organization.md)                 | A GitHub App per organization, made with GitHub's manifest flow |
| [0032](0032-builds-in-their-own-lane-with-live-output.md)     | Builds in their own lane, with live output                      |
| [0033](0033-wireguard-mesh.md)                                | A WireGuard mesh per organization                               |
| [0034](0034-private-traffic-between-servers.md)               | Private traffic between servers, on routed container networks   |
| [0035](0035-shipwright-as-a-second-review-assistant.md)       | Shipwright as a second review assistant                         |
| [0036](0036-durable-external-operations.md)                   | Durable external operations                                     |
| [0037](0037-shipkeep-cloud-shared-control-plane.md)           | A shared control plane for many organizations                   |
| [0038](0038-volumes-databases-and-backups.md)                 | Persistent volumes, managed databases, backups and restores     |
| [0039](0039-one-click-deployment-from-a-repository.md)        | One-click deployment from a repository                          |
| [0040](0040-mcp-server-in-the-cli.md)                         | An MCP server in the CLI                                        |
| [0041](0041-cpu-limits-beyond-the-node.md)                    | Placement reserves a quarter of the CPU limit                   |
| [0042](0042-several-github-apps-per-organization.md)          | Several GitHub Apps per organization                            |
| [0043](0043-a-server-presents-itself.md)                      | A server presents itself, and an administrator confirms it      |
| [0044](0044-servers-created-at-a-provider.md)                 | Creating a server at a provider                                 |
| [0045](0045-the-map-of-an-environment.md)                     | The map of an environment                                       |
