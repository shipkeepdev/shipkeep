package actions

import (
	"context"
	"errors"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Mesh is the node's side of its organization's WireGuard mesh (ADR 0033).
type Mesh interface {
	// PublicKey is the node's own key, which no peer may hold.
	PublicKey() string
	// Apply brings shipkeep0 to a validated peer set and keeps it.
	Apply(ctx context.Context, message *agentv1.ConfigurePeers, config wireguard.Config) error
}

// WithMesh handles ConfigurePeers with mesh, on a server that joins the mesh.
func WithMesh(mesh Mesh) Option {
	return func(o *handlerOptions) { o.mesh = mesh }
}

// peersPlanVersion names the plan below; a change of its steps' meaning needs a new one.
const peersPlanVersion = "configure-peers-v1"

// PeersHandler validates a peer set whole before it is journaled (wireguard.Validate), and applies
// it in one step. The step can run again: a set is applied whole, and an older one changes nothing.
func PeersHandler(mesh Mesh) Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
		message := req.GetConfigurePeers()
		if message == nil {
			return journal.Plan{}, errors.New("no peer set")
		}
		config, err := wireguard.Validate(message, mesh.PublicKey())
		if err != nil {
			return journal.Plan{}, err
		}
		// The plan keeps its own copy: the request is not the plan's to hold.
		kept := proto.CloneOf(message)
		return journal.Plan{Version: peersPlanVersion, Steps: []journal.Step{{
			Name:      "apply_peer_set",
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				return journal.Outcome{}, mesh.Apply(ctx, kept, config)
			},
			// Nothing to undo: a set that failed took shipkeep0 down and was not kept, and the
			// mesh's next check brings back the set it holds.
			Compensate: func(context.Context) error { return nil },
		}}}, nil
	}}
}
