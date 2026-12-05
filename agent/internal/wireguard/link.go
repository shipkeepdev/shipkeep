package wireguard

import (
	"context"
	"errors"
	"net/netip"
	"time"
)

// Link is the kernel's side of the mesh: shipkeep0, its address and its WireGuard device. The agent
// drives it over netlink, never through `ip` or `wg` (ADR 0033). Every call stops when its context
// ends, a request waiting for the kernel included.
type Link interface {
	// Conflicts reports whether an address or a route of the server, outside shipkeep0, overlaps
	// network: a cloud VPC, Tailscale or a LAN in the organization's range. A default route does not,
	// nor one inside mine, the server's own container block, when mine is valid (ADR 0034).
	Conflicts(ctx context.Context, network, mine netip.Prefix) (bool, error)
	// Up makes shipkeep0 exist as a WireGuard interface with address as its only address, and up. It
	// refuses an interface of that name that is not WireGuard. Without a container pool, IP
	// forwarding is off on shipkeep0 and no route of the agent's own goes through it. With one
	// (ADR 0034), forwarding is on, the firewall alone deciding what crosses, and the pool is routed
	// through shipkeep0.
	Up(ctx context.Context, address, pool netip.Prefix) error
	// Configure sets the device's private key and port, and makes peers its whole peer set. A peer
	// it keeps keeps its session, and the endpoint it roamed to when the set names none.
	Configure(ctx context.Context, key Key, port int, peers []Peer) error
	// Seen is where shipkeep0 last heard each peer from, for endpoint discovery (ADR 0033). A peer
	// it never heard from has no endpoint.
	Seen(ctx context.Context) ([]Seen, error)
	// Present reports whether shipkeep0 exists.
	Present(ctx context.Context) (bool, error)
	// Down removes shipkeep0, when it exists and is WireGuard.
	Down(ctx context.Context) error
}

// Seen is where shipkeep0 last heard one peer from: the source of its latest authenticated packet.
type Seen struct {
	PublicKey     [32]byte
	Endpoint      netip.AddrPort
	LastHandshake time.Time
}

// errNotWireGuard refuses to touch an interface named shipkeep0 that something else made.
var errNotWireGuard = errors.New(Interface + " exists and is not a WireGuard interface")
