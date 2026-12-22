package journal

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRecoveryAfterEveryStepSideEffect(t *testing.T) {
	for _, retrySafe := range []bool{true, false} {
		for crashAt := 0; crashAt < 3; crashAt++ {
			t.Run(fmt.Sprintf("retry-safe-%t-step-%d", retrySafe, crashAt), func(t *testing.T) {
				dir := t.TempDir()
				store, err := Open(t.Context(), dir)
				if err != nil {
					t.Fatal(err)
				}
				applied := [3]bool{}
				calls := [3]int{}
				crashed := false
				var undoOrder []int
				plan := Plan{Version: "v1"}
				for index := range 3 {
					plan.Steps = append(plan.Steps, Step{Name: fmt.Sprintf("step_%d", index), RetrySafe: retrySafe,
						Apply: func(context.Context) (Outcome, error) {
							applied[index] = true
							calls[index]++
							if index == crashAt && !crashed {
								crashed = true
								if err := store.Close(); err != nil {
									t.Fatal(err)
								}
							}
							return Outcome{ResourceID: "resource"}, nil
						},
						Compensate: func(context.Context) error { applied[index] = false; undoOrder = append(undoOrder, index); return nil },
					})
				}
				if _, err := store.Execute(t.Context(), request(), plan, nil); err == nil {
					t.Fatal("simulated crash did not interrupt checkpoint")
				}
				store, err = Open(t.Context(), dir)
				if err != nil {
					t.Fatal(err)
				}
				defer store.Close() //nolint:errcheck // test cleanup
				result, err := store.Execute(t.Context(), request(), plan, nil)
				if retrySafe {
					if err != nil || result.State != Succeeded || applied != [3]bool{true, true, true} || calls[crashAt] != 2 {
						t.Fatalf("idempotent resume failed: %v", err)
					}
					before := calls
					cached, err := store.Execute(t.Context(), request(), plan, nil)
					if err != nil || cached.Result != result.Result || calls != before {
						t.Fatal("completed replay executed again")
					}
				} else {
					if !errors.Is(err, ErrOperationFailed) || result.State != Compensated || applied != [3]bool{} {
						t.Fatal("unsafe step was resumed instead of compensated")
					}
					for position, index := range undoOrder {
						if index != crashAt-position {
							t.Fatal("compensation order is not reverse execution order")
						}
					}
				}
			})
		}
	}
}

func TestCompensationResumesAfterItsOwnCrash(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	undos := 0
	plan := Plan{Version: "v1", Steps: []Step{{Name: "create", RetrySafe: false, Apply: func(context.Context) (Outcome, error) { return Outcome{}, errors.New("private application error") }, Compensate: func(context.Context) error {
		undos++
		if undos == 1 {
			return store.Close()
		}
		return nil
	}}}}
	if _, err := store.Execute(t.Context(), request(), plan, nil); err == nil {
		t.Fatal("compensation crash ignored")
	}
	store, err = Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	result, err := store.Execute(t.Context(), request(), plan, nil)
	if !errors.Is(err, ErrOperationFailed) || result.State != Compensated || undos != 2 {
		t.Fatal("compensation was not safely retried")
	}
}

func TestPlanChangesAndNotificationFailureCannotSkipWork(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	calls := 0
	updates := []State{}
	plan := Plan{Version: "v1", Steps: []Step{{Name: "create", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { calls++; return Outcome{ResourceID: "resource"}, nil }, Compensate: func(context.Context) error { return nil }}}}
	if _, err := store.Execute(t.Context(), request(), plan, func(context.Context, Operation) error { return errors.New("offline") }); err == nil || calls != 0 {
		t.Fatal("executed before pending notification")
	}
	result, err := store.Execute(t.Context(), request(), plan, func(_ context.Context, op Operation) error { updates = append(updates, op.State); return nil })
	if err != nil || result.State != Succeeded || calls != 1 || updates[0] != Pending || updates[len(updates)-1] != Succeeded {
		t.Fatal("transition delivery lost intent or completion")
	}
	plan.Version = "v2"
	if _, err := store.Execute(t.Context(), request(), plan, nil); !errors.Is(err, ErrConflict) {
		t.Fatal("reused key with a changed execution plan")
	}
}

func TestConcurrentExecutionReplaysOneStoredOutcome(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	calls := 0
	plan := Plan{Version: "v1", Steps: []Step{{Name: "create", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { calls++; return Outcome{ResourceID: "resource"}, nil }, Compensate: func(context.Context) error { return nil }}}}
	var workers sync.WaitGroup
	for range 10 {
		workers.Go(func() {
			op, err := store.Execute(t.Context(), request(), plan, nil)
			if err != nil || op.Result.ResourceID != "resource" {
				t.Error("concurrent replay failed")
			}
		})
	}
	workers.Wait()
	if calls != 1 {
		t.Fatal("concurrent callers executed side effects twice")
	}
}

func TestCancellationRetainsRecoverableIntent(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	plan := Plan{Version: "v1", Steps: []Step{{Name: "create", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { cancel(); return Outcome{}, context.Canceled }, Compensate: func(context.Context) error { return nil }}}}
	op, err := store.Execute(ctx, request(), plan, nil)
	if !errors.Is(err, context.Canceled) || op.State != Running {
		t.Fatal("shutdown discarded recoverable intent")
	}
	pending, err := store.Unfinished(t.Context())
	if err != nil || len(pending) != 1 || pending[0].Step != "create" {
		t.Fatal("interrupted step not persisted")
	}
}

func TestNotificationFailureAtStepStartDoesNotCompensate(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	applied, compensated := 0, 0
	plan := Plan{Version: "v1", Steps: []Step{{
		Name:       "create",
		RetrySafe:  false,
		Apply:      func(context.Context) (Outcome, error) { applied++; return Outcome{ResourceID: "resource"}, nil },
		Compensate: func(context.Context) error { compensated++; return nil },
	}}}
	// The stream drops exactly when the step-start checkpoint is announced.
	dropStepStart := func(_ context.Context, op Operation) error {
		if op.Step != "" {
			return errors.New("offline")
		}
		return nil
	}
	if _, err := store.Execute(t.Context(), request(), plan, dropStepStart); err == nil || applied != 0 {
		t.Fatal("step ran although its start could not be announced")
	}
	pending, err := store.Unfinished(t.Context())
	if err != nil || len(pending) != 1 || pending[0].Step != "" {
		t.Fatal("step marker left behind for a step that never ran")
	}
	op, err := store.Execute(t.Context(), request(), plan, nil)
	if err != nil || op.State != Succeeded || applied != 1 || compensated != 0 {
		t.Fatalf("delivery failure triggered compensation: state=%v applied=%d compensated=%d err=%v", op.State, applied, compensated, err)
	}
}

func TestShutdownDuringSuccessfulStepRecordsTheSuccess(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	applied, compensated := 0, 0
	plan := Plan{Version: "v1", Steps: []Step{{
		Name:      "create",
		RetrySafe: false,
		Apply: func(context.Context) (Outcome, error) {
			applied++
			cancel() // SIGTERM arrives while the side effect completes.
			return Outcome{ResourceID: "resource"}, nil
		},
		Compensate: func(context.Context) error { compensated++; return nil },
	}}}
	// The last step is done: the operation ends there, whatever the context says.
	op, err := store.Execute(ctx, request(), plan, nil)
	if err != nil || op.State != Succeeded || op.Result.ResourceID != "resource" || applied != 1 || compensated != 0 {
		t.Fatalf("completed step was not recorded as the end after shutdown: state=%v applied=%d compensated=%d err=%v", op.State, applied, compensated, err)
	}
	op, err = store.Execute(t.Context(), request(), plan, nil)
	if err != nil || op.State != Succeeded || op.Result.ResourceID != "resource" || applied != 1 || compensated != 0 {
		t.Fatalf("completed step was compensated after shutdown: state=%v applied=%d compensated=%d err=%v", op.State, applied, compensated, err)
	}
}

// A deadline that passes while the last step finishes does not undo it: a release task whose
// container exited keeps its exit code, even when the wait for its output ran past the deadline,
// and a redelivery of the expired action finds that outcome, not a compensation.
func TestDeadlineDuringTheLastStepRecordsTheSuccess(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	compensated := 0
	undo := func(context.Context) error { compensated++; return nil }
	plan := Plan{Version: "v1", Steps: []Step{
		{Name: "create", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { return Outcome{ResourceID: "task"}, nil }, Compensate: undo},
		{Name: "run", Apply: func(context.Context) (Outcome, error) {
			cancel() // The deadline passes while the step waits for the task's last lines.
			return Outcome{ResourceID: "task", ExitCode: 3}, nil
		}, Compensate: undo},
	}}
	op, err := store.Execute(ctx, request(), plan, nil)
	if err != nil || op.State != Succeeded || op.Result.ExitCode != 3 || compensated != 0 {
		t.Fatalf("the finished task was not recorded: state=%v exit=%d compensated=%d err=%v", op.State, op.Result.ExitCode, compensated, err)
	}
	again, err := store.Recover(t.Context(), request(), plan, nil)
	if err != nil || again.State != Succeeded || again.Result.ExitCode != 3 || compensated != 0 {
		t.Fatalf("the redelivered action changed the outcome: state=%v exit=%d compensated=%d err=%v", again.State, again.Result.ExitCode, compensated, err)
	}
}

// A crash between the record of the last step and that of the operation's end leaves every step
// done: recovery ends the operation with its outcome instead of undoing what it did.
func TestRecoveryEndsAnOperationWhoseStepsAllCompleted(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	compensated := 0
	undo := func(context.Context) error { compensated++; return nil }
	plan := Plan{Version: "v1", Steps: []Step{
		{Name: "create", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { return Outcome{ResourceID: "task"}, nil }, Compensate: undo},
		{Name: "run", Apply: func(context.Context) (Outcome, error) { return Outcome{ResourceID: "task", ExitCode: 3}, nil }, Compensate: undo},
	}}
	crashed := false
	notify := func(_ context.Context, op Operation) error {
		if op.State == Running && op.Step == "" && op.Completed == len(plan.Steps) && !crashed {
			crashed = true
			return store.Close()
		}
		return nil
	}
	if _, err := store.Execute(t.Context(), request(), plan, notify); err == nil || !crashed {
		t.Fatalf("the crash did not stop the run: %v", err)
	}
	store, err = Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	op, err := store.Recover(t.Context(), request(), plan, nil)
	if err != nil || op.State != Succeeded || op.Result.ExitCode != 3 || compensated != 0 {
		t.Fatalf("recovery undid a finished operation: state=%v exit=%d compensated=%d err=%v", op.State, op.Result.ExitCode, compensated, err)
	}
}

func TestCompensationGivesUpAfterBoundedAttempts(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	plan := Plan{Version: "v1", Steps: []Step{{
		Name:       "create",
		Apply:      func(context.Context) (Outcome, error) { return Outcome{}, errors.New("docker refused") },
		Compensate: func(context.Context) error { return errors.New("still broken") },
	}}}
	var last error
	for range maxCompensationAttempts + 2 {
		_, last = store.Execute(t.Context(), request(), plan, nil)
		if errors.Is(last, ErrOperationFailed) {
			break
		}
	}
	if !errors.Is(last, ErrOperationFailed) {
		t.Fatalf("compensation retried without bound: last error %v", last)
	}
	pending, err := store.Unfinished(t.Context())
	if err != nil || len(pending) != 0 {
		t.Fatal("terminally failed operation still resumes on every boot")
	}
}

type causedError struct{ cause string }

func (e causedError) Error() string { return "step failed for a reason the journal must not keep" }
func (e causedError) Cause() string { return e.cause }

// A step that fails can name its cause with a short code. The journal keeps the code, not the
// error text, through compensation, a replay and a restart.
func TestFailedStepKeepsItsCauseThroughCompensationAndReplay(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	plan := Plan{Version: "v1", Steps: []Step{
		{Name: "prepare", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { return Outcome{}, nil }, Compensate: func(context.Context) error { return nil }},
		{Name: "pull", RetrySafe: true, Apply: func(context.Context) (Outcome, error) {
			return Outcome{}, fmt.Errorf("pull image: %w", causedError{cause: "registry_denied"})
		}, Compensate: func(context.Context) error { return nil }},
	}}
	var seen []Operation
	result, err := store.Execute(t.Context(), request(), plan, func(_ context.Context, op Operation) error { seen = append(seen, op); return nil })
	if !errors.Is(err, ErrOperationFailed) || result.State != Compensated || result.Cause != "registry_denied" {
		t.Fatalf("got %+v, %v", result, err)
	}
	for _, op := range seen {
		if (op.State == Compensating || op.State == Compensated) && op.Cause != "registry_denied" {
			t.Fatalf("cause lost at %s: %+v", op.State, op)
		}
		if op.State == Running && op.Cause != "" {
			t.Fatalf("cause before any failure: %+v", op)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	// After a restart the same request replays the stored outcome, cause included.
	store, err = Open(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	replayed, err := store.Execute(t.Context(), request(), plan, nil)
	if !errors.Is(err, ErrOperationFailed) || replayed.Cause != "registry_denied" {
		t.Fatalf("replay lost the cause: %+v, %v", replayed, err)
	}
}

// A cause is a code, never a text: what does not look like one is dropped.
func TestCauseThatIsNotACodeIsDropped(t *testing.T) {
	for _, cause := range []string{"", "Registry Denied", "registry-denied", "x' OR 1=1 --", "password=sk_test_fake", strings.Repeat("a", 33), "step_failed", "9lives", "été"} {
		store, err := Open(t.Context(), t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		plan := Plan{Version: "v1", Steps: []Step{{Name: "only", RetrySafe: true,
			Apply:      func(context.Context) (Outcome, error) { return Outcome{}, causedError{cause: cause} },
			Compensate: func(context.Context) error { return nil }}}}
		result, err := store.Execute(t.Context(), request(), plan, nil)
		if !errors.Is(err, ErrOperationFailed) || result.State != Compensated || result.Cause != "" {
			t.Fatalf("%q kept as %q (%v)", cause, result.Cause, err)
		}
		_ = store.Close()
	}
}

// Issue #484: past its deadline, an operation is only ended, never carried forward. The steps it
// applied, the one in progress included, are undone; one never started is cancelled; none is
// recorded for a request the journal never saw.
func TestRecoverUndoesWithoutAnyForwardEffect(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	var applied, undone []string
	step := func(name string, retrySafe bool, interrupt func()) Step {
		return Step{
			Name: name, RetrySafe: retrySafe,
			Apply: func(context.Context) (Outcome, error) {
				applied = append(applied, name)
				if interrupt != nil {
					interrupt()
					return Outcome{}, context.DeadlineExceeded
				}
				return Outcome{}, nil
			},
			Compensate: func(context.Context) error {
				undone = append(undone, name)
				return nil
			},
		}
	}
	// Never seen: nothing is recorded, nothing runs.
	plan := Plan{Version: "v1", Steps: []Step{step("create", true, nil)}}
	if _, err := store.Recover(t.Context(), request(), plan, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("recovered an operation the journal never saw: %v", err)
	}
	if pending, _ := store.Unfinished(t.Context()); len(pending) != 0 || len(applied) != 0 {
		t.Fatal("recovery recorded or ran something")
	}
	// The deadline ends the second step while it runs, though it is retry-safe.
	ctx, cancel := context.WithCancel(t.Context())
	interrupted := Plan{Version: "v1", Steps: []Step{
		step("network", true, nil),
		step("create", true, cancel),
		step("start", true, nil),
	}}
	if op, err := store.Execute(ctx, request(), interrupted, nil); err == nil || op.State != Running {
		t.Fatalf("the interrupted operation is not left running: %v %v", op.State, err)
	}
	applied = nil
	op, err := store.Recover(t.Context(), request(), interrupted, nil)
	if !errors.Is(err, ErrOperationFailed) || op.State != Compensated {
		t.Fatalf("recovery did not compensate: %v %v", op.State, err)
	}
	if len(applied) != 0 || fmt.Sprint(undone) != "[create network]" {
		t.Fatalf("recovery applied %v and undid %v", applied, undone)
	}
	// Once ended, a later recovery returns the outcome as it is.
	undone = nil
	again, err := store.Recover(t.Context(), request(), interrupted, nil)
	if !errors.Is(err, ErrOperationFailed) || again.State != Compensated || len(undone) != 0 {
		t.Fatalf("a finished operation was recovered again: %v %v %v", again.State, err, undone)
	}
}

// The agent stops in the middle of a step that cannot be repeated, its server stays away past the
// action's deadline, and the journal is opened again: the step in progress is undone with the ones
// before it, and none runs again (#850).
func TestRecoverUndoesWhatAStoppedAgentLeftInItsJournal(t *testing.T) {
	for _, retrySafe := range []bool{false, true} {
		t.Run(fmt.Sprintf("retry-safe-%t", retrySafe), func(t *testing.T) {
			dir := t.TempDir()
			store, err := Open(t.Context(), dir)
			if err != nil {
				t.Fatal(err)
			}
			var applied, undone []string
			step := func(name string, stop bool) Step {
				return Step{
					Name: name, RetrySafe: retrySafe,
					Apply: func(context.Context) (Outcome, error) {
						applied = append(applied, name)
						if stop {
							return Outcome{}, store.Close()
						}
						return Outcome{}, nil
					},
					Compensate: func(context.Context) error {
						undone = append(undone, name)
						return nil
					},
				}
			}
			plan := Plan{Version: "v1", Steps: []Step{step("network", false), step("create", true), step("start", false)}}
			if _, err := store.Execute(t.Context(), request(), plan, nil); err == nil {
				t.Fatal("the stopped agent recorded the end of its step")
			}
			if store, err = Open(t.Context(), dir); err != nil {
				t.Fatal(err)
			}
			defer store.Close() //nolint:errcheck // test cleanup
			if left, err := store.Unfinished(t.Context()); err != nil || len(left) != 1 || left[0].Step != "create" {
				t.Fatalf("the journal holds %+v, %v", left, err)
			}
			applied = nil
			op, err := store.Recover(t.Context(), request(), plan, nil)
			if !errors.Is(err, ErrOperationFailed) || op.State != Compensated {
				t.Fatalf("recovery ended in %v: %v", op.State, err)
			}
			if len(applied) != 0 || fmt.Sprint(undone) != "[create network]" {
				t.Fatalf("recovery applied %v and undid %v", applied, undone)
			}
			if left, err := store.Unfinished(t.Context()); err != nil || len(left) != 0 {
				t.Fatalf("still unfinished: %+v, %v", left, err)
			}
		})
	}
}

func TestRecoverCancelsAnOperationThatNeverStarted(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	ran := false
	plan := Plan{Version: "v1", Steps: []Step{{
		Name: "create", RetrySafe: true,
		Apply:      func(context.Context) (Outcome, error) { ran = true; return Outcome{}, nil },
		Compensate: func(context.Context) error { ran = true; return nil },
	}}}
	// Intent recorded, then the process stopped before any step.
	if _, err := store.Begin(t.Context(), func() Request { r := request(); r.PayloadHash = planHash(r.PayloadHash, plan); return r }()); err != nil {
		t.Fatal(err)
	}
	op, err := store.Recover(t.Context(), request(), plan, nil)
	if !errors.Is(err, ErrOperationFailed) || op.State != Cancelled || ran {
		t.Fatalf("an operation that never started was not cancelled cleanly: %v %v %v", op.State, err, ran)
	}
}

// ADR 0032, ADR 0038: a build and a copy each run in their own lane, so the server's other actions
// go on meanwhile, while two builds, or two copies, like two other actions, run one at a time.
func TestLanesRunSideBySideAndEachOneAtATime(t *testing.T) {
	for _, long := range []struct {
		lane Lane
		kind string
	}{{BuildLane, "build_image"}, {CopyLane, "dump_database"}, {HandoverLane, "upgrade_control_plane"}} {
		t.Run(long.kind, func(t *testing.T) { lanesRunSideBySide(t, long.lane, long.kind) })
	}
}

func lanesRunSideBySide(t *testing.T, long Lane, kind string) {
	t.Helper()
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	held := make(chan struct{})
	release := make(chan struct{})
	blocking := func(name string, lane Lane) Plan {
		return Plan{Version: "v1", Lane: lane, Steps: []Step{{Name: name, RetrySafe: true,
			Apply: func(context.Context) (Outcome, error) {
				held <- struct{}{}
				<-release
				return Outcome{}, nil
			},
			Compensate: func(context.Context) error { return nil },
		}}}
	}
	quick := func(lane Lane, ran *bool) Plan {
		return Plan{Version: "v1", Lane: lane, Steps: []Step{{Name: "quick", RetrySafe: true,
			Apply:      func(context.Context) (Outcome, error) { *ran = true; return Outcome{}, nil },
			Compensate: func(context.Context) error { return nil },
		}}}
	}
	operation := func(n int, kind string) Request {
		return Request{ID: fmt.Sprintf("0192f0c0-0000-7000-8000-%012d", n), Key: fmt.Sprintf("key-%d", n), Kind: kind, PayloadHash: request().PayloadHash}
	}
	done := make(chan error, 1)
	go func() {
		_, err := store.Execute(t.Context(), operation(1, kind), blocking("long", long), nil)
		done <- err
	}()
	<-held
	// While it runs, an action of every other lane runs to the end.
	bounded, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	for lane := range laneCount {
		var ran bool
		if lane == long {
			continue
		}
		if op, err := store.Execute(bounded, operation(10+int(lane), "create_container"), quick(lane, &ran), nil); err != nil || op.State != Succeeded || !ran {
			t.Fatalf("lane %d blocked by lane %d: %v %v", lane, long, op.State, err)
		}
	}
	// A second one waits for the first.
	waiting, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	var ranSecond bool
	if _, err := store.Execute(waiting, operation(3, kind), quick(long, &ranSecond), nil); err == nil || ranSecond {
		t.Fatalf("two of one lane ran at once: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if op, err := store.Execute(t.Context(), operation(4, kind), quick(long, &ranSecond), nil); err != nil || op.State != Succeeded || !ranSecond {
		t.Fatalf("the one after the first: %v %v", op.State, err)
	}
	// A lane this agent does not know is refused before anything is recorded.
	if _, err := store.Execute(t.Context(), operation(5, kind), Plan{Version: "v1", Lane: laneCount, Steps: quick(long, &ranSecond).Steps}, nil); err == nil {
		t.Fatal("an unknown lane was accepted")
	}
}

// A step that cannot run twice says why it was undone when the process stopped during it: the cause
// its plan gives, kept with the operation. One that failed keeps its own.
func TestAnInterruptedStepKeepsTheCauseOfItsPlan(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	compensated := 0
	plan := func(apply func(context.Context) (Outcome, error)) Plan {
		return Plan{Version: "v1", Lane: CopyLane, Steps: []Step{{Name: "dump", Interrupted: "copy_interrupted", Apply: apply, Compensate: func(context.Context) error { compensated++; return nil }}}}
	}
	ctx, stop := context.WithCancel(t.Context())
	if _, err := store.Execute(ctx, request(), plan(func(context.Context) (Outcome, error) { stop(); return Outcome{}, ctx.Err() }), nil); err == nil || compensated != 0 {
		t.Fatalf("the process stopped: %v, %d compensations", err, compensated)
	}
	again := plan(func(context.Context) (Outcome, error) { t.Error("ran twice"); return Outcome{}, nil })
	for range 2 { // the second finds what the first recorded
		if op, err := store.Execute(t.Context(), request(), again, nil); !errors.Is(err, ErrOperationFailed) || op.State != Compensated || op.Cause != "copy_interrupted" || compensated != 1 {
			t.Fatalf("%+v, %v, %d compensations", op, err, compensated)
		}
	}
	// Past its deadline, the journal cannot tell a process that stopped from a step that was still running
	// when the time was up: the deadline is the one thing it knows, and the dispatcher says it.
	overdue := request()
	overdue.ID, overdue.Key = "019d0000-0000-7000-8000-0000000000dd", "overdue"
	// The time is up once the step runs, and not before the operation is recorded on a busy machine.
	late, over := context.WithCancel(t.Context())
	if _, err := store.Execute(late, overdue, plan(func(ctx context.Context) (Outcome, error) { over(); return Outcome{}, ctx.Err() }), nil); err == nil {
		t.Fatal("a step outlived its deadline")
	}
	if op, err := store.Recover(t.Context(), overdue, again, nil); !errors.Is(err, ErrOperationFailed) || op.State != Compensated || op.Cause != "" || compensated != 2 {
		t.Fatalf("%+v, %v, %d compensations", op, err, compensated)
	}
	// A cause that is none, or that a step which simply runs again could never give, is a mistake.
	for _, step := range []Step{{Interrupted: "Not a code"}, {Interrupted: "copy_interrupted", RetrySafe: true}} {
		step.Name, step.Apply, step.Compensate = "dump", again.Steps[0].Apply, again.Steps[0].Compensate
		if _, err := store.Execute(t.Context(), request(), Plan{Version: "v2", Steps: []Step{step}}, nil); err == nil {
			t.Errorf("accepted %q", step.Interrupted)
		}
	}
}

// What a copy sent is kept with its operation, so that a replay answers it.
func TestACopysResultIsReplayed(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	want := Outcome{ResourceID: "db", Digest: "sha256:" + strings.Repeat("ab", 32), Size: 5 << 40, Parts: 10_000, Millis: 86_400_000}
	plan := Plan{Version: "v1", Lane: CopyLane, Steps: []Step{{Name: "dump", Apply: func(context.Context) (Outcome, error) { return want, nil }, Compensate: func(context.Context) error { return nil }}}}
	for range 2 {
		if op, err := store.Execute(t.Context(), request(), plan, nil); err != nil || op.Result != want {
			t.Fatalf("%+v, %v", op.Result, err)
		}
	}
}

// A removal of an image asks for the pulls that came after it: by when they were asked for, for that
// image alone, and only those that succeeded.
func TestPulledSinceReadsTheLaterPullsOfOneImage(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	image, other := "sha256:"+strings.Repeat("ab", 32), "sha256:"+strings.Repeat("cd", 32)
	id := func(n int) string { return fmt.Sprintf("0192f0c0-0000-7000-8000-%012d", n) }
	execute := func(n int, kind, digest string, failure error) {
		plan := Plan{Version: "v1", Steps: []Step{{Name: "pull", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { return Outcome{Digest: digest}, failure }, Compensate: func(context.Context) error { return nil }}}}
		if _, err := store.Execute(t.Context(), Request{ID: id(n), Key: fmt.Sprintf("key-%d", n), Kind: kind}, plan, nil); (err != nil) != (failure != nil) {
			t.Fatal(err)
		}
	}
	execute(5, "pull_image", image, nil)
	execute(6, "pull_image", other, errors.New("refused"))
	execute(7, "remove_image", image, nil)
	for _, want := range []struct {
		digest string
		after  int
		pulled bool
	}{{image, 4, true}, {image, 5, false}, {image, 6, false}, {other, 4, false}} {
		if pulled, err := store.PulledSince(t.Context(), want.digest, id(want.after)); err != nil || pulled != want.pulled {
			t.Errorf("%+v: %v, %v", want, pulled, err)
		}
	}
}

// What an action found is a short code, kept with its operation; nothing longer is.
func TestAnAnswerIsAShortCode(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	plan := func(answer string) Plan {
		return Plan{Version: "v1", Steps: []Step{{Name: "remove", Apply: func(context.Context) (Outcome, error) { return Outcome{Answer: answer}, nil }, Compensate: func(context.Context) error { return nil }}}}
	}
	for range 2 {
		if op, err := store.Execute(t.Context(), request(), plan("in_use"), nil); err != nil || op.Result.Answer != "in_use" {
			t.Fatalf("%+v, %v", op.Result, err)
		}
	}
	long := Request{ID: "0192f0c0-0000-7000-8000-000000000002", Key: "long", Kind: "remove_image"}
	if op, err := store.Execute(t.Context(), long, plan("a container named billing uses it"), nil); err == nil || op.Result.Answer != "" {
		t.Fatalf("kept a text: %+v, %v", op.Result, err)
	}
}

// An operation that nobody wants any more is undone at once, with a context that still works, and its
// step failed for no reason of its own. A process that stops leaves it for the next one, as before.
func TestAnOperationThatIsGivenUpIsUndone(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	var did []string
	plan := func(key string, during func()) (Request, Plan) {
		asked := request()
		asked.ID, asked.Key = asked.ID[:len(asked.ID)-1]+key, "given-up-"+key
		did = nil
		return asked, Plan{Version: "v1", Lane: CopyLane, Steps: []Step{
			{Name: "first", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { did = append(did, "first"); return Outcome{}, nil }, Compensate: func(context.Context) error { did = append(did, "undo first"); return nil }},
			{Name: "copy", Interrupted: "copy_interrupted", Apply: func(ctx context.Context) (Outcome, error) {
				did = append(did, "copy")
				during()
				<-ctx.Done()
				return Outcome{}, causedError{"copy_failed"}
			}, Compensate: func(ctx context.Context) error { did = append(did, "undo copy"); return ctx.Err() }},
		}}
	}
	undone := []string{"first", "copy", "undo copy", "undo first"}

	givenUp := make(chan struct{})
	asked, operation := plan("2", func() { close(givenUp) })
	operation.GivenUp = givenUp
	op, err := store.Execute(t.Context(), asked, operation, nil)
	if !errors.Is(err, ErrOperationFailed) || op.State != Compensated || op.Cause != "" || !slices.Equal(did, undone) {
		t.Fatalf("given up: %v for %q after %v, %v", op.State, op.Cause, did, err)
	}

	// The process stops first: the operation stays, also when it is given up meanwhile.
	ctx, crash := context.WithCancel(t.Context())
	givenUp = make(chan struct{})
	asked, operation = plan("3", crash)
	operation.GivenUp = givenUp
	if op, err = store.Execute(ctx, asked, operation, nil); err == nil || op.State != Running || !slices.Equal(did, undone[:2]) {
		t.Fatalf("stopped: %v after %v, %v", op.State, did, err)
	}
	// Given up while it waits for its turn, it is undone in that turn, and does nothing else before.
	close(givenUp)
	did = nil
	release := hold(t, store, CopyLane)
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		op, err = store.Execute(t.Context(), asked, operation, nil)
	}()
	select {
	case <-ended:
		t.Fatal("undone beside another copy")
	case <-time.After(50 * time.Millisecond):
	}
	// One that never began has nothing to undo, and waits for nobody.
	never, waits := plan("4", func() {})
	waits.GivenUp = givenUp
	if op, err := store.Execute(t.Context(), never, waits, nil); err == nil || op.ID != "" {
		t.Fatalf("given up before it began: %v, %v", op.State, err)
	}
	if _, err := store.Existing(t.Context(), never); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	release()
	<-ended
	if !errors.Is(err, ErrOperationFailed) || op.State != Compensated || !slices.Equal(did, []string{"undo copy", "undo first"}) {
		t.Fatalf("given up after a stop: %v after %v, %v", op.State, did, err)
	}
}

// hold takes the only place of a lane until the returned function is called.
func hold(t *testing.T, store *Store, lane Lane) func() {
	t.Helper()
	store.gates[lane] <- struct{}{}
	return func() { <-store.gates[lane] }
}

// A step that only waits (a drain, a health probe) leaves its lane while it runs: the server's
// other actions go on meanwhile, and the operation takes the lane again for what follows. Its
// steps that act still run one at a time with the others'.
func TestAWaitingStepLeavesItsLane(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	waiting, release := make(chan struct{}), make(chan struct{})
	var after bool
	draining := Plan{Version: "v1", Steps: []Step{
		{Name: "apply", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { return Outcome{}, nil }, Compensate: func(context.Context) error { return nil }},
		{Name: "drain", RetrySafe: true, Waits: true, Apply: func(context.Context) (Outcome, error) {
			waiting <- struct{}{}
			<-release
			return Outcome{}, nil
		}, Compensate: func(context.Context) error { return nil }},
		{Name: "after", RetrySafe: true, Apply: func(context.Context) (Outcome, error) { after = true; return Outcome{}, nil }, Compensate: func(context.Context) error { return nil }},
	}}
	operation := func(n int) Request {
		return Request{ID: fmt.Sprintf("0192f0c0-0000-7000-8000-%012d", n), Key: fmt.Sprintf("key-%d", n), Kind: "upsert_route", PayloadHash: request().PayloadHash}
	}
	done := make(chan error, 1)
	go func() {
		_, err := store.Execute(t.Context(), operation(1), draining, nil)
		done <- err
	}()
	<-waiting
	// While it drains, another action of the same lane runs to its end.
	bounded, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	var ran bool
	quick := Plan{Version: "v1", Steps: []Step{{Name: "quick", RetrySafe: true,
		Apply: func(context.Context) (Outcome, error) { ran = true; return Outcome{}, nil }, Compensate: func(context.Context) error { return nil }}}}
	if op, err := store.Execute(bounded, operation(2), quick, nil); err != nil || op.State != Succeeded || !ran {
		t.Fatalf("an action waited for a drain: %v %v", op.State, err)
	}
	// Once the drain is over, the step after it waits for the lane like any action.
	release2 := hold(t, store, DefaultLane)
	close(release)
	select {
	case err := <-done:
		t.Fatalf("the step after the drain ran without the lane: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if after {
		t.Fatal("the step after the drain ran without the lane")
	}
	release2()
	if err := <-done; err != nil || !after {
		t.Fatalf("the operation did not end: %v, after %v", err, after)
	}
	// Stopped while it waits for the lane again, it gives back nothing it does not hold: the
	// lane still serves the next action.
	waiting2, proceed := make(chan struct{}), make(chan struct{})
	stopping, cancel := context.WithCancel(t.Context())
	draining2 := Plan{Version: "v1", Steps: []Step{{Name: "drain", RetrySafe: true, Waits: true, Apply: func(context.Context) (Outcome, error) {
		waiting2 <- struct{}{}
		<-proceed
		return Outcome{}, nil
	}, Compensate: func(context.Context) error { return nil }}}}
	go func() {
		_, err := store.Execute(stopping, operation(3), draining2, nil)
		done <- err
	}()
	<-waiting2
	held := hold(t, store, DefaultLane)
	close(proceed)
	time.Sleep(50 * time.Millisecond) // it now waits for the lane again
	cancel()
	if err := <-done; err == nil {
		t.Fatal("an operation stopped while it waited for its lane reported success")
	}
	held()
	ran = false
	if op, err := store.Execute(bounded, operation(4), quick, nil); err != nil || op.State != Succeeded || !ran {
		t.Fatalf("the lane was lost: %v %v", op.State, err)
	}
}

// A second call of an operation whose step waits outside its lane does not advance it meanwhile:
// it waits for the first call and replays its outcome, while another operation of the lane runs.
func TestASecondCallOfAWaitingOperationReplaysIt(t *testing.T) {
	store, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	waiting, release := make(chan struct{}), make(chan struct{})
	waits := 0
	plan := Plan{Version: "v1", Steps: []Step{{Name: "drain", RetrySafe: true, Waits: true, Apply: func(context.Context) (Outcome, error) {
		waits++
		waiting <- struct{}{}
		<-release
		return Outcome{ResourceID: "route"}, nil
	}, Compensate: func(context.Context) error { return nil }}}}
	first := make(chan error, 1)
	go func() {
		_, err := store.Execute(t.Context(), request(), plan, nil)
		first <- err
	}()
	<-waiting
	second := make(chan Operation, 1)
	go func() {
		op, err := store.Execute(t.Context(), request(), plan, nil)
		if err != nil {
			t.Errorf("the second call: %v", err)
		}
		second <- op
	}()
	// Another operation of the lane is not held by either.
	other := Request{ID: "0192f0c0-0000-7000-8000-000000000099", Key: "other", Kind: "remove_route", PayloadHash: request().PayloadHash}
	quick := Plan{Version: "v1", Steps: []Step{{Name: "quick", RetrySafe: true,
		Apply: func(context.Context) (Outcome, error) { return Outcome{}, nil }, Compensate: func(context.Context) error { return nil }}}}
	bounded, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	if op, err := store.Execute(bounded, other, quick, nil); err != nil || op.State != Succeeded {
		t.Fatalf("another operation waited: %v %v", op.State, err)
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatalf("the first call ended in %v", err)
	}
	if op := <-second; op.State != Succeeded || op.Result.ResourceID != "route" || waits != 1 {
		t.Fatalf("the second call: %v %v, the step ran %d times", op.State, op.Result, waits)
	}
}
