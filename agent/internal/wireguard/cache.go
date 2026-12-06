package wireguard

import (
	"context"
	"errors"
	"fmt"
	"io/fs"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// PeersFile keeps the last peer set the node applied, its known fields as the control plane sent
// them, so the agent applies it again at its next start, with or without the control plane
// (ADR 0033, ADR 0006).
const PeersFile = "wireguard-peers.pb"

// maxPeersFileBytes is the gateway's bound on one message (SPEC 3.1).
const maxPeersFileBytes = 64 << 10

// ErrNoPeers says the node never applied a peer set.
var ErrNoPeers = errors.New("no peer set applied yet")

// SavePeers keeps message, which must have passed Validate, as the set the node applied. Like all
// cached protobuf state (THREAT_MODEL), what reaches the disk is a copy without unknown fields or
// fields marked secret: Validate ignores what it does not know, and the disk never keeps it.
func SavePeers(ctx context.Context, dir string, message *agentv1.ConfigurePeers) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("keep the peer set: %w", err)
	}
	kept := proto.CloneOf(message)
	statefile.Strip(kept.ProtoReflect())
	data, err := proto.MarshalOptions{Deterministic: true}.Marshal(kept)
	if err != nil {
		return fmt.Errorf("encode peer set: %w", err)
	}
	if len(data) > maxPeersFileBytes {
		return fmt.Errorf("%w: larger than %d bytes", ErrInvalid, maxPeersFileBytes)
	}
	return statefile.Write(dir, PeersFile, data)
}

// LoadPeers reads the set the node applied last and checks it again against the node's key, as
// one from the control plane: a file changed on disk gives no peer it would have refused.
func LoadPeers(ctx context.Context, dir, ownPublicKey string) (*agentv1.ConfigurePeers, Config, error) {
	if err := ctx.Err(); err != nil {
		return nil, Config{}, fmt.Errorf("read the peer set: %w", err)
	}
	data, err := statefile.Read(dir, PeersFile, maxPeersFileBytes)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, Config{}, ErrNoPeers
	}
	if err != nil {
		return nil, Config{}, fmt.Errorf("peer set: %w", err)
	}
	message := &agentv1.ConfigurePeers{}
	if err := proto.Unmarshal(data, message); err != nil {
		return nil, Config{}, fmt.Errorf("%w: the kept peer set does not decode", ErrInvalid)
	}
	config, err := Validate(message, ownPublicKey)
	if err != nil {
		return nil, Config{}, err
	}
	return message, config, nil
}
