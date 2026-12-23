package actions

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// specLabel fingerprints the specification a managed container was created from.
const specLabel = "sk.spec"

var errSpecConflict = errors.New("container exists with a different specification")

// causeContainerNameTaken is the cause of a create whose name another container holds: one of
// another specification, or one Shipkeep does not manage. A restore from a backup older than the
// last deployment reuses its release number, and so its container's name (issue #501).
const causeContainerNameTaken = "container_name_taken"

// nameTakenError keeps the error it wraps for errors.Is, and names the cause for the control plane.
type nameTakenError struct{ err error }

func (e nameTakenError) Error() string { return e.err.Error() }

func (e nameTakenError) Unwrap() error { return e.err }

// Cause is the code the journal keeps and the dispatcher turns into a fixed text.
func (e nameTakenError) Cause() string { return causeContainerNameTaken }

// createContainer creates (never starts) a container from a fully validated spec. A replay finds
// the same container through its name and fingerprint; a different spec under the same name fails.
func createContainer(engine Engine, spec *agentv1.ContainerSpec, workloads Workloads, host DatabaseHost) (journal.Plan, error) {
	name, config, err := containerConfig(spec, workloads)
	if err != nil {
		return journal.Plan{}, err
	}
	fingerprint, err := specFingerprint(spec)
	if err != nil {
		return journal.Plan{}, errInput
	}
	config.Labels[specLabel] = fingerprint
	return journal.Plan{Version: "create-container-v1", Steps: []journal.Step{{
		Name:      "create",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			existing, err := engine.Container(ctx, name)
			switch {
			case err == nil:
				outcome, err := reuse(existing, fingerprint)
				if err != nil {
					return outcome, err
				}
				// An agent may have stopped between the container and what its engine wants to find.
				return outcome, seedDatabase(ctx, host, existing.ID, spec.GetDatabaseEngine())
			case !errors.Is(err, docker.ErrNotFound):
				return journal.Outcome{}, fmt.Errorf("inspect container: %w", err)
			}
			if err := imageVolumesMounted(ctx, engine, config); err != nil {
				return journal.Outcome{}, err
			}
			if err := scratchMounts(ctx, engine, config); err != nil {
				return journal.Outcome{}, err
			}
			if err := onRoutedNetwork(ctx, engine, &config); err != nil {
				return journal.Outcome{}, err
			}
			if err := inSlice(ctx, engine, &config); err != nil {
				return journal.Outcome{}, err
			}
			id, err := engine.CreateContainer(ctx, name, config)
			if err != nil {
				return journal.Outcome{}, fmt.Errorf("create container: %w", err)
			}
			return journal.Outcome{ResourceID: id}, seedDatabase(ctx, host, id, spec.GetDatabaseEngine())
		},
		// Undo only what this plan created: a managed container carrying this exact fingerprint.
		Compensate: func(ctx context.Context) error {
			existing, err := engine.Container(ctx, name)
			if errors.Is(err, docker.ErrNotFound) {
				return nil
			}
			if err != nil {
				return fmt.Errorf("inspect container: %w", err)
			}
			if existing.Config.Labels[docker.ManagedLabel] != "true" || existing.Config.Labels[specLabel] != fingerprint {
				return nil
			}
			if err := engine.RemoveContainer(ctx, existing.ID, false); err != nil && !errors.Is(err, docker.ErrNotFound) {
				return fmt.Errorf("remove container: %w", err)
			}
			return nil
		},
	}}}, nil
}

// seedDatabase writes the files an engine wants before it starts, in a container that never ran, and
// only those it does not find: a key that changed would keep the engine out of its own data.
func seedDatabase(ctx context.Context, host DatabaseHost, id string, kind agentv1.DatabaseEngine) error {
	seeded, wants := databaseEngines[kind].(seededEngine)
	switch {
	case !wants:
		return nil
	case host == nil:
		return errEngine
	}
	files, err := seeded.seed()
	if err != nil {
		return err
	}
	for _, file := range files {
		if err := seedOne(ctx, host, id, file); err != nil {
			return fmt.Errorf("write the engine's %s: %w", path.Base(file.path), err)
		}
	}
	return nil
}

func seedOne(ctx context.Context, host DatabaseHost, id string, file seedFile) error {
	there, err := host.ReadArchive(ctx, id, file.path)
	if err == nil {
		return there.Close() //nolint:wrapcheck // it is there, which is all that was asked
	}
	if !errors.Is(err, docker.ErrNotFound) {
		return fmt.Errorf("look for it: %w", err)
	}
	var archive bytes.Buffer
	written := tar.NewWriter(&archive)
	header := &tar.Header{Typeflag: tar.TypeReg, Name: path.Base(file.path), Mode: int64(file.mode), Uid: file.owner, Gid: file.owner, Size: int64(len(file.data))}
	if err := written.WriteHeader(header); err != nil {
		return fmt.Errorf("archive it: %w", err)
	}
	if _, err := written.Write(file.data); err != nil {
		return fmt.Errorf("archive it: %w", err)
	}
	if err := written.Close(); err != nil {
		return fmt.Errorf("archive it: %w", err)
	}
	return host.WriteArchive(ctx, id, path.Dir(file.path), &archive)
}

func reuse(existing docker.Container, fingerprint string) (journal.Outcome, error) {
	labels := existing.Config.Labels
	switch {
	case labels[docker.ManagedLabel] != "true":
		return journal.Outcome{}, nameTakenError{errForeign}
	case labels[specLabel] != fingerprint:
		return journal.Outcome{}, nameTakenError{errSpecConflict}
	default:
		return journal.Outcome{ResourceID: existing.ID}, nil
	}
}

// specFingerprint hashes the spec with every secret value replaced by its version, so the label
// visible through `docker inspect` reveals nothing about secret values.
func specFingerprint(spec *agentv1.ContainerSpec) (string, error) {
	clone, ok := proto.Clone(spec).(*agentv1.ContainerSpec)
	if !ok {
		return "", errors.New("clone container spec")
	}
	for _, secret := range clone.GetSecrets() {
		secret.Value = nil
	}
	data, err := proto.MarshalOptions{Deterministic: true}.Marshal(clone)
	if err != nil {
		return "", fmt.Errorf("encode container spec: %w", err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

// causeImageVolume is the cause of a read-only-root container whose image declares a volume the
// spec does not mount (ADR 0022).
const causeImageVolume = "image_volume_undeclared"

// causeError carries a cause the dispatcher turns into a fixed text.
type causeError struct{ cause string }

func (e causeError) Error() string { return e.cause }

// Cause is the code the journal keeps and the dispatcher turns into a fixed text.
func (e causeError) Cause() string { return e.cause }

// imageVolumesMounted refuses a read-only root whose image declares a VOLUME that no mount of the
// spec covers: Docker would give that path an anonymous volume, which nothing bounds (ADR 0022).
func imageVolumesMounted(ctx context.Context, engine Engine, config docker.ContainerConfig) error {
	if !config.HostConfig.ReadonlyRootfs {
		return nil
	}
	image, err := engine.Image(ctx, config.Image)
	if err != nil {
		return fmt.Errorf("inspect image: %w", err)
	}
	mounted := map[string]bool{}
	for _, mount := range config.HostConfig.Mounts {
		mounted[path.Clean(mount.Target)] = true
	}
	for declared := range image.Config.Volumes {
		if !mounted[path.Clean(declared)] {
			return causeError{cause: causeImageVolume}
		}
	}
	return nil
}
