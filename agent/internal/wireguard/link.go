package wireguard

import (
	"context"
	"errors"
	"net/netip"
)

// Link is the kernel's side of the mesh: shipkeep0, its address and its WireGuard device. The agent
// drives it over netlink, never through `ip` or `wg` (ADR 0033). Every call stops when its context
// ends, a request waiting for the kernel included.
type Link interface {
	// Conflicts reports whether an address or a route of the server, outside shipkeep0, overlaps
	// network: a cloud VPC, Tailscale or a LAN in the organization's range. A default route does not.
	Conflicts(ctx context.Context, network netip.Prefix) (bool, error)
	// Up makes shipkeep0 exist as a WireGuard interface with address as its only address, IP
	// forwarding off, and up. It refuses an interface of that name that is not WireGuard.
	Up(ctx context.Context, address netip.Prefix) error
	// Configure sets the device's private key and port, and makes peers its whole peer set. A peer
	// it keeps keeps its session, and the endpoint it roamed to when the set names none.
	Configure(ctx context.Context, key Key, port int, peers []Peer) error
	// Present reports whether shipkeep0 exists.
	Present(ctx context.Context) (bool, error)
	// Down removes shipkeep0, when it exists and is WireGuard.
	Down(ctx context.Context) error
}

// errNotWireGuard refuses to touch an interface named shipkeep0 that something else made.
var errNotWireGuard = errors.New(Interface + " exists and is not a WireGuard interface")
