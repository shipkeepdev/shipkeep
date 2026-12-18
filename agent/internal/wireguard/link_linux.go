//go:build linux

package wireguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"

	"github.com/jsimonetti/rtnetlink/v2"
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// NetlinkLink drives shipkeep0 with rtnetlink and WireGuard's generic netlink family. Each call
// opens its own sockets, in the network namespace of the calling thread.
type NetlinkLink struct{}

var _ Link = NetlinkLink{}

const wireguardKind = "wireguard"

// find returns shipkeep0's index, 0 when it does not exist, and whether it is WireGuard.
func find(conn *rtnetlink.Conn) (uint32, bool, error) {
	links, err := conn.Link.List()
	if err != nil {
		return 0, false, fmt.Errorf("list interfaces: %w", err)
	}
	for _, link := range links {
		if link.Attributes == nil || link.Attributes.Name != Interface {
			continue
		}
		return link.Index, link.Attributes.Info != nil && link.Attributes.Info.Kind == wireguardKind, nil
	}
	return 0, false, nil
}

// dial opens rtnetlink until ctx ends: closing the socket then ends a request waiting for the
// kernel. The caller calls the returned function when it is done.
func dial(ctx context.Context) (*rtnetlink.Conn, func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, fmt.Errorf("open rtnetlink: %w", err)
	}
	conn, err := rtnetlink.Dial(nil)
	if err != nil {
		return nil, nil, fmt.Errorf("open rtnetlink: %w", err)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	return conn, func() {
		stop()
		_ = conn.Close()
	}, nil
}

// cause is err, or the context's error when the context ended it.
func cause(ctx context.Context, err error) error {
	if err != nil && ctx.Err() != nil {
		return fmt.Errorf("%w (%w)", ctx.Err(), err)
	}
	return err
}

// Conflicts implements Link.
func (NetlinkLink) Conflicts(ctx context.Context, network, mine netip.Prefix) (found bool, err error) {
	conn, done, err := dial(ctx)
	if err != nil {
		return false, err
	}
	defer done()
	defer func() { err = cause(ctx, err) }()
	own, _, err := find(conn)
	if err != nil {
		return false, err
	}
	held, err := networks(own, conn.Address.List, conn.Route.List)
	return conflict(held, err, network, mine)
}

// conflict reports whether a network the server holds overlaps network, leaving out those inside
// mine, the server's own container block, when mine is valid (ADR 0034). A conflict among the
// networks held stands even when listing the rest failed (listed); without one, that error is
// returned.
func conflict(held []netip.Prefix, listed error, network, mine netip.Prefix) (bool, error) {
	for _, prefix := range held {
		inMine := mine.IsValid() && mine.Bits() <= prefix.Bits() && mine.Contains(prefix.Addr())
		if prefix.Overlaps(network) && !inMine {
			return true, nil
		}
	}
	return false, listed
}

// Networks lists the networks of the server outside shipkeep0, those Conflicts checks: the prefix
// of each of its addresses, and the destination of each IPv4 route but a default one. The server's
// facts report those in private space (PrivatePrefixes, ADR 0037).
func (NetlinkLink) Networks(ctx context.Context) (held []netip.Prefix, err error) {
	conn, done, err := dial(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	defer func() { err = cause(ctx, err) }()
	own, _, err := find(conn)
	if err != nil {
		return nil, err
	}
	if held, err = networks(own, conn.Address.List, conn.Route.List); err != nil {
		return nil, err
	}
	return held, nil
}

// networks lists the masked prefixes of the server's addresses, and of its IPv4 routes but a
// default one, leaving out those of shipkeep0 (own, 0 when it does not exist): the address and the
// route it holds are the mesh's own. When the routes cannot be listed, it returns the addresses'
// prefixes with the error, for a conflict they show to stand.
func networks(own uint32, addresses func() ([]rtnetlink.AddressMessage, error), routes func() ([]rtnetlink.RouteMessage, error)) ([]netip.Prefix, error) {
	listed, err := addresses()
	if err != nil {
		return nil, fmt.Errorf("list addresses: %w", err)
	}
	var held []netip.Prefix
	for _, address := range listed {
		if (own != 0 && address.Index == own) || address.Attributes == nil {
			continue
		}
		if ip, ok := netip.AddrFromSlice(address.Attributes.Address); ok {
			if prefix := netip.PrefixFrom(ip.Unmap(), int(address.PrefixLength)).Masked(); prefix.IsValid() {
				held = append(held, prefix)
			}
		}
	}
	table, err := routes()
	if err != nil {
		return held, fmt.Errorf("list routes: %w", err)
	}
	for _, route := range table {
		if route.Family != unix.AF_INET || route.DstLength == 0 || (own != 0 && route.Attributes.OutIface == own) {
			continue
		}
		if ip, ok := netip.AddrFromSlice(route.Attributes.Dst); ok {
			if prefix := netip.PrefixFrom(ip.Unmap(), int(route.DstLength)).Masked(); prefix.IsValid() {
				held = append(held, prefix)
			}
		}
	}
	return held, nil
}

// Up implements Link.
func (NetlinkLink) Up(ctx context.Context, address, pool netip.Prefix) (err error) {
	conn, done, err := dial(ctx)
	if err != nil {
		return err
	}
	defer done()
	defer func() { err = cause(ctx, err) }()
	index, wireguard, err := find(conn)
	if err != nil {
		return err
	}
	if index == 0 {
		// The kernel loads its WireGuard module for this, when the server has one.
		create := &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{Name: Interface, Info: &rtnetlink.LinkInfo{Kind: wireguardKind}}}
		if err := conn.Link.New(create); err != nil {
			return fmt.Errorf("create %s, which needs the kernel's WireGuard: %w", Interface, err)
		}
		if index, wireguard, err = find(conn); err != nil {
			return err
		}
	}
	if index == 0 || !wireguard {
		return errNotWireGuard
	}
	// Without a container pool the kernel never forwards what comes in on shipkeep0, whatever the
	// server's own setting. With one (ADR 0034) it forwards to the server's containers, and the
	// firewall's forward rules alone decide what crosses.
	forwarding := []byte("0\n")
	if pool.IsValid() {
		forwarding = []byte("1\n")
	}
	if err := os.WriteFile(filepath.Join("/proc/sys/net/ipv4/conf", Interface, "forwarding"), forwarding, 0o644); err != nil { //nolint:gosec // a sysctl file, mode unused
		return fmt.Errorf("set forwarding on %s: %w", Interface, err)
	}
	if err := setAddress(conn, index, address); err != nil {
		return err
	}
	up := &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Index: index, Flags: unix.IFF_UP, Change: unix.IFF_UP}
	if err := conn.Link.Set(up); err != nil {
		return fmt.Errorf("bring %s up: %w", Interface, err)
	}
	return setPoolRoute(conn, index, pool)
}

// setPoolRoute leaves the container pool as the only route of the agent's own through shipkeep0
// (ADR 0034), or none without a pool. The kernel's route for the organization's /24 is not the
// agent's and stays.
func setPoolRoute(conn *rtnetlink.Conn, index uint32, pool netip.Prefix) error {
	routes, err := conn.Route.List()
	if err != nil {
		return fmt.Errorf("list routes: %w", err)
	}
	present := false
	for _, route := range routes {
		if route.Family != unix.AF_INET || route.Attributes.OutIface != index || route.Protocol != unix.RTPROT_STATIC ||
			route.Table != unix.RT_TABLE_MAIN {
			continue
		}
		if ip, ok := netip.AddrFromSlice(route.Attributes.Dst); ok && pool.IsValid() &&
			netip.PrefixFrom(ip.Unmap(), int(route.DstLength)) == pool {
			present = true
			continue
		}
		if err := conn.Route.Delete(&route); err != nil {
			return fmt.Errorf("remove a route through %s: %w", Interface, err)
		}
	}
	if !pool.IsValid() || present {
		return nil
	}
	add := &rtnetlink.RouteMessage{
		Family: unix.AF_INET, DstLength: uint8(pool.Bits()), Table: unix.RT_TABLE_MAIN, //nolint:gosec // a /13, checked by Validate
		Protocol: unix.RTPROT_STATIC, Scope: unix.RT_SCOPE_LINK, Type: unix.RTN_UNICAST,
		Attributes: rtnetlink.RouteAttributes{Dst: pool.Addr().AsSlice(), OutIface: index},
	}
	if err := conn.Route.Add(add); err != nil {
		return fmt.Errorf("route the container pool through %s: %w", Interface, err)
	}
	return nil
}

// setAddress leaves address as shipkeep0's only address.
func setAddress(conn *rtnetlink.Conn, index uint32, address netip.Prefix) error {
	addresses, err := conn.Address.List()
	if err != nil {
		return fmt.Errorf("list addresses: %w", err)
	}
	present := false
	for _, existing := range addresses {
		if existing.Index != index || existing.Attributes == nil {
			continue
		}
		ip, ok := netip.AddrFromSlice(existing.Attributes.Address)
		if ok && ip.Unmap() == address.Addr() && int(existing.PrefixLength) == address.Bits() {
			present = true
			continue
		}
		if err := conn.Address.Delete(&existing); err != nil {
			return fmt.Errorf("remove another address of %s: %w", Interface, err)
		}
	}
	if present {
		return nil
	}
	ip := address.Addr().AsSlice()
	add := &rtnetlink.AddressMessage{
		Family: unix.AF_INET, PrefixLength: uint8(address.Bits()), Index: index, //nolint:gosec // a /24, checked by Validate
		Attributes: &rtnetlink.AddressAttributes{Address: ip, Local: ip},
	}
	if err := conn.Address.New(add); err != nil {
		return fmt.Errorf("set the address of %s: %w", Interface, err)
	}
	return nil
}

// Configure implements Link.
func (NetlinkLink) Configure(ctx context.Context, key Key, port int, peers []Peer) (err error) {
	private, err := wgtypes.ParseKey(key.Private().Expose())
	if err != nil {
		return errors.New("the node's WireGuard key does not parse")
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("open WireGuard's netlink: %w", err)
	}
	client, err := wgctrl.New()
	if err != nil {
		return fmt.Errorf("open WireGuard's netlink: %w", err)
	}
	// Closing the client ends a request waiting for the kernel.
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer func() {
		stop()
		_ = client.Close()
	}()
	defer func() { err = cause(ctx, err) }()
	device, err := client.Device(Interface)
	if err != nil {
		return fmt.Errorf("read %s: %w", Interface, err)
	}
	config := wgtypes.Config{PrivateKey: &private, ListenPort: &port}
	listed := make(map[wgtypes.Key]bool, len(peers))
	for _, peer := range peers {
		keepalive := peer.Keepalive
		wire := wgtypes.PeerConfig{
			PublicKey: wgtypes.Key(peer.PublicKey), PersistentKeepaliveInterval: &keepalive, ReplaceAllowedIPs: true,
			AllowedIPs: []net.IPNet{{IP: peer.AllowedIP.AsSlice(), Mask: net.CIDRMask(32, 32)}},
		}
		if peer.Block.IsValid() {
			wire.AllowedIPs = append(wire.AllowedIPs, net.IPNet{IP: peer.Block.Addr().AsSlice(), Mask: net.CIDRMask(BlockBits, 32)})
		}
		if peer.Endpoint.IsValid() {
			wire.Endpoint = net.UDPAddrFromAddrPort(peer.Endpoint)
		}
		listed[wire.PublicKey] = true
		config.Peers = append(config.Peers, wire)
	}
	// Peers that left the set are removed one by one: replacing the whole set would end every
	// session and forget the endpoints that peers behind a NAT roamed to.
	for _, existing := range device.Peers {
		if !listed[existing.PublicKey] {
			config.Peers = append(config.Peers, wgtypes.PeerConfig{PublicKey: existing.PublicKey, Remove: true})
		}
	}
	if err := client.ConfigureDevice(Interface, config); err != nil {
		return fmt.Errorf("configure %s: %w", Interface, err)
	}
	return nil
}

// Seen implements Link.
func (NetlinkLink) Seen(ctx context.Context) ([]Seen, error) {
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("open WireGuard's netlink: %w", err)
	}
	client, err := wgctrl.New()
	if err != nil {
		return nil, fmt.Errorf("open WireGuard's netlink: %w", err)
	}
	// Closing the client ends a request waiting for the kernel.
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer func() {
		stop()
		_ = client.Close()
	}()
	device, err := client.Device(Interface)
	if err != nil {
		return nil, cause(ctx, fmt.Errorf("read %s: %w", Interface, err))
	}
	seen := make([]Seen, 0, len(device.Peers))
	for _, peer := range device.Peers {
		entry := Seen{PublicKey: peer.PublicKey, LastHandshake: peer.LastHandshakeTime}
		if peer.Endpoint != nil {
			endpoint := peer.Endpoint.AddrPort()
			entry.Endpoint = netip.AddrPortFrom(endpoint.Addr().Unmap(), endpoint.Port())
		}
		seen = append(seen, entry)
	}
	return seen, nil
}

// Present implements Link.
func (NetlinkLink) Present(ctx context.Context) (bool, error) {
	conn, done, err := dial(ctx)
	if err != nil {
		return false, err
	}
	defer done()
	index, _, err := find(conn)
	return index != 0, cause(ctx, err)
}

// Down implements Link.
func (NetlinkLink) Down(ctx context.Context) (err error) {
	conn, done, err := dial(ctx)
	if err != nil {
		return err
	}
	defer done()
	defer func() { err = cause(ctx, err) }()
	index, wireguard, err := find(conn)
	if err != nil || index == 0 {
		return err
	}
	if !wireguard {
		return errNotWireGuard
	}
	if err := conn.Link.Delete(index); err != nil {
		return fmt.Errorf("remove %s: %w", Interface, err)
	}
	return nil
}
