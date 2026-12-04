package wireguard

import "net/netip"

// AcceptMark is the firewall mark Docker accepts (ADR 0034): the daemon starts with
// `bridge-accept-fwmark` set to this bit and mask. The table sets it, without clearing the other
// bits, on the first packet of the connections it lets through, and only on them.
const AcceptMark = 0x1000000

// Private is the private network's part of the mesh table (ADR 0034), built from the node's peer
// set and its private network set. The zero value of a prefix leaves out the rules that need it.
type Private struct {
	// Range is the organization's /24: its servers' Caddy may reach the upstreams.
	Range netip.Prefix
	// Pool is the organization's container pool, Block the node's own /21 of it.
	Pool  netip.Prefix
	Block netip.Prefix
	// Pairs are the (source, destination) subnets of one environment, in both directions.
	Pairs [][2]netip.Prefix
	// Upstreams are the local containers that routes of other nodes name.
	Upstreams []netip.AddrPort
}
