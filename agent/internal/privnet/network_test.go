package privnet

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

type fixedMesh struct {
	address  netip.Prefix
	overlaps bool
}

func (m fixedMesh) Address() netip.Prefix { return m.address }

func (m fixedMesh) PoolOverlaps() bool { return m.overlaps }

// testNetwork is a network whose firewall records the private parts it is given.
func testNetwork(t *testing.T, mesh Mesh) (*Network, func() []*wireguard.Private) {
	t.Helper()
	var mu sync.Mutex
	var given []*wireguard.Private
	firewall := &wireguard.Firewall{Set: func(_ context.Context, private *wireguard.Private) error {
		mu.Lock()
		defer mu.Unlock()
		given = append(given, private)
		return nil
	}}
	answerer := &Answerer{}
	network := &Network{
		StateDir: t.TempDir(), Firewall: firewall, Mesh: mesh, Answerer: answerer, Server: &Server{Answerer: answerer},
		Overlaps: func(context.Context, netip.Prefix) (bool, error) { return false, nil },
	}
	return network, func() []*wireguard.Private {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(given)
	}
}

func apply(t *testing.T, network *Network, message func() *agentv1.ConfigurePrivateNetwork) error {
	t.Helper()
	wire := message()
	config, err := network.Validate(wire)
	if err != nil {
		t.Fatal(err)
	}
	return network.Apply(t.Context(), wire, config)
}

func TestNetworkGivesTheFirewallEachEnvironmentsPairsAndTheDNSItsNames(t *testing.T) {
	network, given := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.7/24")})
	must(t, apply(t, network, validSet))
	if network.Version() != 3 {
		t.Fatalf("version %d", network.Version())
	}
	parts := given()
	if len(parts) != 1 {
		t.Fatalf("%d firewall settings", len(parts))
	}
	private := parts[0]
	pair := func(a, b string) [2]netip.Prefix {
		return [2]netip.Prefix{netip.MustParsePrefix(a), netip.MustParsePrefix(b)}
	}
	want := [][2]netip.Prefix{
		pair("10.216.8.0/27", "10.216.56.0/27"), pair("10.216.56.0/27", "10.216.8.0/27"),
		pair("10.216.72.32/27", "10.216.56.0/27"), pair("10.216.56.0/27", "10.216.72.32/27"),
	}
	upstream := netip.MustParseAddrPort("10.216.56.2:8080")
	wantUpstreams := []wireguard.AllowedUpstream{
		{Source: netip.MustParseAddr("10.210.3.1"), Target: upstream}, {Source: netip.MustParseAddr("10.210.3.9"), Target: upstream},
	}
	if private.Block != netip.MustParsePrefix("10.216.56.0/21") || !slices.Equal(private.Pairs, want) || !slices.Equal(private.Upstreams, wantUpstreams) {
		t.Fatalf("private part %+v", private)
	}
	if gateways := network.Answerer.Gateways(); len(gateways) != 2 {
		t.Fatalf("DNS gateways %v", gateways)
	}
	// An older set changes nothing; the same version is given again.
	older := validSet()
	older.Version = 2
	older.Environments = nil
	config, err := Validate(older, netip.MustParseAddr("10.210.3.7"))
	must(t, err)
	must(t, network.Apply(t.Context(), older, config))
	if network.Version() != 3 || len(given()) != 1 {
		t.Fatalf("an older set was applied: version %d", network.Version())
	}
	must(t, apply(t, network, validSet))
	if len(given()) != 2 {
		t.Fatal("the same version was not given again")
	}
}

func TestNetworkRestoresTheKeptSetAtStart(t *testing.T) {
	network, given := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.7/24")})
	must(t, network.Restore(t.Context()))
	if len(given()) != 0 || network.Version() != 0 {
		t.Fatal("a set was restored from an empty state directory")
	}
	must(t, apply(t, network, validSet))
	before, err := os.Stat(filepath.Join(network.StateDir, File))
	must(t, err)
	again := &Network{StateDir: network.StateDir, Firewall: network.Firewall, Mesh: network.Mesh, Answerer: &Answerer{}, Server: &Server{}}
	again.Server.Answerer = again.Answerer
	must(t, again.Restore(t.Context()))
	if again.Version() != 3 || len(given()) != 2 {
		t.Fatalf("the kept set was not restored: version %d", again.Version())
	}
	// Restoring writes nothing: a full disk cannot keep the kept set from the firewall.
	after, err := os.Stat(filepath.Join(network.StateDir, File))
	if err != nil || !os.SameFile(before, after) || !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("the kept set was written again at start: %v", err)
	}
	kept, _, err := Load(t.Context(), network.StateDir, netip.MustParseAddr("10.210.3.7"))
	if err != nil || !proto.Equal(kept, validSet()) {
		t.Fatalf("kept %v, %v", kept, err)
	}
}

// The version the node reports is the one its firewall holds: a set whose firewall write fails
// leaves the previous version, and the same set sent again moves it once the write succeeds.
func TestNetworkReportsOnlyAVersionItsFirewallHolds(t *testing.T) {
	network, _ := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.7/24")})
	network.Firewall.Set = func(context.Context, *wireguard.Private) error { return errors.New("no nf_tables") }
	if err := apply(t, network, validSet); err == nil || network.Version() != 0 {
		t.Fatalf("a set the firewall refused: %v, version %d", err, network.Version())
	}
	network.Firewall.Set = func(context.Context, *wireguard.Private) error { return nil }
	must(t, apply(t, network, validSet))
	if network.Version() != 3 {
		t.Fatalf("the same set sent again: version %d", network.Version())
	}
	// An older set than the one held is still ignored, failed write or not.
	older := validSet()
	older.Version = 2
	config, err := network.Validate(older)
	must(t, err)
	network.Firewall.Set = func(context.Context, *wireguard.Private) error { return errors.New("no nf_tables") }
	must(t, network.Apply(t.Context(), older, config))
	if network.Version() != 3 {
		t.Fatalf("an older set moved the version to %d", network.Version())
	}
}

// Without a WireGuard address the set is taken for any block of the pool, without upstreams: no
// other node reaches the node yet.
func TestNetworkWithoutAMeshAddressTakesNoUpstream(t *testing.T) {
	network, given := testNetwork(t, fixedMesh{})
	if _, err := network.Validate(validSet()); err == nil {
		t.Fatal("upstreams were taken without a mesh address")
	}
	must(t, apply(t, network, func() *agentv1.ConfigurePrivateNetwork {
		set := validSet()
		set.Environments[0].Upstreams = nil
		return set
	}))
	if parts := given(); len(parts) != 1 || len(parts[0].Upstreams) != 0 {
		t.Fatalf("parts %+v", parts)
	}
	// With the address, another node's block is refused.
	other, _ := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.8/24")})
	if _, err := other.Validate(validSet()); err == nil {
		t.Fatal("a set for another node's block was taken")
	}
}

// #654: while the mesh leaves out a container pool that overlaps a network of the server, the
// node serves no routed network, and says why.
func TestNetworkIsUnreadyWhileThePoolOverlapsANetworkOfTheServer(t *testing.T) {
	network, _ := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.7/24"), overlaps: true})
	dir := t.TempDir()
	status := filepath.Join(dir, "status")
	must(t, os.WriteFile(status, []byte("CapEff:\t0000000000001400\n"), 0o600))
	daemon := filepath.Join(dir, "daemon.json")
	must(t, os.WriteFile(daemon, []byte(`{"bridge-accept-fwmark": "0x1000000/0x1000000"}`), 0o600))
	network.StatusPath, network.DockerConfig = status, daemon
	must(t, apply(t, network, validSet))
	if got := network.Unready(); got != errPoolOverlaps.Error() || len(got) > 200 {
		t.Fatalf("unready %q", got)
	}
	if err := network.Ready(t.Context(), "sk-env-prod", netip.MustParsePrefix("10.216.56.0/27")); !errors.Is(err, errPoolOverlaps) {
		t.Fatalf("ready: %v", err)
	}
}

func TestNetworkIsReadyForARoutedNetworkOnlyWithEverythingItNeeds(t *testing.T) {
	network, _ := testNetwork(t, fixedMesh{address: netip.MustParsePrefix("10.210.3.7/24")})
	dir := t.TempDir()
	write := func(name, text string) string {
		path := filepath.Join(dir, name)
		must(t, os.WriteFile(path, []byte(text), 0o600))
		return path
	}
	// CAP_NET_BIND_SERVICE is bit 10: 0x400.
	withCapability := write("status-ok", "Name:\tshipkeep-agent\nCapEff:\t0000000000001400\n")
	withoutCapability := write("status-no", "Name:\tshipkeep-agent\nCapEff:\t0000000000001000\n")
	marked := write("daemon-ok.json", `{"log-driver": "json-file", "bridge-accept-fwmark": "0x1000000/0x1000000"}`)
	otherMark := write("daemon-other.json", `{"bridge-accept-fwmark": "0x1"}`)
	notJSON := write("daemon-bad.json", `bridge-accept-fwmark=0x1000000/0x1000000`)
	network.StatusPath, network.DockerConfig = withCapability, marked
	subnet := netip.MustParsePrefix("10.216.56.0/27")

	if err := network.Ready(t.Context(), "sk-env-prod", subnet); err == nil {
		t.Fatal("ready before any set")
	}
	must(t, apply(t, network, validSet))
	if err := network.Ready(t.Context(), "sk-env-prod", subnet); err != nil || network.Unready() != "" {
		t.Fatalf("not ready with everything: %v, %q", err, network.Unready())
	}
	for name, check := range map[string]func() error{
		"another subnet": func() error {
			return network.Ready(t.Context(), "sk-env-prod", netip.MustParsePrefix("10.216.56.64/27"))
		},
		"another network": func() error { return network.Ready(t.Context(), "sk-env-other", subnet) },
	} {
		if check() == nil {
			t.Errorf("%s: ready", name)
		}
	}
	for name, paths := range map[string][2]string{
		"no capability":          {withoutCapability, marked},
		"no status":              {filepath.Join(dir, "missing"), marked},
		"another mark":           {withCapability, otherMark},
		"a daemon.json in error": {withCapability, notJSON},
		"no daemon.json":         {withCapability, filepath.Join(dir, "missing.json")},
	} {
		network.StatusPath, network.DockerConfig = paths[0], paths[1]
		if network.Ready(t.Context(), "sk-env-prod", subnet) == nil {
			t.Errorf("%s: ready", name)
		}
		// What the control plane is told is the agent's own text, never a path or a value.
		if reason := network.Unready(); reason == "" || strings.Contains(reason, dir) || strings.Contains(reason, "0x1\"") {
			t.Errorf("%s: reported %q", name, reason)
		}
	}
	// A subnet becomes a bridge only when no network of the server overlaps it, and its networks
	// can be read.
	network.StatusPath, network.DockerConfig = withCapability, marked
	if err := network.Free(t.Context(), subnet); err != nil {
		t.Fatalf("a free subnet: %v", err)
	}
	for name, overlaps := range map[string]func(context.Context, netip.Prefix) (bool, error){
		"a network of the server on the subnet": func(_ context.Context, prefix netip.Prefix) (bool, error) { return prefix == subnet, nil },
		"networks that cannot be read": func(context.Context, netip.Prefix) (bool, error) {
			return false, errors.New("netlink: permission denied")
		},
	} {
		network.Overlaps = overlaps
		if network.Free(t.Context(), subnet) == nil {
			t.Errorf("%s: free", name)
		}
	}
	network.Overlaps = func(context.Context, netip.Prefix) (bool, error) { return false, nil }
	// A firewall that could not be set: not ready either.
	network.StatusPath, network.DockerConfig = withCapability, marked
	network.Firewall.Set = func(context.Context, *wireguard.Private) error { return errors.New("no nf_tables") }
	network.Firewall.SetNow(t.Context())
	if network.Ready(t.Context(), "sk-env-prod", subnet) == nil {
		t.Error("ready without the firewall")
	}
}
