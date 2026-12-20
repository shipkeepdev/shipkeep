package actions

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// The control plane tells a server to give up a backup that somebody cancelled (ADR 0038, section 6),
// and says it again until the action ends: the second time changes nothing.

// cancelled runs a copy, and fails the test when it is still there ten seconds later.
func cancelled(t *testing.T, d *Dispatcher, req *agentv1.ActionRequest) func() *agentv1.ActionUpdate {
	t.Helper()
	out, done := &recorder{}, make(chan struct{})
	go func() {
		defer close(done)
		d.Handle(context.Background(), req, out.send)
	}()
	return func() *agentv1.ActionUpdate {
		t.Helper()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("a cancelled copy did not stop")
		}
		return out.last(t)
	}
}

// finishedArchiver has the whole archive when after runs, before the action says so.
type finishedArchiver struct {
	fakeArchiver
	after func()
}

func (a *finishedArchiver) Upload(ctx context.Context, job transfer.Job, source transfer.Source) (transfer.Result, error) {
	result, err := a.fakeArchiver.Upload(ctx, job, source)
	a.after()
	return result, err
}

func TestACancelledDumpStops(t *testing.T) {
	var d *Dispatcher
	twice := func() {
		if first, again := d.Cancel(testID), d.Cancel(testID); !first || !again {
			t.Error("a dump that runs cannot be cancelled")
		}
	}
	t.Run("in the middle", func(t *testing.T) {
		run := dumped
		run.during, run.lasts = twice, true
		engine, archiver := newDumpEngine(run), &fakeArchiver{}
		d = dumpDispatcher(open(t), engine, archiver, &intentlock.Locks{})
		end := cancelled(t, d, dumpRequest("cancel:middle"))
		if update := end(); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || archiver.completed != 0 {
			t.Fatalf("%v, completed %d times", update, archiver.completed)
		}
		// Nothing of it goes on in the database.
		if !slices.Equal(engine.seen(), []string{"psql", "pg_dump", "closed", "psql"}) || !slices.Contains(engine.inputs, postgresEndDump(testID)) {
			t.Fatalf("after %v", engine.seen())
		}
	})
	t.Run("once the archive was sent", func(t *testing.T) {
		engine, archiver := newDumpEngine(dumped), &finishedArchiver{after: twice}
		d = dumpDispatcher(open(t), engine, archiver, &intentlock.Locks{})
		end := cancelled(t, d, dumpRequest("cancel:sent"))
		// Whichever it says, the control plane forgets that archive: nobody completes it.
		if update := end(); !slices.Contains([]agentv1.OperationState{agentv1.OperationState_OPERATION_STATE_SUCCEEDED, agentv1.OperationState_OPERATION_STATE_COMPENSATED}, update.GetState()) {
			t.Fatal(update)
		}
	})
	t.Run("before it began", func(t *testing.T) {
		// Another copy has the only place, and keeps it.
		run, reached, leave := dumped, make(chan struct{}), make(chan struct{})
		run.during = func() { close(reached); <-leave }
		store := open(t)
		d = dumpDispatcher(store, newDumpEngine(run), &fakeArchiver{}, &intentlock.Locks{})
		other := dumpRequest("cancel:other")
		other.ActionId = testID[:len(testID)-1] + "f"
		otherEnds := cancelled(t, d, other)
		<-reached
		engine := newDumpEngine(dumped)
		d = dumpDispatcher(store, engine, &fakeArchiver{}, &intentlock.Locks{})
		end := cancelled(t, d, dumpRequest("cancel:waiting"))
		for since := time.Now(); !d.Cancel(testID); time.Sleep(time.Millisecond) {
			if time.Since(since) > 10*time.Second {
				t.Fatal("the dump never came")
			}
		}
		if update := end(); update.GetState() == agentv1.OperationState_OPERATION_STATE_SUCCEEDED || len(engine.seen()) != 0 {
			t.Fatalf("%v after %v", update, engine.seen())
		}
		close(leave)
		if update := otherEnds(); !succeeded(update) {
			t.Fatalf("the other copy: %v", update)
		}
	})
}

// What a backup froze runs again as soon as it is cancelled, whatever the storage does.
func TestACancelledBackupUnpausesWhatItFroze(t *testing.T) {
	host, archiver := newFakeHost("./app.db"), &blockedArchiver{released: make(chan struct{})}
	locks := &intentlock.Locks{}
	d := volumeDispatcher(open(t), host, archiver, locks)
	end := cancelled(t, d, backupVolumeRequest("cancel:pause", true))
	for since := time.Now(); host.state(writerID) != "paused"; time.Sleep(time.Millisecond) {
		if time.Since(since) > 10*time.Second {
			t.Fatalf("not paused: %v", host.seen())
		}
	}
	if !d.Cancel(testID) {
		t.Fatal("a backup that runs cannot be cancelled")
	}
	d.Cancel(testID)
	if update := end(); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || host.state(writerID) != "running" || locks.Copying(writerName) {
		t.Fatalf("%v, the container is %s", update, host.state(writerID))
	}
	host.left(t)
}
