package privnet

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// File keeps the last private network set the node applied, its known fields as the control plane
// sent them, so the agent applies it again at its next start, with or without the control plane
// (ADR 0034, ADR 0006).
const File = "private-network.pb"

// maxFileBytes bounds the kept set: the gateway's bound on one message is 64 KiB (SPEC 3.1), and a
// set may be larger only through a larger gateway bound, which the agent would then refuse.
const maxFileBytes = 1 << 20

// ErrNoSet says the node never applied a private network set.
var ErrNoSet = errors.New("no private network set applied yet")

// Save keeps message, which must have passed Validate, as the set the node applied. What reaches
// the disk has no unknown field (THREAT_MODEL).
func Save(ctx context.Context, dir string, message *agentv1.ConfigurePrivateNetwork) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("keep the private network set: %w", err)
	}
	kept := proto.CloneOf(message)
	statefile.Strip(kept.ProtoReflect())
	data, err := proto.MarshalOptions{Deterministic: true}.Marshal(kept)
	if err != nil {
		return fmt.Errorf("encode private network set: %w", err)
	}
	if len(data) > maxFileBytes {
		return fmt.Errorf("%w: larger than %d bytes", ErrInvalid, maxFileBytes)
	}
	return statefile.Write(dir, File, data)
}

// Load reads the set the node applied last and checks it again, as one from the control plane: a
// file changed on disk gives no pair, name or upstream it would have refused.
func Load(ctx context.Context, dir string, meshAddress netip.Addr) (*agentv1.ConfigurePrivateNetwork, Config, error) {
	if err := ctx.Err(); err != nil {
		return nil, Config{}, fmt.Errorf("read the private network set: %w", err)
	}
	data, err := statefile.Read(dir, File, maxFileBytes)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, Config{}, ErrNoSet
	}
	if err != nil {
		return nil, Config{}, fmt.Errorf("private network set: %w", err)
	}
	message := &agentv1.ConfigurePrivateNetwork{}
	if err := proto.Unmarshal(data, message); err != nil {
		return nil, Config{}, fmt.Errorf("%w: the kept set does not decode", ErrInvalid)
	}
	config, err := Validate(message, meshAddress)
	if err != nil {
		return nil, Config{}, err
	}
	return message, config, nil
}
