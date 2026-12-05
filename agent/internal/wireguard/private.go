package wireguard

import (
	"errors"
	"net/netip"
)

// AcceptMark is the firewall mark Docker accepts (ADR 0034): the daemon starts with
// `bridge-accept-fwmark` set to this bit and mask. The table sets it, without clearing the other
// bits, on the first packet of the connections it lets through, and only on them.
const AcceptMark = 0x1000000

// Private is the private network's part of the mesh table (ADR 0034), built from the node's peer
// set and its private network set. The zero value of a prefix leaves out the rules that need it.
type Private struct {
	// Pool is the organization's container pool, Block the node's own /21 of it.
	Pool  netip.Prefix
	Block netip.Prefix
	// Pairs are the (source, destination) subnets of one environment, in both directions.
	Pairs [][2]netip.Prefix
	// Upstreams are the local containers that routes of other nodes name, each with one of those
	// nodes: only that node's Caddy reaches it.
	Upstreams []AllowedUpstream
}

// AllowedUpstream lets the node at Source, a WireGuard address, reach a local container at Target.
type AllowedUpstream struct {
	Source netip.Addr
	Target netip.AddrPort
}

// errNotIPv4 is a private part the table cannot take. The validated sets never make one.
var errNotIPv4 = errors.New("the private network's part of the mesh table holds a prefix or an address that is not IPv4")

// check refuses a private part the table cannot take: every prefix and address IPv4, a pool and a
// block each zero or valid, and every upstream with a port.
func (p *Private) check() error {
	if p == nil {
		return nil
	}
	ipv4 := func(prefix netip.Prefix) bool { return prefix.IsValid() && prefix.Addr().Is4() }
	for _, prefix := range []netip.Prefix{p.Pool, p.Block} {
		if prefix != (netip.Prefix{}) && !ipv4(prefix) {
			return errNotIPv4
		}
	}
	for _, pair := range p.Pairs {
		if !ipv4(pair[0]) || !ipv4(pair[1]) {
			return errNotIPv4
		}
	}
	for _, upstream := range p.Upstreams {
		if !upstream.Source.Is4() || !upstream.Target.Addr().Is4() || upstream.Target.Port() == 0 {
			return errNotIPv4
		}
	}
	return nil
}
