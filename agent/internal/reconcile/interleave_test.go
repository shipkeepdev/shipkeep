package reconcile

import (
	"context"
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
// resume is closed.
type budgetEngine struct {
	mu        sync.Mutex
	container docker.Container
	started   int
	stopped   int
	pause     chan struct{}
	resume    chan struct{}
	paused    bool
}

func (e *budgetEngine) Container(_ context.Context, ref string) (docker.Container, error) {
	e.mu.Lock()
	pause := e.pause != nil && !e.paused
	e.paused = e.paused || pause
	e.mu.Unlock()
	if pause {
		close(e.pause)
		<-e.resume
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

// pausingState holds the reconciler between its snapshot of the intents and its first container,
// the window #678 describes, until resume is closed.
type pausingState struct {
	*journal.Store
	snapshot, resume chan struct{}
}

func (s pausingState) Intents(ctx context.Context) (map[string]bool, error) {
	intents, err := s.Store.Intents(ctx)
	close(s.snapshot)
	<-s.resume
	return intents, err
}

func budgetFixture(t *testing.T) (*journal.Store, *budgetEngine) {
	t.Helper()
	store, err := journal.Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	c := container("sk-budget-1", true, true)
	c.Config.Labels[actions.DiskBudgetLabel] = strconv.Itoa(64 << 20)
	if err := store.SetIntent(context.Background(), "sk-budget-1", true, time.Now()); err != nil {
		t.Fatal(err)
	}
	return store, &budgetEngine{container: c}
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// #678: the watcher stops a container over its budget after the reconciler read the intents but
// before it reached that container. The reconciler reads the intent again under the lock: it
// never starts it, and the next pass leaves it stopped.
func TestReconcilerNeverUndoesAStopMadeAfterItsSnapshot(t *testing.T) {
	ctx := context.Background()
	store, e := budgetFixture(t)
	var locks intentlock.Locks
	state := pausingState{Store: store, snapshot: make(chan struct{}), resume: make(chan struct{})}
	r := Reconciler{Engine: e, State: state, Locks: &locks, Logger: quiet}
	reconciled := make(chan error, 1)
	go func() { reconciled <- r.Pass(ctx) }()
	<-state.snapshot
	w := diskbudget.Watcher{Engine: e, State: store, Locks: &locks, Logger: quiet}
	if err := w.Pass(ctx); err != nil {
		t.Fatal(err)
	}
	if e.running() {
		t.Fatal("the watcher did not stop the container")
	}
	close(state.resume)
	if err := <-reconciled; err != nil {
		t.Fatal(err)
	}
	if e.running() || e.started != 0 {
		t.Fatalf("restarted from an intent read before the stop: running %v, %d starts", e.running(), e.started)
	}
	if err := (Reconciler{Engine: e, State: store, Locks: &locks, Logger: quiet}).Pass(ctx); err != nil || e.running() {
		t.Fatalf("the next pass: %v, running %v", err, e.running())
	}
}

// #678, the other order: the reconciler holds the container's lock while it inspects it, so the
// watcher waits, then records the intent and stops it. Nothing starts it again.
func TestWatcherWaitsForTheReconcilerThenStops(t *testing.T) {
	ctx := context.Background()
	store, e := budgetFixture(t)
	e.pause, e.resume = make(chan struct{}), make(chan struct{})
	var locks intentlock.Locks
	r := Reconciler{Engine: e, State: store, Locks: &locks, Logger: quiet}
	reconciled := make(chan error, 1)
	go func() { reconciled <- r.Pass(ctx) }()
	<-e.pause
	watched := make(chan error, 1)
	go func() {
		watched <- diskbudget.Watcher{Engine: e, State: store, Locks: &locks, Logger: quiet}.Pass(ctx)
	}()
	select {
	case err := <-watched:
		t.Fatalf("the watcher acted while the reconciler held the container: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if running, _, err := store.Intent(ctx, "sk-budget-1"); err != nil || !running {
		t.Fatalf("intent written under another holder's lock: %v %v", running, err)
	}
	close(e.resume)
	if err := <-reconciled; err != nil {
		t.Fatal(err)
	}
	if err := <-watched; err != nil {
		t.Fatal(err)
	}
	running, found, err := store.Intent(ctx, "sk-budget-1")
	if err != nil || !found || running || e.running() || e.stopped != 1 || e.started != 0 {
		t.Fatalf("intent %v (found %v, %v), running %v, %d stops, %d starts", running, found, err, e.running(), e.stopped, e.started)
	}
	if err := r.Pass(ctx); err != nil || e.running() {
		t.Fatalf("the next pass: %v, running %v", err, e.running())
	}
}

// A container removed after the snapshot has no intent left: the reconciler skips it.
func TestReconcilerSkipsAContainerRemovedAfterItsSnapshot(t *testing.T) {
	ctx := context.Background()
	store, e := budgetFixture(t)
	e.container.State.Running, e.container.State.Status = false, "exited"
	state := pausingState{Store: store, snapshot: make(chan struct{}), resume: make(chan struct{})}
	r := Reconciler{Engine: e, State: state, Logger: quiet}
	reconciled := make(chan error, 1)
	go func() { reconciled <- r.Pass(ctx) }()
	<-state.snapshot
	if err := store.ClearIntent(ctx, "sk-budget-1"); err != nil {
		t.Fatal(err)
	}
	close(state.resume)
	if err := <-reconciled; err != nil || e.started != 0 {
		t.Fatalf("%v, %d starts", err, e.started)
	}
}

// A pass whose context ends while it waits for a container stops there.
func TestReconcilerStopsWaitingWhenItsContextEnds(t *testing.T) {
	store, e := budgetFixture(t)
	var locks intentlock.Locks
	release, err := locks.Lock(context.Background(), "sk-budget-1")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := (Reconciler{Engine: e, State: store, Locks: &locks, Logger: quiet}).Pass(ctx); err == nil {
		t.Fatal("the pass ignored its context")
	}
}
