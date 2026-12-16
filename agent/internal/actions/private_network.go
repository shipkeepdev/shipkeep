package actions

import (
	"context"
	"errors"
	"net/netip"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/privnet"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// PrivateNetwork is the node's private network (ADR 0034).
type PrivateNetwork interface {
	// Validate checks a set against ADR 0034 and the node's WireGuard address.
	Validate(message *agentv1.ConfigurePrivateNetwork) (privnet.Config, error)
	// Apply keeps a validated set and gives it to the firewall and the DNS.
	Apply(ctx context.Context, message *agentv1.ConfigurePrivateNetwork, config privnet.Config) error
	// Ready says why the node cannot serve the routed network named network on subnet yet, nil
	// when it can: the set it holds must name it, or its containers would have no masquerade and
	// no names; and its containers would lose every name without the DNS, and every other server
	// without Docker's mark.
	Ready(ctx context.Context, network string, subnet netip.Prefix) error
	// Free says why subnet cannot become a bridge, nil when no network of the server overlaps
	// it: asked right before a routed network is created.
	Free(ctx context.Context, subnet netip.Prefix) error
	// Named reports whether the set the node holds names the routed network network on subnet: one
	// it does not name is no environment's here any more.
	Named(network string, subnet netip.Prefix) bool
	// NetworkCreated wakes the DNS for a gateway that now exists.
	NetworkCreated()
}

// WithPrivateNetwork handles ConfigurePrivateNetwork with network, on a server that joins the mesh.
func WithPrivateNetwork(network PrivateNetwork) Option {
	return func(o *handlerOptions) { o.privateNetwork = network }
}

// privateNetworkPlanVersion names the plan below; a change of its steps' meaning needs a new one.
const privateNetworkPlanVersion = "configure-private-network-v1"

// PrivateNetworkHandler validates a set whole before it is journaled (privnet.Validate), and
// applies it in one step. The step can run again: a set is applied whole, and an older one changes
// nothing.
func PrivateNetworkHandler(network PrivateNetwork) Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
		message := req.GetConfigurePrivateNetwork()
		if message == nil {
			return journal.Plan{}, errors.New("no private network set")
		}
		config, err := network.Validate(message)
		if err != nil {
			return journal.Plan{}, err
		}
		// The plan keeps its own copy: the request is not the plan's to hold.
		kept := proto.CloneOf(message)
		return journal.Plan{Version: privateNetworkPlanVersion, Steps: []journal.Step{{
			Name:      "apply_private_network",
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				return journal.Outcome{}, network.Apply(ctx, kept, config)
			},
			// Nothing to undo: a set that could not be kept changed nothing, and one kept is
			// given to the firewall again by its next check.
			Compensate: func(context.Context) error { return nil },
		}}}, nil
	}}
}
