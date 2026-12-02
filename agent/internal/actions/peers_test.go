package actions

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

type fakeMesh struct {
	mu      sync.Mutex
	applied []uint64
	fail    error
}

func (m *fakeMesh) PublicKey() string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
}

func (m *fakeMesh) Apply(_ context.Context, _ *agentv1.ConfigurePeers, config wireguard.Config) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.applied = append(m.applied, config.Version)
	return m.fail
}

func peerSet(endpoint string) *agentv1.ConfigurePeers {
	return &agentv1.ConfigurePeers{Version: 4, LocalAddress: "10.210.0.3/24", ListenPort: wireguard.ListenPort, Peers: []*agentv1.WireGuardPeer{{
		NodeId:     "0192f0c0-0000-7000-8000-000000000001",
		PublicKey:  base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32)),
		Endpoint:   endpoint,
		AllowedIps: []string{"10.210.0.1/32"},
	}}}
}

func configurePeers(id string, set *agentv1.ConfigurePeers) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{
		ActionId: id, IdempotencyKey: "peers-" + id[len(id)-2:], LeaseEpoch: 3,
		DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action:         &agentv1.ActionRequest_ConfigurePeers{ConfigurePeers: set},
	}
}

// ConfigurePeers runs on a server that joins the mesh, journaled, once its whole set passed the
// checks of ADR 0033: a refused set never reaches the mesh.
func TestConfigurePeersAppliesAValidSetAndRefusesTheRestWhole(t *testing.T) {
	mesh := &fakeMesh{}
	handlers := Registry(nil, nil, nil, nil, Handler{}, WithMesh(mesh))
	d := &Dispatcher{Journal: open(t), Handlers: handlers, Epoch: func() uint64 { return 3 }}

	out := &recorder{}
	d.Handle(t.Context(), configurePeers("019d0000-0000-7000-8000-0000000000b1", peerSet("1.2.3.4:51820")), out.send)
	if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_SUCCEEDED {
		t.Fatalf("a valid set: %v", update)
	}
	for name, set := range map[string]*agentv1.ConfigurePeers{
		"private endpoint": peerSet("10.0.0.1:51820"),
		"name as endpoint": peerSet("example.com:51820"),
		"route to anywhere": func() *agentv1.ConfigurePeers {
			s := peerSet("")
			s.Peers[0].AllowedIps = []string{"0.0.0.0/0"}
			return s
		}(),
		"the node's own key": func() *agentv1.ConfigurePeers { s := peerSet(""); s.Peers[0].PublicKey = mesh.PublicKey(); return s }(),
		"no set":             nil,
	} {
		out := &recorder{}
		d.Handle(t.Context(), configurePeers("019d0000-0000-7000-8000-0000000000b2", set), out.send)
		if update := out.last(t); update.GetError() != errInvalid {
			t.Errorf("%s: %v", name, update)
		}
	}
	// A failure of the mesh ends the action compensated, with nothing to undo and no detail of it.
	mesh.fail = errors.New("no WireGuard module")
	out = &recorder{}
	d.Handle(t.Context(), configurePeers("019d0000-0000-7000-8000-0000000000b3", peerSet("")), out.send)
	if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != errFailed {
		t.Fatalf("a failed set: %v", update)
	}
	if !slices.Equal(mesh.applied, []uint64{4, 4}) {
		t.Fatalf("the mesh received %v", mesh.applied)
	}
}

func TestConfigurePeersNeedsAMeshAndAServer(t *testing.T) {
	kinds := func(handlers map[string]Handler) bool { _, ok := handlers["configure_peers"]; return ok }
	if kinds(Registry(nil, nil, nil, nil, Handler{})) {
		t.Fatal("handled without a mesh")
	}
	if kinds(Registry(nil, nil, nil, nil, Handler{}, WithMesh(&fakeMesh{}), ControlPlaneOnly())) {
		t.Fatal("handled on a control-plane-only machine")
	}
	if !kinds(Registry(nil, nil, nil, nil, Handler{}, WithMesh(&fakeMesh{}))) {
		t.Fatal("not handled on a server with a mesh")
	}
}
