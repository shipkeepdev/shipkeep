# ADR 0033: A WireGuard mesh per organization

- Status: Accepted
- Date: 2026-12-02
- Issue: #224 (M4.1)

## Context

ARCHITECTURE describes a private network between the servers of an organization. Caddy reaches a healthy instance on another server through it (M4.4), containers resolve `*.internal` names on it (M4.2), and failover depends on it (M4.5, ADR 0008). Until it exists, builds push to the registry on the control plane's public name (ADR 0030).

The contract already holds its parts:

- `ConfigurePeers` is an action of the closed list (SPEC section 3), with `WireGuardPeer` and `ConfigurePeers` in `actions.proto`;
- `EnrollResponse` has a `wireguard_ip`;
- `Hello` has a `peer_list_version`;
- the `Node` entity has a `wireguard_ip` and a `wireguard_public_key`;
- ARCHITECTURE gives the agent `CAP_NET_ADMIN` for the interface `shipkeep0`.

None of it is implemented. Two things are missing from the contract: the agent never sends its public key, and nothing says how addresses are given, which traffic the mesh carries, or how a server behind NAT is reached.

The agent must keep the mesh up without the control plane (ADR 0006). A running server keeps its interface and peers, and after a reboot it brings them back from its own state.

## Decision

**Addresses.** The maintainer chose a pool of `10.210.0.0/16` and a `/24` per organization: 256 organizations of up to 254 servers each.

- The pool is set at installation (`SHIPKEEP_WIREGUARD_POOL`) and is not changed once a server is enrolled: renumbering is out of scope.
- An organization's range is taken from the pool when its first server enrolls. It is recorded on the organization, unique in the installation.
- A server's address is the lowest free host of that range (`.1` to `.254`), unique in the organization. It is given at enrollment, in `EnrollResponse.wireguard_ip`, and to servers enrolled earlier when they first connect.
- An address is freed when its server is removed. Peers never confuse a reused address: WireGuard binds an address to a public key.
- The pool and the ranges are validated as CIDRs. A range never overlaps another range, and a server's address never falls outside its own range.

**Keys.**

- The agent generates the X25519 private key itself: at enrollment, or on its first start for a server enrolled before this.
- It keeps the key in its state directory (`/var/lib/shipkeep/wireguard.key`, mode 0600, the agent's account) and never sends it.
- The public key travels in a new `EnrollRequest.wireguard_public_key`, and in a new `Hello.wireguard_public_key` for servers enrolled earlier.
- The control plane stores it on the node. It accepts a different key only on the server's authenticated stream (mTLS), records the change as an audit event, and sends the new key to the peers.

**Interface.**

- Kernel WireGuard (the module of Ubuntu 24.04), interface `shipkeep0`, with the server's address and its organization's prefix (`10.210.x.y/24`), listening on UDP 51820.
- The agent drives it through netlink (`golang.zx2c4.com/wireguard/wgctrl`, MIT, and an rtnetlink library under an allowed license), never through `wg` or `ip` commands.
- For that, the agent's unit gets `CAP_NET_ADMIN` as its only ambient capability. This is what ARCHITECTURE planned; the agent's account is already in the `docker` group.
- No IP forwarding is enabled on `shipkeep0`.

**Peers.**

- `ConfigurePeers` sets the whole peer set, never a difference.
- Each peer holds:
  - its public key;
  - its endpoint: the first public address an administrator declared for it (`public_addresses`) on port 51820, or empty when it has none;
  - its address as the only allowed IP (`/32`);
  - a persistent keepalive of 25 seconds.
- The control plane sends the set when a server connects with an older `peer_list_version`, and to every server of the organization when a server is enrolled, removed, changes key or changes its public addresses.
- The set has a version, in a new `ConfigurePeers.version`. The server reports the version it applied in `Hello.peer_list_version` and in its state reports.
  - A server never goes back to an older set: it accepts a lower version without applying it.
  - The control plane's versions only grow. After a restore from a snapshot, it continues above the highest version a server reports.
- The agent validates every field and journals the action:
  - `local_address` is the server's address with its organization's prefix (`10.210.x.y/24`), inside the pool's private space;
  - `listen_port` is 51820;
  - keys are 32 bytes in base64, distinct, and never the server's own;
  - an endpoint is empty, or an IP address and a port, with an address that is globally routable, as `public_addresses` are (SPEC 4). The agent never resolves a name for the mesh;
  - each peer has exactly one allowed IP: a host of the server's `/24`, as a `/32`, never the server's own address, and never another peer's;
  - the keepalive is 0 to 120 seconds;
  - there are at most 253 peers.
- It keeps the last set it applied, with its version, and applies it again when it starts. A reboot during an outage of the control plane brings the mesh back.

**NAT.**

- A server with no public address has no endpoint. It reaches the servers that have one, and its keepalive keeps its NAT mapping open; they learn its address from its handshakes, as WireGuard roams.
- Two servers that are both behind NAT reach each other through endpoint discovery:
  - each agent reports the endpoints it sees for its peers;
  - the control plane gives the endpoint seen for one of them to the other.
- This works through NATs that keep one mapping per local port, which most cloud and home NATs do. A symmetric NAT needs a relay, which this decision leaves out. The server then shows its peers as unreachable.

**What crosses the mesh.** Nothing, unless Shipkeep opens it.

- An nftables table, `inet shipkeep_mesh`, written by the installer like `inet shipkeep_egress` (ADR 0023), accepts on `shipkeep0` only:
  - replies to connections the server opened;
  - ICMP echo;
  - in later decisions, the ports that M4.2 (DNS) and M4.4 (upstreams) open.

  It drops everything else.

- A server's SSH, Docker API or any other service bound to every address is therefore not reachable from the other servers through the mesh.
- A compromised server reaches the others only on what Shipkeep opened.

**Checks and failure.**

- The agent brings the interface up only when the module is present and the organization's range overlaps no address or route already on the server (a cloud VPC, Tailscale, a LAN).
- Otherwise it reports the mesh as unavailable, with the reason, in its facts, and the server keeps running its applications. Servers shows the reason.
- UDP 51820 must be open towards a server that has a public address: the installer and INSTALL.md say so.

**Scope.**

- Application servers and the single machine (ADR 0021) join the mesh.
- A control-plane-only machine (ADR 0028) joins it later, together with the move of the registry and of observability onto the private network (ADR 0030).
- Upgraded servers get the capability and the firewall table from the server installer's `--migrate yes`, as they got the builder.

**Order of work.**

1. This ADR.
2. The data model and the allocation of ranges and addresses (API), with the new proto fields.
3. The agent: key, interface, checks, `ConfigurePeers` with its validation, malicious inputs, and the local cache.
4. The installer: capability, firewall table, port check, `--migrate yes`.
5. The control plane: the peer sets, their versions and their delivery, then endpoint discovery.
6. The lab: three servers, one of them behind NAT, on containers with network namespaces. Then, for the acceptance of #224, three VMs at two providers (the maintainer's).

## Consequences

- **More privilege for the agent.** `CAP_NET_ADMIN` lets the agent change interfaces, routes and firewall rules. Its `docker` group already gives it more than that, so the added privilege is small, and the unit allows no other capability.
- **The mesh adds no path between servers.** The firewall table opens nothing by default, and later decisions open single ports with a reason. The threat model gains the mesh's entries: key handling, peer validation and the firewall default.
- **Endpoints come from administrators.** A server's endpoint is a public address an administrator declared, or one its peers saw. A wrong declared address costs that server its mesh, not its applications.
- **Symmetric NATs are not covered.** A server behind one has no mesh until a relay exists.
- **No renumbering.** The pool cannot change once servers are enrolled. Organizations beyond 256, or servers beyond 254 in one organization, need a larger pool at installation.
