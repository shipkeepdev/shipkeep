package reconcile

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
)

type engine struct {
	containers map[string]docker.Container
	started    []string
	// paused are listed as Docker lists them; those unpaused leave it, but stuck, which Docker refuses.
	paused   []docker.ContainerSummary
	unpaused []string
	stuck    string
	blind    bool
}

func (e *engine) PausedContainers(context.Context) ([]docker.ContainerSummary, error) {
	if e.blind {
		return nil, errors.New("status 500")
	}
	return slices.Clone(e.paused), nil
}

func (e *engine) UnpauseContainer(_ context.Context, id string) error {
	if id == e.stuck {
		return errors.New("status 500")
	}
	e.unpaused = append(e.unpaused, id)
	e.paused = slices.DeleteFunc(e.paused, func(c docker.ContainerSummary) bool { return c.ID == id })
	return nil
}

func (e *engine) Container(_ context.Context, ref string) (docker.Container, error) {
	container, ok := e.containers[ref]
	if !ok {
		return docker.Container{}, docker.ErrNotFound
	}
	return container, nil
}

func (e *engine) StartContainer(_ context.Context, id string) error {
	e.started = append(e.started, id)
	for name, container := range e.containers {
		if container.ID == id {
			container.State.Running, container.State.Status = true, "running"
			e.containers[name] = container
		}
	}
	return nil
}

func container(name string, managed, running bool) docker.Container {
	c := docker.Container{ID: strings.Repeat("c", 63) + name[len(name)-1:], Name: "/" + name}
	if managed {
		c.Config.Labels = map[string]string{docker.ManagedLabel: "true"}
	}
	c.State.Running = running
	c.State.Status = map[bool]string{true: "running", false: "exited"}[running]
	return c
}

func TestPassRestartsOnlyManagedContainersThatShouldRun(t *testing.T) {
	store, err := journal.Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ctx := context.Background()
	now := time.Now()
	for name, running := range map[string]bool{"sk-crashed-1": true, "sk-stopped-2": false, "sk-gone-3": true, "sk-foreign-4": true, "sk-healthy-5": true} {
		if err := store.SetIntent(ctx, name, running, now); err != nil {
			t.Fatal(err)
		}
	}
	e := &engine{containers: map[string]docker.Container{
		"sk-crashed-1": container("sk-crashed-1", true, false),
		"sk-stopped-2": container("sk-stopped-2", true, false),
		"sk-foreign-4": container("sk-foreign-4", false, false),
		"sk-healthy-5": container("sk-healthy-5", true, true),
	}}
	r := Reconciler{Engine: e, State: store, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := r.Pass(ctx); err != nil {
		t.Fatal(err)
	}
	if len(e.started) != 1 || e.started[0] != e.containers["sk-crashed-1"].ID {
		t.Fatalf("restarted %v, want only the crashed container", e.started)
	}
	status, _, err := store.Actual(ctx, "sk-crashed-1")
	if err != nil || status.GetState().String() != "STATE_RUNNING" {
		t.Fatalf("observation not recorded: %v %v", status, err)
	}
	if err := store.ClearIntent(ctx, "sk-crashed-1"); err != nil {
		t.Fatal(err)
	}
	intents, _ := store.Intents(ctx)
	if _, ok := intents["sk-crashed-1"]; ok || len(intents) != 4 {
		t.Fatalf("intents: %v", intents)
	}
	if err := store.SetIntent(ctx, "../etc", true, now); err == nil {
		t.Fatal("accepted an invalid container name")
	}
}

// #738: a pass that follows another within the same millisecond, here under a clock that does not
// move, records what it finds: a container stopped in between is no error.
func TestAPassRightAfterAnotherRecordsWhatChanged(t *testing.T) {
	store, err := journal.Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ctx, now := context.Background(), time.Now()
	e := &engine{containers: map[string]docker.Container{"sk-app-1": container("sk-app-1", true, true)}}
	r := Reconciler{Engine: e, State: store, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Now: func() time.Time { return now }}
	for _, step := range []struct {
		running bool
		want    string
	}{{true, "STATE_RUNNING"}, {false, "STATE_EXITED"}} {
		if err := store.SetIntent(ctx, "sk-app-1", step.running, now); err != nil {
			t.Fatal(err)
		}
		e.containers["sk-app-1"] = container("sk-app-1", true, step.running)
		if err := r.Pass(ctx); err != nil {
			t.Fatalf("the pass that finds %s: %v", step.want, err)
		}
		if status, _, err := store.Actual(ctx, "sk-app-1"); err != nil || status.GetState().String() != step.want {
			t.Fatalf("recorded %v (%v), want %s", status, err, step.want)
		}
	}
}

// ADR 0038: a backup with pause freezes a container. An agent killed in the middle leaves it so, and the
// first pass of the next one lets it run again, without the control plane and whatever its intent says.
func TestAPassUnpausesWhatNoBackupHolds(t *testing.T) {
	store, err := journal.Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	locks := &intentlock.Locks{}
	done, err := locks.Copy(t.Context(), "sk-copied-2")
	if err != nil {
		t.Fatal(err)
	}
	e := &engine{containers: map[string]docker.Container{}, stuck: "c3", paused: []docker.ContainerSummary{
		{ID: "c1", Names: []string{"/sk-left-1"}}, {ID: "c2", Names: []string{"/sk-copied-2"}}, {ID: "c3", Names: []string{"/sk-stuck-3"}}, {ID: "c4"}, {ID: "c5", Names: []string{"/sk-left-5"}},
	}}
	r := Reconciler{Engine: e, State: store, Locks: locks, Logger: slog.New(slog.DiscardHandler)}
	// One that Docker refuses keeps none of the others waiting, and is tried again.
	if err := r.Pass(t.Context()); err == nil || !slices.Equal(e.unpaused, []string{"c1", "c5"}) {
		t.Fatalf("%v, unpaused %v", err, e.unpaused)
	}
	done()
	e.stuck = ""
	if err := r.Pass(t.Context()); err != nil || !slices.Equal(e.unpaused, []string{"c1", "c5", "c2", "c3"}) {
		t.Fatalf("%v, unpaused %v", err, e.unpaused)
	}
	// Docker that lists nothing does not keep the stopped containers from starting again.
	e.blind, e.containers = true, map[string]docker.Container{"sk-crashed-1": container("sk-crashed-1", true, false)}
	if err := store.SetIntent(t.Context(), "sk-crashed-1", true, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := r.Pass(t.Context()); err == nil || len(e.started) != 1 {
		t.Fatalf("%v, started %v", err, e.started)
	}
	// Waiting for a container's lock ends with the pass.
	release, err := locks.Lock(t.Context(), "sk-left-1")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	e.blind, e.paused = false, []docker.ContainerSummary{{ID: "c1", Names: []string{"/sk-left-1"}}}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	if err := r.unpause(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}
