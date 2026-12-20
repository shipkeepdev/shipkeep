package reconcile

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/actions"
	"github.com/shipkeepdev/shipkeep/agent/internal/diskbudget"
	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
)

// budgetEngine is a daemon with one container over its disk budget, safe for the reconciler and
// the watcher at once. pause, when set, holds the reconciler inside its first inspection until
// resume is closed or its context ends.
type budgetEngine struct {
	mu        sync.Mutex
	container docker.Container
	started   int
	stopped   int
	pause     chan struct{}
	resume    chan struct{}
	paused    bool
}

func (*budgetEngine) PausedContainers(context.Context) ([]docker.ContainerSummary, error) {
	return nil, nil
}
func (*budgetEngine) UnpauseContainer(context.Context, string) error { return nil }

func (e *budgetEngine) Container(ctx context.Context, ref string) (docker.Container, error) {
	e.mu.Lock()
	pause := e.pause != nil && !e.paused
	e.paused = e.paused || pause
	e.mu.Unlock()
	if pause {
		close(e.pause)
		select {
		case <-e.resume:
		case <-ctx.Done():
			return docker.Container{}, ctx.Err()
		}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if ref != "sk-budget-1" && ref != e.container.ID {
		return docker.Container{}, docker.ErrNotFound
	}
	return e.container, nil
}

func (e *budgetEngine) StartContainer(_ context.Context, _ string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.started++
	e.container.State.Running, e.container.State.Status = true, "running"
	return nil
}

func (e *budgetEngine) StopContainer(_ context.Context, _ string, _ int) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.stopped++
	e.container.State.Running, e.container.State.Status = false, "exited"
	return nil
}

func (e *budgetEngine) ManagedContainersWithSize(context.Context) ([]docker.ContainerSummary, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	c := e.container
	return []docker.ContainerSummary{{ID: c.ID, Names: []string{c.Name}, State: c.State.Status, Labels: c.Config.Labels, SizeRw: 128 << 20}}, nil
}

func (e *budgetEngine) running() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.container.State.Running
}

func (e *budgetEngine) counts() (started, stopped int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.started, e.stopped
}

// pausingState holds the reconciler between its snapshot of the intents and its first container,
// the window #678 describes, until resume is closed or its context ends.
type pausingState struct {
	*journal.Store
	snapshot, resume chan struct{}
}

func (s pausingState) Intents(ctx context.Context) (map[string]bool, error) {
	intents, err := s.Store.Intents(ctx)
	close(s.snapshot)
	select {
	case <-s.resume:
		return intents, err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// budgetWorld is one container over its disk budget that should run, its journal, and a bounded
// context whose end stops and joins every worker the test started, before the journal closes.
type budgetWorld struct {
	ctx     context.Context
	store   *journal.Store
	engine  *budgetEngine
	locks   intentlock.Locks
	workers sync.WaitGroup
}

func newBudgetWorld(t *testing.T) *budgetWorld {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	store, err := journal.Open(ctx, t.TempDir())
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	c := container("sk-budget-1", true, true)
	c.Config.Labels[actions.DiskBudgetLabel] = strconv.Itoa(64 << 20)
	w := &budgetWorld{ctx: ctx, store: store, engine: &budgetEngine{container: c}}
	t.Cleanup(func() {
		cancel()
		w.workers.Wait()
		_ = store.Close()
	})
	if err := store.SetIntent(ctx, "sk-budget-1", true, time.Now()); err != nil {
		t.Fatal(err)
	}
	return w
}

// pass runs one reconciliation in a worker the world owns; its result arrives on the channel.
func (w *budgetWorld) pass(state State, locks *intentlock.Locks) <-chan error {
	done := make(chan error, 1)
	r := Reconciler{Engine: w.engine, State: state, Locks: locks, Logger: quiet}
	w.workers.Go(func() { done <- r.Pass(w.ctx) })
	return done
}

func (w *budgetWorld) watcher() diskbudget.Watcher {
	return diskbudget.Watcher{Engine: w.engine, State: w.store, Locks: &w.locks, Logger: quiet}
}

// within receives from ch, or fails the test once ctx ends.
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

// #678: the watcher stops a container over its budget after the reconciler read the intents but
// before it reached that container. The reconciler reads the intent again under the lock: it
// never starts it, and the next pass leaves it stopped.
func TestReconcilerNeverUndoesAStopMadeAfterItsSnapshot(t *testing.T) {
	w := newBudgetWorld(t)
	state := pausingState{Store: w.store, snapshot: make(chan struct{}), resume: make(chan struct{})}
	reconciled := w.pass(state, &w.locks)
	within(t, w.ctx, state.snapshot)
	if err := w.watcher().Pass(w.ctx); err != nil {
		t.Fatal(err)
	}
	if w.engine.running() {
		t.Fatal("the watcher did not stop the container")
	}
	close(state.resume)
	if err := within(t, w.ctx, reconciled); err != nil {
		t.Fatal(err)
	}
	if started, _ := w.engine.counts(); w.engine.running() || started != 0 {
		t.Fatalf("restarted from an intent read before the stop: running %v, %d starts", w.engine.running(), started)
	}
	if err := within(t, w.ctx, w.pass(w.store, &w.locks)); err != nil || w.engine.running() {
		t.Fatalf("the next pass: %v, running %v", err, w.engine.running())
	}
}

// #678, the other order: while the reconciler holds the container, the watcher waits for its lock.
// Asked to give up at a deadline, it returns having changed nothing: it reached the lock. Once the
// reconciler is done, the watcher records the intent and stops the container, and nothing starts
// it again.
func TestWatcherWaitsForTheReconcilerThenStops(t *testing.T) {
	w := newBudgetWorld(t)
	w.engine.pause, w.engine.resume = make(chan struct{}), make(chan struct{})
	reconciled := w.pass(w.store, &w.locks)
	within(t, w.ctx, w.engine.pause)

	short, cancel := context.WithTimeout(w.ctx, 50*time.Millisecond)
	err := w.watcher().Pass(short)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the watcher did not wait for the reconciler: %v", err)
	}
	if running, _, err := w.store.Intent(w.ctx, "sk-budget-1"); err != nil || !running {
		t.Fatalf("intent written inside the reconciler's turn: %v %v", running, err)
	}
	if _, stopped := w.engine.counts(); stopped != 0 {
		t.Fatal("stopped inside the reconciler's turn")
	}

	close(w.engine.resume)
	if err := within(t, w.ctx, reconciled); err != nil {
		t.Fatal(err)
	}
	if err := w.watcher().Pass(w.ctx); err != nil {
		t.Fatal(err)
	}
	running, found, err := w.store.Intent(w.ctx, "sk-budget-1")
	started, stopped := w.engine.counts()
	if err != nil || !found || running || w.engine.running() || stopped != 1 || started != 0 {
		t.Fatalf("intent %v (found %v, %v), running %v, %d stops, %d starts", running, found, err, w.engine.running(), stopped, started)
	}
	if err := within(t, w.ctx, w.pass(w.store, &w.locks)); err != nil || w.engine.running() {
		t.Fatalf("the next pass: %v, running %v", err, w.engine.running())
	}
}

// A container removed after the snapshot has no intent left: the reconciler skips it.
func TestReconcilerSkipsAContainerRemovedAfterItsSnapshot(t *testing.T) {
	w := newBudgetWorld(t)
	w.engine.container.State.Running, w.engine.container.State.Status = false, "exited"
	state := pausingState{Store: w.store, snapshot: make(chan struct{}), resume: make(chan struct{})}
	reconciled := w.pass(state, nil)
	within(t, w.ctx, state.snapshot)
	if err := w.store.ClearIntent(w.ctx, "sk-budget-1"); err != nil {
		t.Fatal(err)
	}
	close(state.resume)
	if err := within(t, w.ctx, reconciled); err != nil {
		t.Fatal(err)
	}
	if started, _ := w.engine.counts(); started != 0 {
		t.Fatalf("%d starts", started)
	}
}

// A pass whose context ends while it waits for a container stops there.
func TestReconcilerStopsWaitingWhenItsContextEnds(t *testing.T) {
	w := newBudgetWorld(t)
	release, err := w.locks.Lock(w.ctx, "sk-budget-1")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(w.ctx, 50*time.Millisecond)
	defer cancel()
	if err := (Reconciler{Engine: w.engine, State: w.store, Locks: &w.locks, Logger: quiet}).Pass(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the pass ignored its context: %v", err)
	}
}
