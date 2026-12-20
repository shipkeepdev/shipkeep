package actions

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
)

// whileFrozen runs copied while the containers that use the volume are paused, and lets them run again
// whatever happens: once it returned, when it failed, when it lasts longer than a pause may, and when
// the action is cancelled. An agent that is killed meanwhile unpauses them when it starts (reconcile).
func (v *volumeSettings) whileFrozen(ctx context.Context, volume string, copied func(context.Context) error) error {
	ctx, cancel := context.WithTimeoutCause(ctx, v.pause, causeError{cause: causePauseTooLong})
	defer cancel()
	frozen := &frozenContainers{engine: v.engine, locks: v.locks}
	defer frozen.thaw(ctx)
	// At once, even while the copy waits for its storage.
	defer context.AfterFunc(ctx, func() { frozen.thaw(ctx) })()
	if err := frozen.freeze(ctx, volume); err != nil {
		return err
	}
	err := copied(ctx)
	if ctx.Err() != nil {
		return context.Cause(ctx) //nolint:wrapcheck // the pause's own cause, or the action's end
	}
	if err != nil {
		return err
	}
	return frozen.still(ctx, volume)
}

// frozenContainers are those paused for one copy.
type frozenContainers struct {
	engine VolumeEngine
	locks  *intentlock.Locks

	mu   sync.Mutex
	held []frozenContainer
	over bool
}

type frozenContainer struct {
	id      string
	release func()
}

// freeze pauses the containers that use the volume. Each is marked as being copied before: no action
// stops or removes it, and the reconciler leaves it paused.
func (f *frozenContainers) freeze(ctx context.Context, volume string) error {
	users, err := f.users(ctx, volume)
	if err != nil {
		return err
	}
	for _, user := range users {
		release, err := f.locks.Copy(ctx, strings.TrimPrefix(user.Names[0], "/"))
		if errors.Is(err, intentlock.ErrCopying) {
			return causeError{cause: causeCopyRunning}
		}
		if err != nil {
			return fmt.Errorf("mark the container: %w", err)
		}
		if err := f.pause(ctx, frozenContainer{id: user.ID, release: release}); err != nil {
			return err
		}
	}
	return nil
}

func (f *frozenContainers) pause(ctx context.Context, container frozenContainer) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.over {
		container.release()
		return context.Cause(ctx) //nolint:wrapcheck // why it is over
	}
	f.held = append(f.held, container)
	// Docker's answer is waited for even when the copy is cancelled: what it paused after it was asked
	// to unpause would stay so.
	settled, cancel := settling(ctx)
	defer cancel()
	if _, err := f.engine.PauseContainer(settled, container.id); err != nil {
		return errors.Join(causeError{cause: causePauseFailed}, err)
	}
	return nil
}

// still tells whether the volume stood still: a container that started meanwhile wrote to it, and so did
// one that somebody unpaused.
func (f *frozenContainers) still(ctx context.Context, volume string) error {
	users, err := f.users(ctx, volume)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(users, func(user docker.ContainerSummary) bool { return user.State != "paused" }) {
		return causeError{cause: causeVolumeChanged}
	}
	return nil
}

// users are the running containers of Shipkeep that use the volume. It pauses no other.
func (f *frozenContainers) users(ctx context.Context, volume string) ([]docker.ContainerSummary, error) {
	users, err := f.engine.ContainersOfVolume(ctx, volume, false)
	if err != nil {
		return nil, fmt.Errorf("list the volume's containers: %w", err)
	}
	return slices.DeleteFunc(users, func(user docker.ContainerSummary) bool {
		return user.Labels[docker.ManagedLabel] != "true" || len(user.Names) == 0
	}), nil
}

// thaw lets the containers run again, and nothing more be paused. The reconciler tries again with one
// that Docker could not unpause.
func (f *frozenContainers) thaw(ctx context.Context) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.over = true
	ctx, cancel := settling(ctx)
	defer cancel()
	for _, container := range f.held {
		_ = f.engine.UnpauseContainer(ctx, container.id)
		container.release()
	}
	f.held = nil
}
