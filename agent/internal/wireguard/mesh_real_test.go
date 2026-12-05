//go:build integration && linux

package wireguard

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/jsimonetti/rtnetlink/v2"
	"github.com/jsimonetti/rtnetlink/v2/driver"
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// newNamespace makes a second network namespace and returns a handle on it; the test's own stays
// the server's.
func newNamespace(t *testing.T) *os.File {
	t.Helper()
	var ns *os.File
	onOwnThread(t, func(back func()) {
		if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
			t.Fatal(err)
		}
		var err error
		if ns, err = os.Open("/proc/thread-self/ns/net"); err != nil {
			t.Fatal(err)
		}
		back()
	})
	t.Cleanup(func() { _ = ns.Close() })
	return ns
}

// inNamespace runs f on a thread of its own inside ns: the sockets f opens belong to ns.
func inNamespace(t *testing.T, ns *os.File, f func()) {
	t.Helper()
	onOwnThread(t, func(back func()) {
		if err := unix.Setns(int(ns.Fd()), unix.CLONE_NEWNET); err != nil {
			t.Fatal(err)
		}
		defer back()
		f()
	})
}

// onOwnThread runs f locked to a thread, with back to return that thread to the test's namespace.
// A thread that cannot go back is never unlocked, so Go retires it.
func onOwnThread(t *testing.T, f func(back func())) {
	t.Helper()
	runtime.LockOSThread()
	origin, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	defer origin.Close() //nolint:errcheck // read-only handle
	returned := false
	back := func() {
		if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
			t.Fatalf("thread stuck in another namespace: %v", err)
		}
		returned = true
	}
	f(back)
	if returned {
		runtime.UnlockOSThread()
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func linkIndex(t *testing.T, conn *rtnetlink.Conn, name string) uint32 {
	t.Helper()
	links, err := conn.Link.List()
	must(t, err)
	for _, link := range links {
		if link.Attributes != nil && link.Attributes.Name == name {
			return link.Index
		}
	}
	t.Fatalf("no interface %s", name)
	return 0
}

func addressAndUp(t *testing.T, conn *rtnetlink.Conn, name, address string) {
	t.Helper()
	index := linkIndex(t, conn, name)
	prefix := netip.MustParsePrefix(address)
	ip := prefix.Addr().AsSlice()
	must(t, conn.Address.New(&rtnetlink.AddressMessage{Family: unix.AF_INET, PrefixLength: uint8(prefix.Bits()), Index: index, Attributes: &rtnetlink.AddressAttributes{Address: ip, Local: ip}})) //nolint:gosec // test prefixes
	must(t, conn.Link.Set(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Index: index, Flags: unix.IFF_UP, Change: unix.IFF_UP}))
}

// reach dials address with a short timeout and reads one line: nil when the server answered.
func reach(ctx context.Context, address string) error {
	conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer conn.Close() //nolint:errcheck // test connection
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	line, err := io.ReadAll(conn)
	if err != nil || string(line) != "ok\n" {
		return errors.New("no answer")
	}
	return nil
}

// serve answers every connection on listener with one line.
func serve(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		_, _ = conn.Write([]byte("ok\n"))
		_ = conn.Close()
	}
}

// The mesh of ADR 0033 against the kernel: this namespace is the server, a second one is a peer
// with a plain WireGuard interface, and a veth pair with public addresses joins them.
func TestRealMeshCarriesTrafficOnlyThroughItsFirewall(t *testing.T) {
	throwawayNamespace(t)
	peer := newNamespace(t)
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	must(t, conn.Link.New(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{
		Name: "uplink",
		Info: &rtnetlink.LinkInfo{Kind: "veth", Data: &driver.Veth{PeerInfo: &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{
			Name: "uplink", NetNS: rtnetlink.NetNSForFD(uint32(peer.Fd())), //nolint:gosec // a file descriptor
		}}}},
	}}))
	// Removed here, not left to the peer namespace's end, so the next test finds only loopback.
	t.Cleanup(func() {
		cleanup, err := rtnetlink.Dial(nil)
		if err != nil {
			return
		}
		defer func() { _ = cleanup.Close() }()
		if uplink, err := net.InterfaceByName("uplink"); err == nil {
			_ = cleanup.Link.Delete(uint32(uplink.Index)) //nolint:gosec // an interface index
		}
	})
	addressAndUp(t, conn, "uplink", "11.0.0.1/24")

	// The peer: WireGuard at 10.210.7.2, its endpoint 11.0.0.2:51820, a server on port 8080.
	peerKey, err := wgtypes.GeneratePrivateKey()
	must(t, err)
	dir := t.TempDir()
	key, err := LoadOrCreateKey(dir)
	must(t, err)
	serverKey, err := wgtypes.ParseKey(key.PublicKey())
	must(t, err)
	inNamespace(t, peer, func() {
		peerConn, err := rtnetlink.Dial(nil)
		must(t, err)
		defer peerConn.Close() //nolint:errcheck // test socket
		addressAndUp(t, peerConn, "uplink", "11.0.0.2/24")
		must(t, peerConn.Link.New(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{Name: "wg-peer", Info: &rtnetlink.LinkInfo{Kind: "wireguard"}}}))
		addressAndUp(t, peerConn, "wg-peer", "10.210.7.2/24")
		client, err := wgctrl.New()
		must(t, err)
		defer client.Close() //nolint:errcheck // test socket
		port := ListenPort
		must(t, client.ConfigureDevice("wg-peer", wgtypes.Config{PrivateKey: &peerKey, ListenPort: &port, Peers: []wgtypes.PeerConfig{{
			PublicKey: serverKey, Endpoint: &net.UDPAddr{IP: net.IPv4(11, 0, 0, 1), Port: ListenPort},
			AllowedIPs: []net.IPNet{{IP: net.IPv4(10, 210, 7, 1), Mask: net.CIDRMask(32, 32)}},
		}}}))
		listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "10.210.7.2:8080")
		must(t, err)
		t.Cleanup(func() { _ = listener.Close() })
		go serve(listener)
	})

	mesh := &Mesh{StateDir: dir, Key: key, Firewall: &Firewall{}, Link: NetlinkLink{}}
	set := func(version uint64, local string, peers ...*agentv1.WireGuardPeer) error {
		t.Helper()
		message := &agentv1.ConfigurePeers{Version: version, LocalAddress: local, ListenPort: ListenPort, Peers: peers}
		config, err := Validate(message, mesh.PublicKey())
		must(t, err)
		return mesh.Apply(t.Context(), message, config)
	}
	thePeer := &agentv1.WireGuardPeer{
		NodeId: testNode(2), PublicKey: peerKey.PublicKey().String(), Endpoint: "11.0.0.2:51820",
		AllowedIps: []string{"10.210.7.2/32"}, PersistentKeepalive: durationpb.New(25 * time.Second),
	}
	must(t, set(1, "10.210.7.1/24", thePeer))

	// The server reaches the peer through shipkeep0, and forwards nothing that comes in on it.
	must(t, reach(t.Context(), "10.210.7.2:8080"))
	forwarding, err := os.ReadFile("/proc/sys/net/ipv4/conf/" + Interface + "/forwarding")
	must(t, err)
	if strings.TrimSpace(string(forwarding)) != "0" {
		t.Fatalf("forwarding on %s is %q", Interface, forwarding)
	}

	// Where the server heard the peer from, for endpoint discovery: the peer's public address.
	seen := mesh.Seen(t.Context(), time.Now())
	if len(seen) != 1 || seen[0].Endpoint != netip.MustParseAddrPort("11.0.0.2:51820") || seen[0].PublicKey != [32]byte(peerKey.PublicKey()) {
		t.Fatalf("seen %+v", seen)
	}

	// The peer does not reach the server's own service through the mesh, because of the firewall:
	// without the table it does.
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "10.210.7.1:8081")
	must(t, err)
	defer listener.Close() //nolint:errcheck // test listener
	go serve(listener)
	fromPeer := func() (err error) {
		inNamespace(t, peer, func() { err = reach(t.Context(), "10.210.7.1:8081") })
		return err
	}
	if fromPeer() == nil {
		t.Fatal("the peer reached the server's service through the mesh")
	}
	tables, err := nftables.New()
	must(t, err)
	tables.DelTable(&nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable})
	must(t, tables.Flush())
	must(t, fromPeer())
	mesh.check(t.Context())
	if fromPeer() == nil {
		t.Fatal("the firewall did not come back at the next check")
	}

	// A set without the peer removes it; an older set that still has it changes nothing.
	must(t, set(2, "10.210.7.1/24"))
	if reach(t.Context(), "10.210.7.2:8080") == nil {
		t.Fatal("a removed peer is still reached")
	}
	must(t, set(1, "10.210.7.1/24", thePeer))
	if reach(t.Context(), "10.210.7.2:8080") == nil || mesh.Version() != 2 {
		t.Fatalf("an older set was applied, version %d", mesh.Version())
	}

	// After a restart, the kept set comes back without the control plane.
	must(t, set(3, "10.210.7.1/24", thePeer))
	must(t, NetlinkLink{}.Down(t.Context()))
	if reach(t.Context(), "10.210.7.2:8080") == nil {
		t.Fatal("still reached without shipkeep0")
	}
	restarted := &Mesh{StateDir: dir, Key: key, Firewall: &Firewall{}, Link: NetlinkLink{}}
	must(t, restarted.Restore(t.Context()))
	must(t, reach(t.Context(), "10.210.7.2:8080"))

	// A range that overlaps a network of the server leaves shipkeep0 down.
	addressAndUp(t, conn, "uplink", "10.210.9.1/24")
	err = set(4, "10.210.9.5/24")
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("applied over the server's own network: %v", err)
	}
	if present, err := (NetlinkLink{}).Present(t.Context()); err != nil || present {
		t.Fatalf("%s is up over a conflicting range", Interface)
	}
}

// A shipkeep0 that something else made, here a dummy interface with an address, is not the mesh's:
// Up and Down refuse it, and it stays as it was, its kind and its address included.
func TestRealLinkLeavesAForeignShipkeep0Alone(t *testing.T) {
	throwawayNamespace(t)
	conn, err := rtnetlink.Dial(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	foreign := &rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{Name: Interface, Info: &rtnetlink.LinkInfo{Kind: "dummy"}}}
	if err := conn.Link.New(foreign); err != nil {
		t.Fatal(err)
	}
	index, wireguard, err := find(conn)
	if err != nil || index == 0 || wireguard {
		t.Fatalf("the dummy %s: index %d, wireguard %v, %v", Interface, index, wireguard, err)
	}
	// Its own socket: the test's is closed by the time cleanups run.
	t.Cleanup(func() {
		cleanup, err := rtnetlink.Dial(nil)
		if err != nil {
			return
		}
		defer func() { _ = cleanup.Close() }()
		_ = cleanup.Link.Delete(index)
	})
	address := netip.MustParsePrefix("10.210.3.7/24")
	ip := address.Addr().AsSlice()
	if err := conn.Address.New(&rtnetlink.AddressMessage{Family: unix.AF_INET, PrefixLength: 24, Index: index, Attributes: &rtnetlink.AddressAttributes{Address: ip, Local: ip}}); err != nil {
		t.Fatal(err)
	}

	link := NetlinkLink{}
	if err := link.Up(t.Context(), netip.MustParsePrefix("10.210.9.1/24"), netip.Prefix{}); !errors.Is(err, errNotWireGuard) {
		t.Fatalf("Up on a foreign %s: %v", Interface, err)
	}
	if err := link.Down(t.Context()); !errors.Is(err, errNotWireGuard) {
		t.Fatalf("Down on a foreign %s: %v", Interface, err)
	}

	links, err := conn.Link.List()
	if err != nil {
		t.Fatal(err)
	}
	kind := ""
	for _, candidate := range links {
		if candidate.Index == index && candidate.Attributes != nil && candidate.Attributes.Info != nil {
			kind = candidate.Attributes.Info.Kind
		}
	}
	if kind != "dummy" {
		t.Fatalf("the foreign %s is now %q", Interface, kind)
	}
	addresses, err := conn.Address.List()
	if err != nil {
		t.Fatal(err)
	}
	var kept []string
	for _, existing := range addresses {
		if existing.Index == index && existing.Attributes != nil {
			if addr, ok := netip.AddrFromSlice(existing.Attributes.Address); ok {
				kept = append(kept, netip.PrefixFrom(addr.Unmap(), int(existing.PrefixLength)).String())
			}
		}
	}
	if len(kept) != 1 || kept[0] != address.String() {
		t.Fatalf("the foreign %s's addresses: %v", Interface, kept)
	}
}
