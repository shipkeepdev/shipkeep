# ADR 0041: Placement reserves a quarter of the CPU limit

- Status: Accepted
- Date: 2026-12-23
- Issues: #301, #927
- Amends: ADR 0021 (a redeployment counts both releases, in CPU by the same quarter), ADR 0038 (what a database reserves)

## Context

Every container runs under a CPU and a memory limit, and placement reserved exactly these limits: the sum of the limits on a node never passed its capacity. An application or a database that names no CPU gets a limit of one, so it reserved a whole CPU.

Tests on real servers showed what this gives (#927):

- A server with one CPU that runs a few small applications refuses the next one, unless its `shipkeep.yml` declares less. One-click deployment writes that file for people who never heard of `resources`.
- On a single machine, the control plane keeps half a CPU and a redeployment counts both releases (ADR 0021). With three CPUs, one application and one database fill it: neither can be deployed again.

Most of that CPU is idle. A web application or a small database uses a few hundredths of a CPU, and more for a moment when it starts or answers.

CPU and memory do not behave alike. A container that finds no free CPU waits for its turn and runs slower. A container that finds no free memory is killed, or another one is.

## Decision

**A replica or a database reserves a quarter of its CPU limit.** In other words, the CPU limits on a node may add up to four times its CPU (`CPU_OVERCOMMIT` in `packages/domain`). Memory is still reserved whole.

- **The limit does not change.** The container still runs under all of it, so it can use a whole CPU when one is free.
- **No limit goes beyond the node's CPU.** Docker refuses to create a container limited to more CPUs than its machine has. Placement therefore also requires that the limit of one container fits in the node's capacity, however free the node is.
- **The rule is the same everywhere:** replicas, databases, restore tests, both releases of a redeployment on the machine that hosts the control plane, and the room a database grows in. The control plane's own half CPU is subtracted first, as before.
- **A refusal says how it counts:** what a replica reserves, that it is a quarter of its limit, what is left, and the field to lower.

Allocations store the limits, as before. The factor applies when they are added up, so nothing is migrated and what already runs is counted by the new rule at once.

## Alternatives considered

- **One-click deployment writes a smaller CPU limit.** Placement would stay as it was, but each application would be slower than its server allows, above all while it starts. Files written by hand and databases would keep the problem.
- **No reservation**, as Coolify and Dokploy do by default. Nothing would then stop a server from being filled far beyond what it can run, and with several servers, placement would have nothing to choose by.
- **A second field for what is reserved**, as Kubernetes separates requests from limits. It asks everyone to understand two numbers for one resource. It can still be added later, with this quarter as its default.
- **A quarter only when `resources.cpu` is left out.** Writing the default in the file would change where the application fits, which nobody would expect.
- **The same for memory.** Two applications that reach their limits together would have one of them killed.

## Consequences

- With the defaults, memory decides how many applications a server takes: 512 MiB each.
- When many containers are busy at once, they share the CPU and all slow down. Before, limits that added up to the server's CPU prevented this between applications. A deployment that starts too slowly for its deadline because of it fails (two minutes, plus `run.healthcheck.start_period`). The previous release then keeps serving, or starts again with `deploy.strategy: recreate`.
- On a single machine, the control plane keeps its priority: its slice has twice the CPU weight of the applications' (ADR 0021).
- On another server, the agent, Caddy and each container have the same CPU weight. The agent and Caddy need little CPU and get their turn, but a server where many containers are busy also routes more slowly. See the update below.
- An application that needs a CPU to itself cannot reserve one. It goes on a server of its own, with `scale.placement.nodes`.

## Update, 2026-12-23: the applications share one slice on every server (#953)

On a server with three CPUs, 20 containers that use all they can and Caddy as the installer runs it, 40 connections at a time ask Caddy for a page over HTTPS, each with a new connection:

| Setting                                           | Requests per second | Median | 99th percentile |
| ------------------------------------------------- | ------------------- | ------ | --------------- |
| No busy container                                 | 414                 | 91 ms  | 162 ms          |
| As before: each container weighs as much as Caddy | 76                  | 481 ms | 1009 ms         |
| Every container in `shipkeep-workloads.slice`     | 298                 | 131 ms | 183 ms          |
| Each container with a quarter of the weight       | 189                 | 193 ms | 434 ms          |
| `CPUWeight=1000` for Caddy                        | 380                 | 101 ms | 185 ms          |

One request at a time takes 1 to 2 ms in every case: only a proxy that needs CPU itself waits for it.

**The agent creates every container in `shipkeep-workloads.slice`,** the slice that ADR 0021 gave the single machine. It is a child of `shipkeep.slice`, Docker's own, so all the applications together weigh as much as the system's services. Without the installer's unit, systemd makes the slice with the default weight and no memory limit. With Docker's `cgroupfs` driver a parent is not a slice, and nothing changes.

It needs no change on the server itself: it arrives with the agent, and each application moves at its next deployment. A higher weight for Caddy does slightly better but only reaches new installations, since the units are the installer's. It can still be added.
