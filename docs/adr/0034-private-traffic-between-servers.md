# ADR 0034: Private traffic between servers, on routed container networks

- Status: Accepted
- Date: 2026-12-04
- Issues: #225 (M4.2, internal DNS), #226 (M4.4, routing across servers)
- Amends: ADR 0033 (what crosses the mesh, a peer's allowed IPs)

## Context

ADR 0033 gives each organization a WireGuard mesh between its servers, and lets nothing cross it: its firewall drops whatever would be forwarded from or to `shipkeep0`. Two milestones need container traffic on it:

- **M4.2:** an application on server A reaches a database on server B by name, `<app>.<env>.<project>.internal` (ARCHITECTURE, "Private service-to-service traffic").
- **M4.4:** Caddy on any server reaches a healthy instance on another server (ADR 0006, ADR 0017).

Today an environment has one Docker bridge network per server, `sk-<environment>`. Docker chooses its subnet, masquerades its traffic, and gives each container whatever address is free. Nothing is published on the host. The control plane does not know container addresses: the agent resolves a route's containers itself (ADR 0017).

The maintainer chose among three ways to carry container traffic between servers:

- **Routed container networks (chosen).** Each server gets its own block of container addresses, routed over WireGuard. A name resolves to the containers' own addresses, so the service's usual port works.
- Ports published on each server's mesh address. Two databases on one server cannot both take port 5432, so a name alone is not enough.
- A relay in the agent. More code in a privileged process, and a copy of every byte.

The maintainer also chose the default reach: **an environment reaches only itself.** An application of `prod` reaches the services of `prod` in the same project, never those of `staging`. A later decision may add explicit rules to widen it.

## Decision

**Addresses.**

- A second installation pool, `SHIPKEEP_CONTAINER_POOL`, holds container addresses. The maintainer chose `10.216.0.0/13` as its default, with a `/21` per server and a `/27` per environment: private, aligned, and outside the mesh pool. It is set at installation and never changed once a server is enrolled, like the mesh pool.
- A server's block is a `/21` of that pool, derived from its mesh address: the server at host `n` of its organization's `/24` holds block `n` of the pool. It needs no allocation of its own and is held and freed with the mesh address (ADR 0033, #604).
  - The same blocks serve every organization. Two organizations never route to each other, so their blocks may overlap.
- An environment's network on a server takes a `/27` of the server's block: the lowest one free, recorded by the control plane. A server holds up to 64 environments.
- The control plane gives each container its address, from `.2` to `.30` of its environment's `/27`. The gateway, `.1`, is the agent's (DNS, below).
  - The address is recorded on the container's instance. It survives a restart of the container, which ADR 0017 could not rely on.
  - Every container of these networks gets its address from the control plane, the short-lived container of a release command included, so Docker never picks one.
- **Reuse waits for every server**, as for a mesh address (ADR 0033, #604). A server may hold an older set during an outage of the control plane: its pairs and names still name what left. A subnet or an address given again before it dropped them would let another environment through its firewall, or send a name to another container.
  - An environment's `/27` that leaves a server, or a container's address that is freed, is recorded with the version of the first private network set sent without it.
  - It is given again only once every server of the organization reports, from its Hello or a state report, that it holds that version or a later one, and every route that named the address as an upstream was updated on every server.
  - A server that stays offline holds it back until it reconnects or is removed, so an organization can run short of `/27`s or addresses on a server meanwhile.
- Limits: 254 servers per organization (the mesh's), 64 environments per server, 29 containers of one environment on one server. IPv4 only, like the mesh.

**Docker networks.**

- `EnsureNetwork` gains the network's subnet; its gateway is always the subnet's first host address (`10.216.8.1` for `10.216.8.0/27`). The agent creates it in Docker's `routed` gateway mode: no NAT and no masquerade, and Docker still drops traffic to ports that are not published.
- `CreateContainer` gains the container's address and its name servers (below). The agent checks that the address belongs to the network's subnet, and is neither its gateway nor its broadcast address.
- An existing environment keeps its current network until its next deployment on that server. That deployment creates the routed network under a new name and moves the environment's containers to it. Until then the environment is not reachable from other servers.

**The mesh carries container traffic.**

- A peer's allowed IPs are its mesh address (`/32`) and its container block (`/21`). `ConfigurePeers` gains the container pool, and the agent checks that each peer's block is the one its address derives from.
- The agent adds one route of its own: the container pool through `shipkeep0`. Its environments' networks are more specific and stay on their bridges. The overlap check of ADR 0033 covers the container pool as well, except the server's own block, where its environments' networks are.
- IP forwarding is turned on for `shipkeep0` once a peer set names the container pool, and off again without it. ADR 0033 kept it off; from then on the firewall's forward rules alone decide what crosses, and they drop everything they do not pair.
- The firewall table, `inet shipkeep_mesh`, lets through:
  - between the subnets of one environment on two servers of the organization, new connections in both directions;
  - from another server's mesh address, new connections to a local container's address and port that a route of that very server names as an upstream (M4.4): Caddy on that server dials it there, and no other server's Caddy does;
  - replies to both.

  It drops everything else, as before. The pairs of subnets and the upstreams come from the control plane (below).

- A container can forge its source address, and could borrow the address of another environment on its own server. The table therefore drops a packet that enters from any interface but `shipkeep0` towards the container pool when its source does not route back through that interface (a strict reverse path check). Each environment's subnet is routed through its own bridge, so a packet keeps the address of its own environment, and WireGuard ties the sources that arrive to the sending server's block.

- Docker drops forwarded traffic to unpublished ports, and an `accept` in another nftables table does not override it. Docker accepts packets that carry a firewall mark chosen at installation (`bridge-accept-fwmark`). The agent's table sets that mark in the `prerouting` hook on the first packet of the connections it lets through, and only on them. Docker accepts the rest of those connections as established.
  - The mark is one bit, `0x1000000/0x1000000`, set without clearing the others. Tailscale's marks (`0xff0000`) and kube-proxy's (`0x4000`, `0x8000`) stay intact.
- The agent masquerades its environments' traffic that leaves through any interface but `shipkeep0` and its own bridges, as Docker did, since `routed` networks have no masquerade. Traffic through the mesh keeps its container's address, so the receiving server can check its environment.

**Internal DNS.**

- The agent serves DNS on the gateway of each of its environments' networks, UDP and TCP port 53. Its unit gains `CAP_NET_BIND_SERVICE`, which ARCHITECTURE planned.
- A container gets its network's gateway as its name server, `<env>.<project>.internal` as its search domain, and `ndots:1`, so the search domain applies whatever the host's `resolv.conf` says. Docker's embedded resolver forwards to the gateway what it does not answer itself.
- The agent answers a query from its source address:
  - only from inside the subnet of the network whose gateway received it; anything else is refused;
  - `<app>.<env>.<project>.internal`, or `<app>` through the search domain, for the querying container's own environment: the addresses of the application's instances that the control plane last saw running and healthy, on every server, with a 5-second TTL;
  - the name of another environment, or of nothing, gets `NXDOMAIN`: a container cannot tell another environment's names from absent ones;
  - every other name is forwarded to the host's resolvers, as Docker did.
- The server refuses `ANY`, zone transfers and updates, and limits the queries of each source.

**The private network set.**

- A new action of the closed list, `ConfigurePrivateNetwork`, gives a server, for each environment it holds:
  - the network's name, subnet and gateway;
  - the environment's subnets on the other servers;
  - its names and their addresses;
  - the local addresses and ports that routes of other servers name as upstreams, each with the mesh addresses of the servers whose routes name it.
- Like a peer set (ADR 0033), it is the whole set, never a difference. It has a version that only grows, which the server reports in `Hello` and in its state reports. The agent validates all of it before applying any of it, keeps it on disk, and applies it again when it starts, with or without the control plane (ADR 0006).
- The control plane sends a new version to the servers of an organization when an instance starts, stops, changes health or moves, when an environment comes to or leaves a server, and when a route's upstreams change. One run waits per organization, as for peer sets.
- During an outage of the control plane, each server keeps the set it last applied: names keep the instances they had, and the firewall the pairs it had. Nothing those name is given to another environment or container meanwhile (reuse, above).

**Routing across servers (M4.4).**

- A route lists the instances on other servers as `address` upstreams, at their container address and port (ADR 0017 planned this). The agent accepts such an address only inside the container pool and outside its own block.
- Caddy on the receiving server proxies to a local healthy instance first, else to one on another server through the mesh.

**Lab (2026-12-04).** Two servers in Docker-in-Docker, Docker 29.10.1 started with the mark, joined by WireGuard, with the table above written by hand:

- Without any rule, Docker drops a new connection from the other server to a container's unpublished port. With the mark set in `prerouting`, Docker's `DOCKER-FORWARD` chain accepts it before its own drops; without the mark, it is dropped again.
- A container reaches its own environment on the other server, which sees the container's own address. The other environment's subnet on that server is dropped, and so is the other server's mesh address, except on the address and port of an upstream.
- Without the agent's masquerade, a container of a `routed` network reaches nothing outside; with it, it does.
- Docker's embedded resolver forwards to a DNS server on the gateway, and the query arrives from the container's own address, which the agent can check. A short name works only with `ndots` of 1 or more: the lab's host had `ndots:0`, hence the option above.
- The lab used the mark `0x534b/0xffff`. The agent's real tests check the one-bit mark with its mask, and the reverse path check against a container that forges another environment's address, which the lab did not try.

**Order of work.**

1. This ADR.
2. A lab before any contract change (above).
3. The contract: the new fields and action in `proto/`, SPEC, and the threat model. The pull request carries the `security-review` label.
4. The control plane: the data model, environment subnets and container addresses, the sets and their versions.
5. The agent: networks and addresses, the route, the firewall, the DNS server, the kept set, with malicious inputs for every field.
6. The installer: the mark in `daemon.json`, a check that Docker starts with it, the capability and `--migrate yes`.
7. Routes across servers (M4.4).
8. Acceptance of #225 and #226 on the maintainer's VMs, with #224's.

## Consequences

- **An environment reaches only itself, on every server.** The receiving server checks the source's environment, so a container's own configuration cannot widen its reach. A compromised server reaches on the others only the environments it holds itself, and the upstream ports of their routes. A server that has not applied a newer set yet still counts the environments the compromised server held when it applied its own: an environment that left the compromised server stays reachable from it until every server dropped it, which is also when its `/27` can be given again. It reaches no host service of another server, and no other environment.
- **Names leak nothing across environments.** A container learns the names of its own environment, and `NXDOMAIN` for everything else under `.internal`.
- **The control plane knows container addresses.** It gives them, so it can write names and remote upstreams. The agent still resolves local container upstreams itself (ADR 0017).
- **More privilege for the agent.** `CAP_NET_BIND_SERVICE` lets it bind ports below 1024. The agent's `docker` group already gives it more.
- **A Docker setting for the whole daemon.** `bridge-accept-fwmark` makes Docker accept every packet with the mark. Only the agent's table sets it, and a process able to set it is root on the server anyway.
- **Moving takes a deployment.** An environment joins the private network at its next deployment on each server.
- **Limits.** 64 environments per server and 29 containers of one environment on one server. A larger block per server needs a larger pool, chosen at installation.
- **Stale names during an outage.** An instance that stops while the control plane is unreachable stays in the names of the other servers until it is back. Clients see a refused connection to it, never another container, since its address is not given again before every server dropped it. Failover (M4.5) does not change this.
- **Addresses can run short.** A server that stays offline holds back every `/27` and address that left since its last set, until it reconnects or is removed.
