package actions

import "net/netip"

// PrivateNetwork is what a routed network needs from the node's private network (ADR 0034).
type PrivateNetwork interface {
	// Ready says why the node cannot serve the routed network named network on subnet yet, nil
	// when it can. A subnet the node's private network does not hold is never ready, so the
	// control plane alone cannot make the agent create a bridge on any private /27 it chooses.
	Ready(network string, subnet netip.Prefix) error
	// NetworkCreated wakes the DNS for a gateway that now exists.
	NetworkCreated()
}

// WithPrivateNetwork gives routed networks the node's private network. Without one, a routed
// network is refused.
func WithPrivateNetwork(network PrivateNetwork) Option {
	return func(o *handlerOptions) { o.privateNetwork = network }
}
