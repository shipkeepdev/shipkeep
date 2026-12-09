//go:build integration && linux

package wireguard

import (
	"context"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jsimonetti/rtnetlink/v2"
	"golang.org/x/sys/unix"
	"golang.zx2c4.com/wireguard/wgctrl"
	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// dummy makes a dummy interface with address, removed at the end of the test with a socket of its
// own, so the next test finds only loopback.
func dummy(t *testing.T, name, address string) {
	t.Helper()
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	must(t, conn.Link.New(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Attributes: &rtnetlink.LinkAttributes{Name: name, Info: &rtnetlink.LinkInfo{Kind: "dummy"}}}))
	t.Cleanup(func() {
		cleanup, err := rtnetlink.Dial(nil)
		if err != nil {
			return
		}
		defer func() { _ = cleanup.Close() }()
		if link, err := net.InterfaceByName(name); err == nil {
			_ = cleanup.Link.Delete(uint32(link.Index)) //nolint:gosec // an interface index
		}
	})
	addressAndUp(t, conn, name, address)
}

// poolRoutes lists the agent's own routes through shipkeep0.
func poolRoutes(t *testing.T) []netip.Prefix {
	t.Helper()
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	index := linkIndex(t, conn, Interface)
	routes, err := conn.Route.List()
	must(t, err)
	var prefixes []netip.Prefix
	for _, route := range routes {
		if route.Family != unix.AF_INET || route.Attributes.OutIface != index || route.Protocol != unix.RTPROT_STATIC {
			continue
		}
		if ip, ok := netip.AddrFromSlice(route.Attributes.Dst); ok {
			prefixes = append(prefixes, netip.PrefixFrom(ip, int(route.DstLength)))
		}
	}
	return prefixes
}

func forwarding(t *testing.T) string {
	t.Helper()
	value, err := os.ReadFile("/proc/sys/net/ipv4/conf/" + Interface + "/forwarding")
	must(t, err)
	return strings.TrimSpace(string(value))
}

func allowedIPs(t *testing.T) []string {
	t.Helper()
	client, err := wgctrl.New()
	must(t, err)
	defer client.Close() //nolint:errcheck // test socket
	device, err := client.Device(Interface)
	must(t, err)
	var allowed []string
	for _, peer := range device.Peers {
		for _, network := range peer.AllowedIPs {
			allowed = append(allowed, network.String())
		}
	}
	slices.Sort(allowed)
	return allowed
}

// ADR 0034 on a real kernel: a container pool routes the pool through shipkeep0, turns forwarding
// on there and gives each peer its block; a set without it takes all three back. The node's own
// environments' networks, in its block, do not conflict with the pool; another network in it does.
func TestRealMeshRoutesTheContainerPool(t *testing.T) {
	throwawayNamespace(t)
	dir := t.TempDir()
	key, err := LoadOrCreateKey(dir)
	must(t, err)
	mesh := &Mesh{StateDir: dir, Key: key, Firewall: &Firewall{}, Link: NetlinkLink{}}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = NetlinkLink{}.Down(ctx)
	})
	peerKey, err := wgtypes.GeneratePrivateKey()
	must(t, err)
	set := func(version uint64, pool string) error {
		t.Helper()
		peer := &agentv1.WireGuardPeer{NodeId: testNode(2), PublicKey: peerKey.PublicKey().String(), AllowedIps: []string{"10.210.7.2/32"}}
		if pool != "" {
			peer.AllowedIps = append(peer.AllowedIps, "10.216.16.0/21")
		}
		message := &agentv1.ConfigurePeers{Version: version, LocalAddress: "10.210.7.1/24", ListenPort: ListenPort, Peers: []*agentv1.WireGuardPeer{peer}, ContainerPool: pool}
		config, err := Validate(message, mesh.PublicKey())
		must(t, err)
		return mesh.Apply(t.Context(), message, config)
	}

	// The node's own environment network, inside its block 10.216.8.0/21, as Docker makes it.
	dummy(t, "sk-own-env", "10.216.8.1/27")
	must(t, set(1, "10.216.0.0/13"))
	if routes := poolRoutes(t); !slices.Equal(routes, []netip.Prefix{netip.MustParsePrefix("10.216.0.0/13")}) {
		t.Fatalf("routes through %s: %v", Interface, routes)
	}
	if got := forwarding(t); got != "1" {
		t.Fatalf("forwarding on %s = %s with a pool", Interface, got)
	}
	if got := allowedIPs(t); !slices.Equal(got, []string{"10.210.7.2/32", "10.216.16.0/21"}) {
		t.Fatalf("allowed IPs %v", got)
	}
	// Applying the same set again adds no second route.
	must(t, set(1, "10.216.0.0/13"))
	if routes := poolRoutes(t); len(routes) != 1 {
		t.Fatalf("routes after the same set again: %v", routes)
	}
	// shipkeep0 set down and up loses the pool route, and forwarding is turned off by hand: the
	// next check puts both back, without a new set.
	conn, err := rtnetlink.Dial(nil)
	must(t, err)
	index := linkIndex(t, conn, Interface)
	must(t, conn.Link.Set(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Index: index, Change: unix.IFF_UP}))
	must(t, conn.Link.Set(&rtnetlink.LinkMessage{Family: unix.AF_UNSPEC, Index: index, Flags: unix.IFF_UP, Change: unix.IFF_UP}))
	_ = conn.Close()
	must(t, os.WriteFile("/proc/sys/net/ipv4/conf/"+Interface+"/forwarding", []byte("0\n"), 0o644)) //nolint:gosec // a sysctl file, mode unused
	if routes := poolRoutes(t); len(routes) != 0 {
		t.Fatalf("the pool route survived the link going down, so this checks nothing: %v", routes)
	}
	mesh.check(t.Context())
	if routes := poolRoutes(t); !slices.Equal(routes, []netip.Prefix{netip.MustParsePrefix("10.216.0.0/13")}) || forwarding(t) != "1" {
		t.Fatalf("after a check: routes %v, forwarding %s", routes, forwarding(t))
	}

	// Without the pool: no route of the agent's own, forwarding off, the address alone.
	must(t, set(2, ""))
	if routes := poolRoutes(t); len(routes) != 0 {
		t.Fatalf("routes left without a pool: %v", routes)
	}
	if got := forwarding(t); got != "0" {
		t.Fatalf("forwarding on %s = %s without a pool", Interface, got)
	}
	if got := allowedIPs(t); !slices.Equal(got, []string{"10.210.7.2/32"}) {
		t.Fatalf("allowed IPs without a pool %v", got)
	}

	// A network of the server inside another server's block overlaps the pool (#654): shipkeep0
	// stays up and runs the set as if it had no pool, and the mesh says so.
	dummy(t, "sk-foreign", "10.216.16.1/27")
	must(t, set(3, "10.216.0.0/13"))
	if present, err := (NetlinkLink{}).Present(t.Context()); err != nil || !present {
		t.Fatalf("%s went down over a pool that overlaps: %v %v", Interface, present, err)
	}
	if routes, got, ips := poolRoutes(t), forwarding(t), allowedIPs(t); len(routes) != 0 || got != "0" || !slices.Equal(ips, []string{"10.210.7.2/32"}) {
		t.Fatalf("with a pool that overlaps: routes %v, forwarding %s, allowed IPs %v", routes, got, ips)
	}
	if !mesh.PoolOverlaps() || mesh.Version() != 3 {
		t.Fatalf("overlaps %v, version %d", mesh.PoolOverlaps(), mesh.Version())
	}
	// The network goes: the next check takes the pool back.
	conn, err = rtnetlink.Dial(nil)
	must(t, err)
	must(t, conn.Link.Delete(linkIndex(t, conn, "sk-foreign")))
	_ = conn.Close()
	mesh.check(t.Context())
	if routes, got, ips := poolRoutes(t), forwarding(t), allowedIPs(t); !slices.Equal(routes, []netip.Prefix{netip.MustParsePrefix("10.216.0.0/13")}) || got != "1" || !slices.Equal(ips, []string{"10.210.7.2/32", "10.216.16.0/21"}) {
		t.Fatalf("after the overlap went: routes %v, forwarding %s, allowed IPs %v", routes, got, ips)
	}
	if mesh.PoolOverlaps() {
		t.Fatal("the pool still overlaps after the network went")
	}
}
