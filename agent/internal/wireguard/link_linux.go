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
func (NetlinkLink) Conflicts(ctx context.Context, network netip.Prefix) (found bool, err error) {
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
	addresses, err := conn.Address.List()
	if err != nil {
		return false, fmt.Errorf("list addresses: %w", err)
	}
	for _, address := range addresses {
		if (own != 0 && address.Index == own) || address.Attributes == nil {
			continue
		}
		if ip, ok := netip.AddrFromSlice(address.Attributes.Address); ok {
			prefix := netip.PrefixFrom(ip.Unmap(), int(address.PrefixLength)).Masked()
			if prefix.IsValid() && prefix.Overlaps(network) {
				return true, nil
			}
		}
	}
	routes, err := conn.Route.List()
	if err != nil {
		return false, fmt.Errorf("list routes: %w", err)
	}
	for _, route := range routes {
		if route.Family != unix.AF_INET || route.DstLength == 0 || (own != 0 && route.Attributes.OutIface == own) {
			continue
		}
		if ip, ok := netip.AddrFromSlice(route.Attributes.Dst); ok {
			prefix := netip.PrefixFrom(ip.Unmap(), int(route.DstLength)).Masked()
			if prefix.IsValid() && prefix.Overlaps(network) {
				return true, nil
			}
		}
	}
	return false, nil
}

// Up implements Link.
func (NetlinkLink) Up(ctx context.Context, address netip.Prefix) (err error) {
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
	// The kernel never forwards what comes in on shipkeep0, whatever the server's own setting.
	if err := os.WriteFile(filepath.Join("/proc/sys/net/ipv4/conf", Interface, "forwarding"), []byte("0\n"), 0o644); err != nil { //nolint:gosec // a sysctl file, mode unused
		return fmt.Errorf("turn forwarding off on %s: %w", Interface, err)
	}
	if err := setAddress(conn, index, address); err != nil {
		return err
	}
	up := &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Index: index, Flags: unix.IFF_UP, Change: unix.IFF_UP}
	if err := conn.Link.Set(up); err != nil {
		return fmt.Errorf("bring %s up: %w", Interface, err)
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
