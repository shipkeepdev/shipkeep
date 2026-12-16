package actions

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/reconcile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// runningEngine is the fake daemon whose start and stop change the container's state, as the
// reconciler reads it.
type runningEngine struct{ *fakeEngine }

func (e runningEngine) setRunning(id string, running bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for i, c := range e.containers {
		if c.ID == id {
			e.containers[i].State.Running = running
			e.containers[i].State.Status = map[bool]string{true: "running", false: "exited"}[running]
		}
	}
}

func (e runningEngine) StartContainer(ctx context.Context, id string) error {
	e.setRunning(id, true)
	return e.fakeEngine.StartContainer(ctx, id)
}

func (e runningEngine) StopContainer(ctx context.Context, id string, timeout int) error {
	e.setRunning(id, false)
	return e.fakeEngine.StopContainer(ctx, id, timeout)
}

// running reports whether the fake's one container runs.
func (e runningEngine) running() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.containers) == 1 && e.containers[0].State.Running
}

// snapshotThenWait holds the reconciler between its snapshot of the intents and its first
// container (#678) until resume is closed.
type snapshotThenWait struct {
	*journal.Store
	snapshot, resume chan struct{}
}

func (s snapshotThenWait) Intents(ctx context.Context) (map[string]bool, error) {
	intents, err := s.Store.Intents(ctx)
	close(s.snapshot)
	<-s.resume
	return intents, err
}

// #678: an operator's stop, or a removal, completed after the reconciler read the intents is
// never undone by that pass: start, stop and remove share the container's lock with it, and it
// reads the intent again there.
func TestLifecycleActionsAreNeverUndoneByAnEarlierReconcileSnapshot(t *testing.T) {
	const name = "sk-web-r1-0"
	for action, plan := range map[string]func(Engine, Intents, *intentlock.Locks) (journal.Plan, error){
		"stop": func(e Engine, i Intents, l *intentlock.Locks) (journal.Plan, error) {
			return stopContainer(e, i, l, &agentv1.StopContainer{ContainerId: name})
		},
		"remove": func(e Engine, i Intents, l *intentlock.Locks) (journal.Plan, error) {
			return removeContainer(e, nil, i, l, &agentv1.RemoveContainer{ContainerId: name})
		},
	} {
		t.Run(action, func(t *testing.T) {
			ctx := context.Background()
			store, err := journal.Open(ctx, t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close() //nolint:errcheck // test cleanup
			if err := store.SetIntent(ctx, name, true, time.Now()); err != nil {
				t.Fatal(err)
			}
			engine := runningEngine{newFakeEngine()}
			c := docker.Container{ID: "c" + name, Name: "/" + name}
			c.Config.Labels = map[string]string{docker.ManagedLabel: "true"}
			c.State.Running, c.State.Status = true, "running"
			engine.containers = []docker.Container{c}

			var locks intentlock.Locks
			state := snapshotThenWait{Store: store, snapshot: make(chan struct{}), resume: make(chan struct{})}
			reconciler := reconcile.Reconciler{Engine: engine, State: state, Locks: &locks, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
			reconciled := make(chan error, 1)
			go func() { reconciled <- reconciler.Pass(ctx) }()
			<-state.snapshot

			steps, err := plan(engine, store, &locks)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := steps.Steps[len(steps.Steps)-1].Apply(ctx); err != nil {
				t.Fatal(err)
			}
			close(state.resume)
			if err := <-reconciled; err != nil {
				t.Fatal(err)
			}
			if engine.running() || len(engine.started) != 0 {
				t.Fatalf("%s undone: running %v, starts %v", action, engine.running(), engine.started)
			}
		})
	}
}

// pausingEngine holds the reconciler inside its first inspection, after it read the intent under
// the container's lock, until resume is closed.
type pausingEngine struct {
	runningEngine
	pause, resume chan struct{}
	once          *sync.Once
}

func (e pausingEngine) Container(ctx context.Context, ref string) (docker.Container, error) {
	e.once.Do(func() {
		close(e.pause)
		<-e.resume
	})
	return e.runningEngine.Container(ctx, ref)
}

// #678, the other order: the reconciler read the intent and holds the container's lock, so an
// operator's stop waits for it, then records the intent and stops the container.
func TestStopWaitsForTheReconcilerHoldingTheContainer(t *testing.T) {
	const name = "sk-web-r1-0"
	ctx := context.Background()
	store, err := journal.Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	if err := store.SetIntent(ctx, name, true, time.Now()); err != nil {
		t.Fatal(err)
	}
	base := runningEngine{newFakeEngine()}
	c := docker.Container{ID: "c" + name, Name: "/" + name}
	c.Config.Labels = map[string]string{docker.ManagedLabel: "true"}
	c.State.Status = "exited" // crashed: the reconciler would start it from its intent
	base.containers = []docker.Container{c}
	engine := pausingEngine{runningEngine: base, pause: make(chan struct{}), resume: make(chan struct{}), once: &sync.Once{}}

	var locks intentlock.Locks
	reconciler := reconcile.Reconciler{Engine: engine, State: store, Locks: &locks, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	reconciled := make(chan error, 1)
	go func() { reconciled <- reconciler.Pass(ctx) }()
	<-engine.pause

	plan, err := stopContainer(base, store, &locks, &agentv1.StopContainer{ContainerId: name})
	if err != nil {
		t.Fatal(err)
	}
	stopped := make(chan error, 1)
	go func() {
		_, err := plan.Steps[0].Apply(ctx)
		stopped <- err
	}()
	select {
	case err := <-stopped:
		t.Fatalf("the stop ran inside the reconciler's turn: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(engine.resume)
	if err := <-reconciled; err != nil {
		t.Fatal(err)
	}
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	running, found, err := store.Intent(ctx, name)
	if err != nil || !found || running || base.running() {
		t.Fatalf("intent %v (found %v, %v), running %v", running, found, err, base.running())
	}
}
