package actions

import (
	"context"
	"slices"
	"testing"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// A machine that runs the control plane alone reports its facts and upgrades itself, nothing
// else: any action on workloads or routes is refused as unsupported, before it is journaled.
func TestAControlPlaneOnlyAgentHandlesNoWorkload(t *testing.T) {
	upgrader := newUpgradeNode(t).upgrader
	// Exec sessions are configured as on every agent: a control-plane-only machine still refuses them.
	sessions := NewExecSessions()
	t.Cleanup(sessions.Close)
	exec := WithExec(nil, nil, sessions)
	full := Registry(nil, nil, nil, nil, Handler{}, WithUpgrader(upgrader), exec)
	only := Registry(nil, nil, nil, nil, Handler{}, WithUpgrader(upgrader), exec, ControlPlaneOnly())
	kinds := func(handlers map[string]Handler) []string {
		names := make([]string, 0, len(handlers))
		for name := range handlers {
			names = append(names, name)
		}
		slices.Sort(names)
		return names
	}
	if got := kinds(only); !slices.Equal(got, []string{"collect_facts", "upgrade_agent"}) {
		t.Fatalf("control-plane-only handles %v", got)
	}
	if len(full) <= 2 || !slices.Contains(kinds(full), "exec_session") {
		t.Fatalf("a server handles only %v", kinds(full))
	}
	d := &Dispatcher{Journal: open(t), Handlers: only, Epoch: func() uint64 { return 3 }}
	for _, action := range []*agentv1.ActionRequest{
		{Action: &agentv1.ActionRequest_CreateContainer{CreateContainer: &agentv1.CreateContainer{}}},
		{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{}}},
		{Action: &agentv1.ActionRequest_UpsertRoute{UpsertRoute: &agentv1.UpsertRoute{}}},
		{Action: &agentv1.ActionRequest_ExecSession{ExecSession: &agentv1.ExecSession{}}},
	} {
		action.ActionId, action.IdempotencyKey, action.LeaseEpoch = testID, "refused", 3
		out := &recorder{}
		d.Handle(context.Background(), action, out.send)
		if update := out.last(t); update.GetError() != errUnsupported {
			t.Errorf("%T: %v", action.GetAction(), update)
		}
	}
}

// ADR 0034's contract comes before its implementation: until then a server refuses
// ConfigurePrivateNetwork as unsupported, before it is journaled, however the set is made, and
// nothing reaches the firewall or the DNS.
func TestConfigurePrivateNetworkIsRefusedUntilImplemented(t *testing.T) {
	sessions := NewExecSessions()
	t.Cleanup(sessions.Close)
	server := Registry(nil, nil, nil, nil, Handler{}, WithExec(nil, nil, sessions))
	if _, ok := server["configure_private_network"]; ok {
		t.Fatal("a server handles ConfigurePrivateNetwork before ADR 0034's agent")
	}
	d := &Dispatcher{Journal: open(t), Handlers: server, Epoch: func() uint64 { return 3 }}
	for name, set := range map[string]*agentv1.ConfigurePrivateNetwork{
		"empty":       {},
		"version 0":   {ContainerPool: "10.216.0.0/13", Block: "10.216.56.0/21"},
		"public pool": {Version: 1, ContainerPool: "8.0.0.0/13", Block: "8.0.56.0/21"},
		"injection": {Version: 1, ContainerPool: "10.216.0.0/13", Block: "10.216.56.0/21", Environments: []*agentv1.PrivateEnvironment{{
			Network: "sk-../host", Subnet: "10.216.56.0/27", Zone: "prod.shop.internal\nnameserver 8.8.8.8",
			Names:     []*agentv1.InternalName{{Label: "api", Addresses: []string{"8.8.8.8"}}},
			Upstreams: []*agentv1.PrivateUpstream{{Address: "10.216.56.1", Port: 65536, Sources: []string{"0.0.0.0"}}},
		}}},
		"a valid set": {Version: 1, ContainerPool: "10.216.0.0/13", Block: "10.216.56.0/21"},
	} {
		action := &agentv1.ActionRequest{ActionId: testID, IdempotencyKey: "refused", LeaseEpoch: 3, Action: &agentv1.ActionRequest_ConfigurePrivateNetwork{ConfigurePrivateNetwork: set}}
		out := &recorder{}
		d.Handle(context.Background(), action, out.send)
		if update := out.last(t); update.GetError() != errUnsupported {
			t.Errorf("%s: %v", name, update)
		}
	}
}
