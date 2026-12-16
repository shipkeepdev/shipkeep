package actions

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/privnet"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// fakeNetwork validates for real, against host 7 of 10.210.3.0/24, and records what it applies.
type fakeNetwork struct {
	mu      sync.Mutex
	applied []uint64
	fail    error
	// notReady is what Ready answers, taken what Free answers; created counts the gateways the
	// DNS was told about, asked the networks Ready was asked about, as name and subnet.
	notReady error
	taken    error
	created  int
	asked    []string
	// named are the routed networks the held set names, as name and subnet; nil means those Ready
	// was asked about while it answered nil, as with a real set.
	named map[string]bool
}

func (n *fakeNetwork) Named(network string, subnet netip.Prefix) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	key := network + " " + subnet.String()
	if n.named != nil {
		return n.named[key]
	}
	return n.notReady == nil && slices.Contains(n.asked, key)
}

func (n *fakeNetwork) Ready(_ context.Context, network string, subnet netip.Prefix) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.asked = append(n.asked, network+" "+subnet.String())
	return n.notReady
}

func (n *fakeNetwork) Free(context.Context, netip.Prefix) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.taken
}

func (n *fakeNetwork) NetworkCreated() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.created++
}

func (n *fakeNetwork) Validate(message *agentv1.ConfigurePrivateNetwork) (privnet.Config, error) {
	return privnet.Validate(message, netip.MustParseAddr("10.210.3.7"))
}

func (n *fakeNetwork) Apply(_ context.Context, _ *agentv1.ConfigurePrivateNetwork, config privnet.Config) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.applied = append(n.applied, config.Version)
	return n.fail
}

func privateSet() *agentv1.ConfigurePrivateNetwork {
	return &agentv1.ConfigurePrivateNetwork{
		Version: 6, ContainerPool: "10.216.0.0/13", Block: "10.216.56.0/21",
		Environments: []*agentv1.PrivateEnvironment{{
			Network: "sk-env-prod", Subnet: "10.216.56.0/27", Zone: "prod.shop.internal",
			RemoteSubnets: []string{"10.216.8.0/27"},
			Names:         []*agentv1.InternalName{{Label: "api", Addresses: []string{"10.216.8.5"}}},
		}},
	}
}

func configurePrivateNetwork(id string, set *agentv1.ConfigurePrivateNetwork) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{
		ActionId: id, IdempotencyKey: "private-" + id[len(id)-2:], LeaseEpoch: 3,
		DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action:         &agentv1.ActionRequest_ConfigurePrivateNetwork{ConfigurePrivateNetwork: set},
	}
}

// ConfigurePrivateNetwork runs on a server that joins the mesh, journaled, once its whole set
// passed the checks of ADR 0034: a refused set never reaches the firewall or the DNS.
func TestConfigurePrivateNetworkAppliesAValidSetAndRefusesTheRestWhole(t *testing.T) {
	network := &fakeNetwork{}
	handlers := Registry(nil, nil, nil, nil, Handler{}, WithPrivateNetwork(network))
	d := &Dispatcher{Journal: open(t), Handlers: handlers, Epoch: func() uint64 { return 3 }}

	out := &recorder{}
	d.Handle(t.Context(), configurePrivateNetwork("019d0000-0000-7000-8000-0000000000c1", privateSet()), out.send)
	if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_SUCCEEDED {
		t.Fatalf("a valid set: %v", update)
	}
	for name, mutate := range map[string]func(*agentv1.ConfigurePrivateNetwork){
		"another node's block": func(s *agentv1.ConfigurePrivateNetwork) { s.Block = "10.216.64.0/21" },
		"a remote subnet in the block": func(s *agentv1.ConfigurePrivateNetwork) {
			s.Environments[0].RemoteSubnets = []string{"10.216.56.64/27"}
		},
		"a name outside the environment": func(s *agentv1.ConfigurePrivateNetwork) {
			s.Environments[0].Names[0].Addresses = []string{"10.216.16.2"}
		},
		"a zone that injects": func(s *agentv1.ConfigurePrivateNetwork) {
			s.Environments[0].Zone = "prod.shop.internal\nnameserver 8.8.8.8"
		},
		"no set": nil,
	} {
		var set *agentv1.ConfigurePrivateNetwork
		if mutate != nil {
			set = privateSet()
			mutate(set)
		}
		out := &recorder{}
		d.Handle(t.Context(), configurePrivateNetwork("019d0000-0000-7000-8000-0000000000c2", set), out.send)
		if update := out.last(t); update.GetError() != errInvalid {
			t.Errorf("%s: %v", name, update)
		}
	}
	// A failure ends the action compensated, with nothing to undo and no detail of it.
	network.fail = errors.New("no nf_tables")
	out = &recorder{}
	d.Handle(t.Context(), configurePrivateNetwork("019d0000-0000-7000-8000-0000000000c3", privateSet()), out.send)
	if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != errFailed {
		t.Fatalf("a failed set: %v", update)
	}
	if !slices.Equal(network.applied, []uint64{6, 6}) {
		t.Fatalf("the network received %v", network.applied)
	}
}

func TestConfigurePrivateNetworkNeedsANetworkAndAServer(t *testing.T) {
	kinds := func(handlers map[string]Handler) bool { _, ok := handlers["configure_private_network"]; return ok }
	if kinds(Registry(nil, nil, nil, nil, Handler{})) {
		t.Fatal("handled without a private network")
	}
	if kinds(Registry(nil, nil, nil, nil, Handler{}, WithPrivateNetwork(&fakeNetwork{}), ControlPlaneOnly())) {
		t.Fatal("handled on a control-plane-only machine")
	}
	if !kinds(Registry(nil, nil, nil, nil, Handler{}, WithPrivateNetwork(&fakeNetwork{}))) {
		t.Fatal("not handled on a server with a private network")
	}
}
