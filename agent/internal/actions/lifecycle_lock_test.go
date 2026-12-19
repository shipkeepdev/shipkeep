package actions

import (
	"context"
	"errors"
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

func (runningEngine) PausedContainers(context.Context) ([]docker.ContainerSummary, error) {
	return nil, nil
}
func (runningEngine) UnpauseContainer(context.Context, string) error { return nil }

// running reports whether the fake's one container runs.
func (e runningEngine) running() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.containers) == 1 && e.containers[0].State.Running
}

func (e runningEngine) stops() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.stopped)
}

// snapshotThenWait holds the reconciler between its snapshot of the intents and its first
// container (#678) until resume is closed or its context ends.
type snapshotThenWait struct {
	*journal.Store
	snapshot, resume chan struct{}
}

func (s snapshotThenWait) Intents(ctx context.Context) (map[string]bool, error) {
	intents, err := s.Store.Intents(ctx)
	close(s.snapshot)
	select {
	case <-s.resume:
		return intents, err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// lockFixture is one container that should run, its journal, and a bounded context whose end
// stops and joins every worker the test started, before the journal closes.
type lockFixture struct {
	ctx     context.Context
	store   *journal.Store
	engine  runningEngine
	locks   intentlock.Locks
	workers sync.WaitGroup
}

func newLockFixture(t *testing.T, state string) *lockFixture {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	store, err := journal.Open(ctx, t.TempDir())
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	f := &lockFixture{ctx: ctx, store: store, engine: runningEngine{newFakeEngine()}}
	t.Cleanup(func() {
		cancel()
		f.workers.Wait()
		_ = store.Close()
	})
	if err := store.SetIntent(ctx, lockedName, true, time.Now()); err != nil {
		t.Fatal(err)
	}
	c := docker.Container{ID: "c" + lockedName, Name: "/" + lockedName}
	c.Config.Labels = map[string]string{docker.ManagedLabel: "true"}
	c.State.Running, c.State.Status = state == "running", state
	f.engine.containers = []docker.Container{c}
	return f
}

const lockedName = "sk-web-r1-0"

// reconcile runs one pass in a worker the fixture owns; its result arrives on the channel.
func (f *lockFixture) reconcile(engine reconcile.Engine, state reconcile.State) <-chan error {
	done := make(chan error, 1)
	r := reconcile.Reconciler{Engine: engine, State: state, Locks: &f.locks, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	f.workers.Go(func() { done <- r.Pass(f.ctx) })
	return done
}

// within receives from ch, or fails the test once the fixture's context ends.
func within[T any](t *testing.T, ctx context.Context, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-ctx.Done():
		t.Fatal("timed out")
		panic("unreachable")
	}
}

// #678: an operator's stop, or a removal, completed after the reconciler read the intents is
// never undone by that pass: start, stop and remove share the container's lock with it, and it
// reads the intent again there.
func TestLifecycleActionsAreNeverUndoneByAnEarlierReconcileSnapshot(t *testing.T) {
	for action, plan := range map[string]func(Engine, Intents, *intentlock.Locks) (journal.Plan, error){
		"stop": func(e Engine, i Intents, l *intentlock.Locks) (journal.Plan, error) {
			return stopContainer(e, i, l, &agentv1.StopContainer{ContainerId: lockedName})
		},
		"remove": func(e Engine, i Intents, l *intentlock.Locks) (journal.Plan, error) {
			return removeContainer(e, nil, i, l, &agentv1.RemoveContainer{ContainerId: lockedName})
		},
	} {
		t.Run(action, func(t *testing.T) {
			f := newLockFixture(t, "running")
			state := snapshotThenWait{Store: f.store, snapshot: make(chan struct{}), resume: make(chan struct{})}
			reconciled := f.reconcile(f.engine, state)
			within(t, f.ctx, state.snapshot)

			steps, err := plan(f.engine, f.store, &f.locks)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := steps.Steps[len(steps.Steps)-1].Apply(f.ctx); err != nil {
				t.Fatal(err)
			}
			close(state.resume)
			if err := within(t, f.ctx, reconciled); err != nil {
				t.Fatal(err)
			}
			if f.engine.running() || len(f.engine.started) != 0 {
				t.Fatalf("%s undone: running %v, starts %v", action, f.engine.running(), f.engine.started)
			}
		})
	}
}

// pausingEngine holds the reconciler inside its first inspection, after it read the intent under
// the container's lock, until resume is closed or its context ends.
type pausingEngine struct {
	runningEngine
	pause, resume chan struct{}
	once          *sync.Once
}

func (e pausingEngine) Container(ctx context.Context, ref string) (docker.Container, error) {
	var ended error
	e.once.Do(func() {
		close(e.pause)
		select {
		case <-e.resume:
		case <-ctx.Done():
			ended = ctx.Err()
		}
	})
	if ended != nil {
		return docker.Container{}, ended
	}
	return e.runningEngine.Container(ctx, ref)
}

// #678, the other order: while the reconciler holds the container, an operator's stop waits for
// its lock. Asked to give up at a deadline, it returns having changed nothing: it reached the
// lock. Once the reconciler is done, a stop records the intent and stops the container.
func TestStopWaitsForTheReconcilerHoldingTheContainer(t *testing.T) {
	f := newLockFixture(t, "exited") // crashed: the reconciler starts it from its intent
	engine := pausingEngine{runningEngine: f.engine, pause: make(chan struct{}), resume: make(chan struct{}), once: &sync.Once{}}
	reconciled := f.reconcile(engine, f.store)
	within(t, f.ctx, engine.pause)

	stop := func(ctx context.Context) error {
		plan, err := stopContainer(f.engine, f.store, &f.locks, &agentv1.StopContainer{ContainerId: lockedName})
		if err != nil {
			return err
		}
		_, err = plan.Steps[0].Apply(ctx)
		return err
	}
	short, cancel := context.WithTimeout(f.ctx, 50*time.Millisecond)
	err := stop(short)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the stop did not wait for the reconciler: %v", err)
	}
	if running, _, err := f.store.Intent(f.ctx, lockedName); err != nil || !running || f.engine.stops() != 0 {
		t.Fatalf("the stop acted inside the reconciler's turn: intent %v (%v), %d stops", running, err, f.engine.stops())
	}

	close(engine.resume)
	if err := within(t, f.ctx, reconciled); err != nil {
		t.Fatal(err)
	}
	if err := stop(f.ctx); err != nil {
		t.Fatal(err)
	}
	running, found, err := f.store.Intent(f.ctx, lockedName)
	if err != nil || !found || running || f.engine.running() {
		t.Fatalf("intent %v (found %v, %v), running %v", running, found, err, f.engine.running())
	}
}
