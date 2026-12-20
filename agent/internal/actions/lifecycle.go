package actions

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/confirm"
	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// containerRef is a full Docker id or a Shipkeep container name; id prefixes are never accepted.
var containerRef = regexp.MustCompile(`^(?:[a-f0-9]{64}|sk-[a-z0-9-]{1,60})$`)

const defaultStopSeconds = 10

var errMissing = errors.New("container not found")

// managed inspects ref and returns it only when the agent manages it.
func managed(ctx context.Context, engine Engine, ref string) (docker.Container, error) {
	container, err := engine.Container(ctx, ref)
	if err != nil {
		return docker.Container{}, err // callers map not-found themselves
	}
	if container.Config.Labels[docker.ManagedLabel] != "true" {
		return docker.Container{}, errForeign
	}
	return container, nil
}

func startContainer(engine Engine, intents Intents, locks *intentlock.Locks, action *agentv1.StartContainer) (journal.Plan, error) {
	ref := action.GetContainerId()
	if !containerRef.MatchString(ref) {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "start-container-v1", Steps: []journal.Step{{
		Name:      "start",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			container, err := managed(ctx, engine, ref)
			if errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, errMissing
			}
			if err != nil {
				return journal.Outcome{}, err
			}
			release, err := lockContainer(ctx, locks, container)
			if err != nil {
				return journal.Outcome{}, err
			}
			defer release()
			if err := engine.StartContainer(ctx, container.ID); err != nil {
				return journal.Outcome{}, fmt.Errorf("start container: %w", err)
			}
			// The agent starts again what it noted as running: never the container of a restore test.
			if !isScratch(container.Config.Labels) {
				if err := setIntent(ctx, intents, container, true); err != nil {
					return journal.Outcome{}, err
				}
			}
			return journal.Outcome{ResourceID: container.ID}, nil
		},
		// A started container is the wanted end state; stopping is a separate action.
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

func stopContainer(engine Engine, intents Intents, locks *intentlock.Locks, action *agentv1.StopContainer) (journal.Plan, error) {
	ref := action.GetContainerId()
	seconds := defaultStopSeconds
	if timeout := action.GetStopTimeout(); timeout != nil {
		value := timeout.AsDuration().Seconds()
		if timeout.CheckValid() != nil || value < 0 || value > maxStopSeconds {
			return journal.Plan{}, errInput
		}
		seconds = int(value)
	}
	if !containerRef.MatchString(ref) {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "stop-container-v1", Steps: []journal.Step{{
		Name:      "stop",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			container, err := managed(ctx, engine, ref)
			if errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, nil // nothing left to stop
			}
			if err != nil {
				return journal.Outcome{}, err
			}
			// Record the intent first, under the container's lock: the reconciler must never restart a
			// container being stopped, from an intent it read before (#678).
			release, err := lockContainer(ctx, locks, container)
			if err != nil {
				return journal.Outcome{}, err
			}
			defer release()
			if locks.Copying(strings.TrimPrefix(container.Name, "/")) {
				return journal.Outcome{}, causeError{cause: causeCopyRunning}
			}
			if err := setIntent(ctx, intents, container, false); err != nil {
				return journal.Outcome{}, err
			}
			if err := engine.StopContainer(ctx, container.ID, seconds); err != nil && !errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, fmt.Errorf("stop container: %w", err)
			}
			return journal.Outcome{ResourceID: container.ID}, nil
		},
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// removeContainer removes a managed container. Removing its volumes destroys data and needs a
// `container.remove` confirmation for that container, spent in a non-retryable first step.
func removeContainer(engine Engine, confirmations Confirmer, intents Intents, locks *intentlock.Locks, action *agentv1.RemoveContainer) (journal.Plan, error) {
	ref, volumes, token := action.GetContainerId(), action.GetRemoveVolumes(), action.GetConfirmationToken()
	if !containerRef.MatchString(ref) || (volumes && (confirmations == nil || !confirm.Wellformed(token))) || (!volumes && token != "") {
		return journal.Plan{}, errInput
	}
	steps := []journal.Step{}
	if volumes {
		steps = append(steps, journal.Step{
			Name: "confirm",
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				// Asked here too, so that a refusal does not spend the token.
				container, err := managed(ctx, engine, ref)
				if err != nil && !errors.Is(err, docker.ErrNotFound) {
					return journal.Outcome{}, err
				}
				if err == nil && locks.Copying(strings.TrimPrefix(container.Name, "/")) {
					return journal.Outcome{}, causeError{cause: causeCopyRunning}
				}
				if err := confirmations.Consume(ctx, token, "container.remove", ref); err != nil {
					return journal.Outcome{}, fmt.Errorf("confirmation: %w", err)
				}
				return journal.Outcome{}, nil
			},
			Compensate: func(context.Context) error { return nil },
		})
	}
	steps = append(steps, journal.Step{
		Name:      "remove",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			container, err := managed(ctx, engine, ref)
			if errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, nil
			}
			if err != nil {
				return journal.Outcome{}, err
			}
			release, err := lockContainer(ctx, locks, container)
			if err != nil {
				return journal.Outcome{}, err
			}
			defer release()
			if locks.Copying(strings.TrimPrefix(container.Name, "/")) {
				return journal.Outcome{}, causeError{cause: causeCopyRunning}
			}
			if err := setIntent(ctx, intents, container, false); err != nil {
				return journal.Outcome{}, err
			}
			if err := engine.RemoveContainer(ctx, container.ID, volumes); err != nil && !errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, fmt.Errorf("remove container: %w", err)
			}
			if intents != nil {
				if err := intents.ClearIntent(ctx, strings.TrimPrefix(container.Name, "/")); err != nil {
					return journal.Outcome{}, fmt.Errorf("clear intent: %w", err)
				}
			}
			return journal.Outcome{ResourceID: container.ID}, nil
		},
		Compensate: func(context.Context) error { return nil },
	})
	return journal.Plan{Version: "remove-container-v1", Steps: steps}, nil
}

// causeCopyRunning: the container or the volume is being copied (ADR 0038). The action is refused
// at once: waiting for the copy would hold up every other action of the server.
const causeCopyRunning = "copy_running"

// volumeLock is the name a volume is locked under, apart from a container's of the same name.
func volumeLock(name string) string { return "volume:" + name }

// lockContainer takes the container's intent lock (#678), shared with the reconciler and the disk
// budget watcher.
func lockContainer(ctx context.Context, locks *intentlock.Locks, container docker.Container) (func(), error) {
	release, err := locks.Lock(ctx, strings.TrimPrefix(container.Name, "/"))
	if err != nil {
		return nil, fmt.Errorf("wait for the container's intent: %w", err)
	}
	return release, nil
}

func setIntent(ctx context.Context, intents Intents, container docker.Container, running bool) error {
	if intents == nil {
		return nil
	}
	if err := intents.SetIntent(ctx, strings.TrimPrefix(container.Name, "/"), running, time.Now()); err != nil {
		return fmt.Errorf("record intent: %w", err)
	}
	return nil
}
