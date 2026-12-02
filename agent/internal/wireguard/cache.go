package wireguard

import (
	"errors"
	"fmt"
	"io/fs"

	"google.golang.org/protobuf/proto"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// PeersFile keeps the last peer set the node applied, as the control plane sent it, so the agent
// applies it again at its next start, with or without the control plane (ADR 0033, ADR 0006).
const PeersFile = "wireguard-peers.pb"

// maxPeersFileBytes is the gateway's bound on one message (SPEC 3.1).
const maxPeersFileBytes = 64 << 10

// ErrNoPeers says the node never applied a peer set.
var ErrNoPeers = errors.New("no peer set applied yet")

// SavePeers keeps message, which must have passed Validate, as the set the node applied.
func SavePeers(dir string, message *agentv1.ConfigurePeers) error {
	data, err := proto.MarshalOptions{Deterministic: true}.Marshal(message)
	if err != nil {
		return fmt.Errorf("encode peer set: %w", err)
	}
	if len(data) > maxPeersFileBytes {
		return fmt.Errorf("%w: larger than %d bytes", ErrInvalid, maxPeersFileBytes)
	}
	return writePrivateFile(dir, PeersFile, data)
}

// LoadPeers reads the set the node applied last and checks it again against the node's key, as
// one from the control plane: a file changed on disk gives no peer it would have refused.
func LoadPeers(dir, ownPublicKey string) (*agentv1.ConfigurePeers, Config, error) {
	data, err := readPrivateFile(dir, PeersFile, maxPeersFileBytes)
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
