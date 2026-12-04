//go:build integration && linux

package wireguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/jsimonetti/rtnetlink/v2"
	"github.com/jsimonetti/rtnetlink/v2/driver"
	"golang.org/x/sys/unix"
)

// vethTo makes a veth pair: local in this namespace, remote in ns, removed at the end of the test
// with a socket of its own.
func vethTo(t *testing.T, ns *os.File, local, remote string) {
	t.Helper()
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	must(t, conn.Link.New(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{
		Name: local,
		Info: &rtnetlink.LinkInfo{Kind: "veth", Data: &driver.Veth{PeerInfo: &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{
			Name: remote, NetNS: rtnetlink.NetNSForFD(uint32(ns.Fd())), //nolint:gosec // a file descriptor
		}}}},
	}}))
	t.Cleanup(func() {
		cleanup, err := rtnetlink.Dial(nil)
		if err != nil {
			return
		}
		defer func() { _ = cleanup.Close() }()
		if link, err := net.InterfaceByName(local); err == nil {
			_ = cleanup.Link.Delete(uint32(link.Index)) //nolint:gosec // an interface index
		}
	})
}

// route adds a route to destination, through gateway when it is valid, on the interface named.
func route(t *testing.T, conn *rtnetlink.Conn, destination, gateway, through string) {
	t.Helper()
	prefix := netip.MustParsePrefix(destination)
	message := &rtnetlink.RouteMessage{
		Family: unix.AF_INET, DstLength: uint8(prefix.Bits()), Table: unix.RT_TABLE_MAIN, //nolint:gosec // test prefixes
		Protocol: unix.RTPROT_STATIC, Scope: unix.RT_SCOPE_LINK, Type: unix.RTN_UNICAST,
		Attributes: rtnetlink.RouteAttributes{Dst: prefix.Addr().AsSlice(), OutIface: linkIndex(t, conn, through)},
	}
	if gateway != "" {
		message.Scope = unix.RT_SCOPE_UNIVERSE
		message.Attributes.Gateway = netip.MustParseAddr(gateway).AsSlice()
	}
	must(t, conn.Route.Add(message))
}

func extraAddress(t *testing.T, conn *rtnetlink.Conn, name, address string) {
	t.Helper()
	prefix := netip.MustParsePrefix(address)
	ip := prefix.Addr().AsSlice()
	must(t, conn.Address.New(&rtnetlink.AddressMessage{Family: unix.AF_INET, PrefixLength: uint8(prefix.Bits()), Index: linkIndex(t, conn, name), Attributes: &rtnetlink.AddressAttributes{Address: ip, Local: ip}})) //nolint:gosec // test prefixes
}

// dialFrom connects from source to address, and reads one line: nil when the server answered.
func dialFrom(ctx context.Context, source, address string) error {
	dialer := net.Dialer{Timeout: 2 * time.Second, LocalAddr: &net.TCPAddr{IP: net.ParseIP(source)}}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer conn.Close() //nolint:errcheck // test connection
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	line := make([]byte, 3)
	if n, err := conn.Read(line); err != nil || string(line[:n]) != "ok\n" {
		return errors.New("no answer")
	}
	return nil
}

// ADR 0034 against the kernel. This namespace is server B: shipkeep0 is a veth to peer A, whose
// environments are 10.216.8.0/27 (prod) and 10.216.8.32/27 (staging); skprod is a veth to a
// container C of prod, 10.216.56.0/27; skstaging is staging's bridge, 10.216.56.32/27. The table
// pairs each environment's subnets and opens C's port 8081 to A's Caddy, nothing else; a forged
// source from C does not leave B.
func TestRealPrivateNetworkFirewallPassesOnlyOneEnvironmentsPairs(t *testing.T) {
	throwawayNamespace(t)
	peer, container := newNamespace(t), newNamespace(t)
	vethTo(t, peer, Interface, "uplink")
	vethTo(t, container, "skprod", "eth0")
	dummy(t, "skstaging", "10.216.56.33/27")
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	addressAndUp(t, conn, Interface, "10.210.7.1/24")
	addressAndUp(t, conn, "skprod", "10.216.56.1/27")
	route(t, conn, "10.216.0.0/13", "", Interface)
	route(t, conn, "10.216.8.0/21", "10.210.7.2", Interface)
	must(t, os.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1\n"), 0o644)) //nolint:gosec // a sysctl file, mode unused

	// received is A's staging listener, set up inside A's namespace.
	var received net.PacketConn

	inNamespace(t, peer, func() {
		peerConn, err := rtnetlink.Dial(nil)
		must(t, err)
		defer peerConn.Close() //nolint:errcheck // test socket
		addressAndUp(t, peerConn, "uplink", "10.210.7.2/24")
		extraAddress(t, peerConn, "uplink", "10.216.8.5/32")
		extraAddress(t, peerConn, "uplink", "10.216.8.40/32")
		// Another server's mesh address, whose routes name no upstream here.
		extraAddress(t, peerConn, "uplink", "10.210.7.3/32")
		route(t, peerConn, "10.216.56.0/21", "10.210.7.1", "uplink")
		// A listener of staging on A, for the forged datagram below.
		packets, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp", "10.216.8.40:9999")
		must(t, err)
		t.Cleanup(func() { _ = packets.Close() })
		received = packets
	})
	inNamespace(t, container, func() {
		containerConn, err := rtnetlink.Dial(nil)
		must(t, err)
		defer containerConn.Close() //nolint:errcheck // test socket
		addressAndUp(t, containerConn, "eth0", "10.216.56.2/27")
		// The forged address, of staging's subnet, that a compromised container would use.
		extraAddress(t, containerConn, "eth0", "10.216.56.40/32")
		must(t, containerConn.Route.Add(&rtnetlink.RouteMessage{
			Family: unix.AF_INET, Table: unix.RT_TABLE_MAIN, Protocol: unix.RTPROT_STATIC, Scope: unix.RT_SCOPE_UNIVERSE, Type: unix.RTN_UNICAST,
			Attributes: rtnetlink.RouteAttributes{Gateway: net.IPv4(10, 216, 56, 1).To4(), OutIface: linkIndex(t, containerConn, "eth0")},
		}))
		for _, address := range []string{"10.216.56.2:8080", "10.216.56.2:8081"} {
			listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", address)
			must(t, err)
			t.Cleanup(func() { _ = listener.Close() })
			go serve(listener)
		}
	})

	private := &Private{
		Pool:  netip.MustParsePrefix("10.216.0.0/13"),
		Block: netip.MustParsePrefix("10.216.56.0/21"),
		Pairs: [][2]netip.Prefix{
			{netip.MustParsePrefix("10.216.8.0/27"), netip.MustParsePrefix("10.216.56.0/27")},
			{netip.MustParsePrefix("10.216.56.0/27"), netip.MustParsePrefix("10.216.8.0/27")},
			{netip.MustParsePrefix("10.216.8.32/27"), netip.MustParsePrefix("10.216.56.32/27")},
			{netip.MustParsePrefix("10.216.56.32/27"), netip.MustParsePrefix("10.216.8.32/27")},
		},
		Upstreams: []AllowedUpstream{{Source: netip.MustParseAddr("10.210.7.2"), Target: netip.MustParseAddrPort("10.216.56.2:8081")}},
	}
	must(t, SetFirewall(t.Context(), private))
	tables, err := nftables.New()
	must(t, err)
	if intact, err := firewallIntact(tables, private); err != nil || !intact {
		t.Fatalf("the table just written is not intact: %v %v", intact, err)
	}

	// An element taken out of a set by hand is seen, and put back with the rest.
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	sets, err := tables.GetSets(table)
	must(t, err)
	for _, set := range sets {
		if set.Name != upstreamsSet {
			continue
		}
		elements, err := tables.GetSetElements(set)
		must(t, err)
		must(t, tables.SetDeleteElements(set, elements))
		must(t, tables.Flush())
	}
	if intact, err := firewallIntact(tables, private); err != nil || intact {
		t.Fatalf("a set emptied by hand counts as intact: %v %v", intact, err)
	}
	must(t, SetFirewall(t.Context(), private))
	if intact, err := firewallIntact(tables, private); err != nil || !intact {
		t.Fatalf("the set did not come back: %v %v", intact, err)
	}
	// The mesh's table without a private network is another table.
	if intact, err := firewallIntact(tables, nil); err != nil || intact {
		t.Fatalf("the private table counts as the plain one: %v %v", intact, err)
	}

	from := func(source, address string) error {
		var err error
		inNamespace(t, peer, func() { err = dialFrom(t.Context(), source, address) })
		return err
	}
	if err := from("10.216.8.5", "10.216.56.2:8080"); err != nil {
		t.Fatalf("prod on A did not reach prod on B: %v", err)
	}
	if err := from("10.216.8.40", "10.216.56.2:8080"); err == nil {
		t.Fatal("staging on A reached prod on B")
	}
	if err := from("10.210.7.2", "10.216.56.2:8081"); err != nil {
		t.Fatalf("A's Caddy did not reach an upstream: %v", err)
	}
	if err := from("10.210.7.2", "10.216.56.2:8080"); err == nil {
		t.Fatal("A's mesh address reached a port that is no upstream")
	}
	if err := from("10.210.7.3", "10.216.56.2:8081"); err == nil {
		t.Fatal("a server reached an upstream that only another server's routes name")
	}

	forged := func() bool {
		inNamespace(t, container, func() {
			sender, err := net.DialUDP("udp", &net.UDPAddr{IP: net.IPv4(10, 216, 56, 40)}, &net.UDPAddr{IP: net.IPv4(10, 216, 8, 40), Port: 9999})
			must(t, err)
			defer sender.Close() //nolint:errcheck // test socket
			_, _ = sender.Write([]byte("forged"))
		})
		_ = received.SetReadDeadline(time.Now().Add(time.Second))
		buffer := make([]byte, 16)
		n, _, err := received.ReadFrom(buffer)
		return err == nil && string(buffer[:n]) == "forged"
	}
	if forged() {
		t.Fatal("a container of prod reached staging on A with staging's address")
	}
	// The same forgery without the reverse path check: the pairs alone let it through, which is
	// why the check is there.
	unchecked := *private
	unchecked.Pool = netip.Prefix{}
	must(t, SetFirewall(t.Context(), &unchecked))
	if !forged() {
		t.Fatal("the forged datagram did not pass without the reverse path check: the test proves nothing")
	}
}
