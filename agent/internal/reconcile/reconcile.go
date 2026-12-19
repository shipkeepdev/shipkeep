// Package reconcile keeps managed containers in their recorded state without the control plane
// (PLAN M1.6): a container that should run but stopped (crash, kill, daemon restart) is started
// again, and every observation is recorded in the journal's actual state.
package reconcile

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Interval between passes (SPEC 3.5).
const Interval = 30 * time.Second

// Engine is the part of the Docker client the reconciler uses.
type Engine interface {
	Container(ctx context.Context, ref string) (docker.Container, error)
	StartContainer(ctx context.Context, id string) error
	PausedContainers(ctx context.Context) ([]docker.ContainerSummary, error)
	UnpauseContainer(ctx context.Context, id string) error
}

// State is the journal: recorded intents and observed container status.
type State interface {
	Intents(ctx context.Context) (map[string]bool, error)
	Intent(ctx context.Context, container string) (running, found bool, err error)
	Observe(ctx context.Context, id string, status *agentv1.ContainerStatus, at time.Time) error
}

// Routes moves routes to the new address of a container that came back at another one.
type Routes interface {
	Refresh(ctx context.Context) error
}

// Reconciler runs one pass per Interval until its context ends.
type Reconciler struct {
	Engine Engine
	State  State
	// Routes, when set, runs after the containers: one the pass started may have a new address.
	Routes Routes
	// Locks is shared with the lifecycle actions and the disk budget watcher (#678): each container
	// is reconciled under its lock, from its intent read again there.
	Locks  *intentlock.Locks
	Logger *slog.Logger
	Now    func() time.Time
}

// Run blocks until ctx is cancelled. A failed pass is logged and retried at the next tick.
func (r Reconciler) Run(ctx context.Context) {
	ticker := time.NewTicker(Interval)
	defer ticker.Stop()
	for {
		if err := r.Pass(ctx); err != nil && ctx.Err() == nil {
			r.Logger.Warn("reconciliation pass failed")
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Pass reconciles every recorded container once and returns how many it restarted.
func (r Reconciler) Pass(ctx context.Context) error {
	intents, err := r.State.Intents(ctx)
	if err != nil {
		return err // logged by Run without details
	}
	var failures []error
	if err := r.unpause(ctx); err != nil {
		failures = append(failures, err)
	}
	// The snapshot only names the containers: a stop or a removal may have changed an intent since.
	for name := range intents {
		if err := r.reconcile(ctx, name); err != nil {
			failures = append(failures, err)
			if ctx.Err() != nil {
				break
			}
		}
	}
	if r.Routes != nil {
		if err := r.Routes.Refresh(ctx); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

// unpause lets the managed containers that are paused run again, whatever their intent. Only a backup
// pauses one (ADR 0038, section 6), and marks it meanwhile: an agent that was killed then, or that
// Docker did not answer, left the others so.
func (r Reconciler) unpause(ctx context.Context) error {
	paused, err := r.Engine.PausedContainers(ctx)
	if err != nil {
		return err
	}
	var failures []error
	for _, container := range paused {
		if len(container.Names) == 0 {
			continue
		}
		name := strings.TrimPrefix(container.Names[0], "/")
		release, err := r.Locks.Lock(ctx, name)
		if err != nil {
			return errors.Join(append(failures, err)...)
		}
		if !r.Locks.Copying(name) {
			if err := r.Engine.UnpauseContainer(ctx, container.ID); err != nil {
				failures = append(failures, err)
			} else {
				r.Logger.Info("unpaused managed container", "container", name)
			}
		}
		release()
	}
	return errors.Join(failures...)
}

// reconcile restores one container under its lock, from its intent as the journal holds it now:
// a stop that wrote false and stopped the container before is never undone by an earlier read.
func (r Reconciler) reconcile(ctx context.Context, name string) error {
	release, err := r.Locks.Lock(ctx, name)
	if err != nil {
		return err
	}
	defer release()
	running, found, err := r.State.Intent(ctx, name)
	if err != nil || !found {
		return err // removed since the snapshot: nothing to restore
	}
	container, err := r.Engine.Container(ctx, name)
	if errors.Is(err, docker.ErrNotFound) {
		// The control plane redeploys missing containers: their secrets are not stored here.
		return nil
	}
	if err != nil {
		return err
	}
	if container.Config.Labels[docker.ManagedLabel] != "true" {
		return nil
	}
	var failures []error
	if running && !container.State.Running {
		if err := r.Engine.StartContainer(ctx, container.ID); err != nil {
			failures = append(failures, err)
		} else {
			r.Logger.Info("restarted managed container", "container", name)
			if container, err = r.Engine.Container(ctx, name); err != nil {
				return err
			}
		}
	}
	if err := r.State.Observe(ctx, name, status(container), r.now()); err != nil {
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}

func (r Reconciler) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func status(container docker.Container) *agentv1.ContainerStatus {
	state := map[string]agentv1.ContainerStatus_State{
		"created":    agentv1.ContainerStatus_STATE_CREATED,
		"running":    agentv1.ContainerStatus_STATE_RUNNING,
		"paused":     agentv1.ContainerStatus_STATE_PAUSED,
		"restarting": agentv1.ContainerStatus_STATE_RESTARTING,
		"exited":     agentv1.ContainerStatus_STATE_EXITED,
		"dead":       agentv1.ContainerStatus_STATE_DEAD,
	}[container.State.Status]
	return &agentv1.ContainerStatus{
		ContainerId: container.ID,
		Name:        container.Name,
		State:       state,
		ExitCode:    int32(container.State.ExitCode), //nolint:gosec // process exit codes fit
		Labels:      container.Config.Labels,
	}
}
