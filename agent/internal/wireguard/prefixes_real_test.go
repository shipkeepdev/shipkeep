//go:build integration && linux

package wireguard

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// ADR 0037 on a real kernel. A server whose LAN is the whole default pool reports it in its facts;
// the range its organization then gets, the lowest, keeps its mesh down with the reason, as the
// facts and the mesh's check read the same networks. shipkeep0's own address and route, once the
// mesh is up on a range apart, are never reported.
func TestRealServerReportsItsNetworksAndTheMeshTheyOverlapStaysDown(t *testing.T) {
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
	set := func(local string) error {
		t.Helper()
		message := &agentv1.ConfigurePeers{Version: 1, LocalAddress: local, ListenPort: ListenPort}
		config, err := Validate(message, mesh.PublicKey())
		must(t, err)
		return mesh.Apply(t.Context(), message, config)
	}
	reported := func() []string {
		t.Helper()
		networks, err := NetlinkLink{}.Networks(t.Context())
		must(t, err)
		return PrivatePrefixes(networks)
	}

	dummy(t, "sk-lan", "10.210.0.7/16")
	dummy(t, "sk-home", "192.168.50.2/24")
	if got := reported(); !slices.Equal(got, []string{"10.210.0.0/16", "192.168.50.0/24"}) {
		t.Fatalf("reported %v", got)
	}
	if err := set("10.210.0.1/24"); !errors.Is(err, ErrConflict) {
		t.Fatalf("applied over the server's own network: %v", err)
	}
	if present, err := (NetlinkLink{}).Present(t.Context()); err != nil || present {
		t.Fatalf("%s is up over a conflicting range", Interface)
	}

	must(t, set("10.220.5.1/24"))
	if present, err := (NetlinkLink{}).Present(t.Context()); err != nil || !present {
		t.Fatalf("%s is not up on a range apart: %v", Interface, err)
	}
	if got := reported(); !slices.Equal(got, []string{"10.210.0.0/16", "192.168.50.0/24"}) {
		t.Fatalf("reported %v with the mesh up", got)
	}
}
