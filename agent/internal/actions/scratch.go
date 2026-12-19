package actions

import (
	"context"
	"errors"
	"fmt"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// ScratchLabel marks what a restore test (ADR 0038, section 7) runs in: a container without a network,
// and its volume, both thrown away afterwards. It is under the prefix no action can set
// (volumeLabels), and Docker never changes the labels of a volume: one is marked when it is created, or
// never. Since only a container without a network mounts a marked volume, no application ever wrote
// there, which is why such a volume, and no other, goes without a person's confirmation.
const ScratchLabel = "sk.scratch"

// causeScratch: a volume is marked and should not be, or the other way round.
const causeScratch = "scratch_refused"

func isScratch(labels map[string]string) bool { return labels[ScratchLabel] == "true" }

// scratchSpec refuses a container of a restore test that could be reached, reach anything, outlive its
// test by itself, or keep anything outside its scratch volumes and its memory.
func scratchSpec(spec *agentv1.ContainerSpec) error {
	if spec.GetNetwork() != "" || len(spec.GetNetworkAliases()) > 0 || spec.GetIpv4Address() != "" || spec.GetDnsSearch() != "" ||
		len(spec.GetDnsServers()) > 0 || len(spec.GetPorts()) > 0 ||
		spec.GetDatabaseEngine() == agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED ||
		spec.GetRestartPolicy().GetMode() != agentv1.RestartPolicy_MODE_NEVER {
		return errInput
	}
	onVolume := false
	for _, mount := range spec.GetMounts() {
		if mount.GetVolumeName() == "" && mount.GetTmpfs() == nil {
			return errInput
		}
		onVolume = onVolume || mount.GetVolumeName() != ""
	}
	if !onVolume {
		return errInput
	}
	return nil
}

// scratchMounts checks, just before a container is created, that it mounts scratch volumes alone when it
// is one of a restore test, and none otherwise. Docker would make a volume that does not exist, without
// a mark: for a test, that one is refused too.
func scratchMounts(ctx context.Context, engine Engine, config docker.ContainerConfig) error {
	scratch := isScratch(config.Labels)
	for _, mount := range config.HostConfig.Mounts {
		if mount.Type != "volume" {
			continue
		}
		volume, err := engine.Volume(ctx, mount.Source)
		switch {
		case errors.Is(err, docker.ErrNotFound):
			if scratch {
				return causeError{cause: causeVolumeMissing}
			}
		case err != nil:
			return fmt.Errorf("inspect volume: %w", err)
		case isScratch(volume.Labels) != scratch:
			return causeError{cause: causeScratch}
		}
	}
	return nil
}

// removeScratchVolume deletes a scratch volume. It needs no confirmation, and refuses any other volume:
// the mark is read from Docker, never from the control plane.
func removeScratchVolume(engine Engine, locks *intentlock.Locks, name string) journal.Plan {
	return journal.Plan{Version: "remove-scratch-volume-v1", Steps: []journal.Step{{
		Name:      "remove",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			return deleteVolume(ctx, engine, locks, name, func(volume docker.Volume) error {
				if !isScratch(volume.Labels) {
					return causeError{cause: causeScratch}
				}
				return nil
			})
		},
		Compensate: func(context.Context) error { return nil },
	}}}
}
