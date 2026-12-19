package actions

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const dumpNonce = "fa4e0000000000000000000000000000000000000000000000000000000fa4e0"

// dumpRecipient is a hybrid key of age that nobody holds the identity of.
var dumpRecipient = func() string {
	data, err := os.ReadFile("testdata/backup-recipient.txt")
	if err != nil {
		panic(err)
	}
	return strings.TrimSpace(string(data))
}()

// dumpEngine is a database's container: psql answers asked, and pg_dump prints dump, then ends.
type dumpEngine struct {
	*fakeDatabase
	mu sync.Mutex
	// events are what the action did, in order.
	events []string
	dump   dumpRun
	asked  psqlRun
	// ending are the answers to the script that ends a dump's sessions, the last one again and again;
	// asked when there are none.
	ending []psqlRun
	// code is how the last psql ended.
	code int
}

// dumpRun is what one pg_dump does.
type dumpRun struct {
	chunks [][]byte
	stderr string
	code   int
	// cut ends the output with an error; unknown leaves the exit code out; endless never ends.
	cut, unknown, endless bool
	// during runs once the first chunk was read. A dump that lasts then prints nothing until it is stopped.
	during func()
	lasts  bool
}

func newDumpEngine(dump dumpRun) *dumpEngine {
	return &dumpEngine{fakeDatabase: fakeEngineOf(ready), dump: dump, asked: ready}
}

func (e *dumpEngine) note(event string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, event)
}

func (e *dumpEngine) seen() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.events)
}

func (e *dumpEngine) CreateExec(ctx context.Context, ref string, config docker.ExecConfig) (docker.ExecInstance, error) {
	instance, err := e.fakeDatabase.CreateExec(ctx, ref, config)
	if strings.HasSuffix(config.Argv[0], "dump") {
		instance.ID = strings.Repeat("d", 64)
	}
	return instance, err
}

func (e *dumpEngine) StartExec(ctx context.Context, instance docker.ExecInstance) (AttachedExec, error) {
	if instance.ID != strings.Repeat("d", 64) {
		e.note("psql")
		run := e.asked
		if len(e.ending) > 0 && slices.Contains(e.seen(), "pg_dump") {
			if run = e.ending[0]; len(e.ending) > 1 {
				e.ending = e.ending[1:]
			}
		}
		e.code = run.code
		return &fakePsql{ctx: ctx, engine: e.fakeDatabase, run: run}, nil
	}
	e.note("pg_dump")
	if e.startErr != nil {
		return nil, e.startErr
	}
	return &fakeDump{ctx: ctx, engine: e, run: e.dump}, nil
}

func (e *dumpEngine) InspectExec(_ context.Context, id string) (docker.ExecState, error) {
	if id != strings.Repeat("d", 64) {
		return docker.ExecState{Exited: true, ExitCode: e.code}, nil
	}
	switch {
	case e.inspectErr != nil:
		return docker.ExecState{}, e.inspectErr
	case e.dump.endless:
		return docker.ExecState{Running: true}, nil
	case e.dump.unknown:
		return docker.ExecState{}, nil
	}
	return docker.ExecState{Exited: true, ExitCode: e.dump.code}, nil
}

type fakeDump struct {
	ctx    context.Context
	engine *dumpEngine
	run    dumpRun
	read   int
	warned bool
}

func (d *fakeDump) Write([]byte) (int, error) { return 0, errors.New("a dump reads nothing") }
func (d *fakeDump) CloseStdin() error         { return nil }
func (d *fakeDump) Close() error              { d.engine.note("closed"); return nil }

func (d *fakeDump) Next(int) (int, []byte, error) {
	if err := d.ctx.Err(); err != nil {
		return 0, nil, err
	}
	if d.run.stderr != "" && !d.warned {
		d.warned = true
		return docker.Stderr, []byte(d.run.stderr), nil
	}
	if d.read == 1 && d.run.during != nil {
		d.run.during()
		if d.run.lasts {
			<-d.ctx.Done()
			return 0, nil, d.ctx.Err()
		}
	}
	if d.read < len(d.run.chunks) {
		d.read++
		return docker.Stdout, d.run.chunks[d.read-1], nil
	}
	if d.run.cut {
		return 0, nil, errors.New("docker exec: output ended inside a frame")
	}
	return 0, nil, io.EOF
}

// fakeArchiver keeps what a source writes, and whether it ended well.
type fakeArchiver struct {
	mu        sync.Mutex
	archive   bytes.Buffer
	jobs      []transfer.Job
	completed int
	// failAfter, when set, makes the storage fail once it has that many bytes.
	failAfter int
	failure   error
	// inside runs while the copy is under way.
	inside func()
}

func (a *fakeArchiver) Write(data []byte) (int, error) {
	if a.failure != nil && a.archive.Len() >= a.failAfter {
		return 0, a.failure
	}
	return a.archive.Write(data)
}

func (a *fakeArchiver) Upload(ctx context.Context, job transfer.Job, source transfer.Source) (transfer.Result, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.jobs = append(a.jobs, job)
	if a.inside != nil {
		a.inside()
	}
	if err := source(ctx, a); err != nil {
		return transfer.Result{}, err
	}
	a.completed++
	return transfer.Result{Size: int64(a.archive.Len()), SHA256: strings.Repeat("ab", 32), Parts: 2, Duration: 3 * time.Second}, nil
}

// Download is not this file's: restore_test.go has an archiver that gives one back.
func (a *fakeArchiver) Download(context.Context, transfer.Restore, transfer.Sink) (transfer.Result, error) {
	return transfer.Result{}, errors.New("a dump reads nothing back")
}

func dumpRequest(key string) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{
		ActionId: testID, IdempotencyKey: key, LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: dbContainer, Database: "app",
			S3Target: &agentv1.S3Target{
				EndpointHost: "s3.example.com", ObjectKey: "shipkeep/a.age", Recipient: dumpRecipient, PartSizeBytes: 16 << 20,
				FirstLine: "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-18 " + dumpNonce,
			},
		}},
	}
}

func dumpDispatcher(store Executor, engine DatabaseHost, archiver Archiver, locks *intentlock.Locks) *Dispatcher {
	return dumpDispatcherWithin(30*time.Second, store, engine, archiver, locks)
}

// dumpDispatcherWithin gives the end of a dump's sessions only that long.
func dumpDispatcherWithin(closing time.Duration, store Executor, engine DatabaseHost, archiver Archiver, locks *intentlock.Locks) *Dispatcher {
	settings := &databaseSettings{engine: engine, timeout: 30 * time.Second, readiness: 20 * time.Millisecond, poll: time.Millisecond, ending: 20 * time.Millisecond, closing: closing, archiver: archiver, locks: locks}
	return &Dispatcher{Journal: store, Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{"dump_database": settings.dumpHandler()}}
}

func dump(t *testing.T, engine DatabaseHost, archiver Archiver, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	out := &recorder{}
	dumpDispatcher(open(t), engine, archiver, &intentlock.Locks{}).Handle(context.Background(), req, out.send)
	return out.last(t)
}

var dumped = dumpRun{chunks: [][]byte{[]byte("PGDMP\x01\x00"), bytes.Repeat([]byte{0, 255, 10}, 40_000), []byte("end")}}

// The dump runs in the database's container as the administrator, with arguments that hold nothing
// but a validated name. What it prints is the archive, byte for byte, and its end is the action's.
func TestDumpDatabaseSendsWhatPgDumpPrints(t *testing.T) {
	dir := t.TempDir()
	store, err := journal.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	engine, archiver, locks := newDumpEngine(dumped), &fakeArchiver{}, &intentlock.Locks{}
	engine.dump.stderr = "pg_dump: warning: hostile words\n"
	archiver.inside = func() {
		if !locks.Copying(dbContainer) {
			t.Error("the database is not marked while it is dumped")
		}
	}
	d := dumpDispatcher(store, engine, archiver, locks)
	var texts string
	for range 2 {
		// The second delivery is a replay: it answers what the journal kept, and dumps nothing.
		out := &recorder{}
		d.Handle(context.Background(), dumpRequest("dump:1"), out.send)
		result := out.last(t).GetResult().GetTransfer()
		if !succeeded(out.last(t)) || result.GetSizeBytes() != uint64(archiver.archive.Len()) || result.GetSha256() != strings.Repeat("ab", 32) || result.GetParts() != 2 || result.Tables == nil || result.GetTables() != 3 || result.GetDuration().AsDuration() != 3*time.Second { //nolint:gosec // a length
			t.Fatalf("update = %v", out.last(t))
		}
		for _, update := range out.updates {
			texts += update.String()
		}
	}
	if !bytes.Equal(archiver.archive.Bytes(), slices.Concat(dumped.chunks...)) || archiver.completed != 1 || locks.Copying(dbContainer) {
		t.Fatalf("%d bytes archived %d times, still marked: %v", archiver.archive.Len(), archiver.completed, locks.Copying(dbContainer))
	}
	// Asked first whether the database answers, then dumped once, then counted again.
	if len(engine.configs) != 3 || engine.configs[0].Argv[0] != "psql" || engine.inputs[0] != postgresTables("app") || engine.inputs[1] != engine.inputs[0] {
		t.Fatalf("execs = %+v", engine.configs)
	}
	want := []string{
		"pg_dump", "--format=custom", "--no-owner", "--no-privileges", "--no-password", "--lock-wait-timeout=300000",
		"--dbname=host=/var/run/postgresql user=postgres dbname=app connect_timeout=5 application_name=shipkeep-dump-" + testID + " " +
			"options='-c role=none -c search_path=pg_catalog -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0 " +
			"-c log_statement=none -c log_min_error_statement=panic -c log_min_duration_statement=-1'",
	}
	if config := engine.configs[1]; !slices.Equal(config.Argv, want) || config.User != "postgres" || config.TTY {
		t.Fatalf("the dump runs %+v", config)
	}
	// The backup's random bytes are a secret until its restore: nowhere but in the archive's head.
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
	if err != nil || !bytes.Contains(journaled, []byte("dump_database")) {
		t.Fatalf("the journal: %v", err)
	}
	for where, text := range map[string]string{"journal": string(journaled), "updates": texts, "arguments": strings.Join(slices.Concat(engine.configs[0].Argv, engine.configs[1].Argv), " ")} {
		if strings.Contains(text, dumpNonce) || strings.Contains(text, "hostile") {
			t.Errorf("a secret, or the tool's words, in the %s", where)
		}
	}
}

// The plan runs beside the server's other actions, and is never run twice.
func TestDumpDatabaseHasItsOwnLane(t *testing.T) {
	plan, err := dumpDispatcher(nil, newDumpEngine(dumped), &fakeArchiver{}, nil).Handlers["dump_database"].Plan(dumpRequest("dump:plan"))
	if err != nil || plan.Lane != journal.CopyLane || len(plan.Steps) != 1 || plan.Steps[0].RetrySafe {
		t.Fatalf("plan = %+v, %v", plan, err)
	}
}

// Only a pg_dump that ended with 0, and whose whole output was read, makes an archive.
func TestDumpDatabaseNeverEndsAnIncompleteArchive(t *testing.T) {
	const failed = "the database's dump failed"
	for name, test := range map[string]struct {
		change func(*dumpRun)
		engine func(*dumpEngine)
		want   string
	}{
		"fails":                        {change: func(d *dumpRun) { d.code, d.stderr = 1, "pg_dump: error: relation \"secrets\"" }},
		"is killed":                    {change: func(d *dumpRun) { d.code = 137 }},
		"is not there":                 {change: func(d *dumpRun) { d.code, d.chunks = 127, nil }},
		"prints nothing":               {change: func(d *dumpRun) { d.chunks = nil }},
		"is cut off":                   {change: func(d *dumpRun) { d.cut = true }},
		"has no exit code":             {change: func(d *dumpRun) { d.unknown = true }},
		"closes its output and stays":  {change: func(d *dumpRun) { d.endless = true }},
		"ends, and Docker cannot tell": {engine: func(e *dumpEngine) { e.inspectErr = errors.New("status 404") }},
		"does not start":               {engine: func(e *dumpEngine) { e.startErr = errors.New("status 409") }},
	} {
		t.Run(name, func(t *testing.T) {
			run := dumped
			if test.change != nil {
				test.change(&run)
			}
			engine, archiver := newDumpEngine(run), &fakeArchiver{}
			if test.engine != nil {
				test.engine(engine)
			}
			update := dump(t, engine, archiver, dumpRequest("dump:cut"))
			if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != failed || archiver.completed != 0 {
				t.Fatalf("%v, completed %d times", update, archiver.completed)
			}
			// What is left of the dump in the database is ended, once its output was let go.
			events := engine.seen()
			if last := events[len(events)-1]; last != "psql" || test.engine == nil && events[len(events)-2] != "closed" {
				t.Fatalf("events = %v", events)
			}
			if script := engine.inputs[len(engine.inputs)-1]; script != postgresEndDump(testID) {
				t.Fatalf("after the failure:\n%s", script)
			}
		})
	}
	// Errors without end do not fill the agent's memory, nor stop a dump that goes well.
	run := dumped
	run.stderr = strings.Repeat("pg_dump: warning: x\n", 100_000)
	if update := dump(t, newDumpEngine(run), &fakeArchiver{}, dumpRequest("dump:loud")); !succeeded(update) {
		t.Fatalf("a dump with many warnings: %v", update)
	}
}

// What a dump holds is known only when no table came or went while it was taken. Not knowing it takes
// nothing from a backup that went well.
func TestDumpDatabaseCountsItsTables(t *testing.T) {
	engine := newDumpEngine(dumped)
	engine.tables = []int{3, 4}
	if update := dump(t, engine, &fakeArchiver{}, dumpRequest("dump:ddl")); !succeeded(update) || update.GetResult().GetTransfer().Tables != nil {
		t.Fatalf("a table was created meanwhile: %v", update)
	}
	engine = newDumpEngine(dumped)
	engine.ending = []psqlRun{{code: 2}}
	if update := dump(t, engine, &fakeArchiver{}, dumpRequest("dump:gone")); !succeeded(update) || update.GetResult().GetTransfer().Tables != nil {
		t.Fatalf("the database stopped once it was dumped: %v", update)
	}
	for answer, want := range map[string]uint32{"tables 0\n": 0, "tables 4294967295\n": 1<<32 - 1} {
		if count, err := postgresTablesAnswer(answer, 0); err != nil || count != want {
			t.Errorf("%q: %d, %v", answer, count, err)
		}
	}
	for _, answer := range []string{"", "done\n", "tables \n", "tables -1\n", "tables 4294967296\n", "tables 3\nmore\n", "tables 3 \n", "x tables 3\n"} {
		if count, err := postgresTablesAnswer(answer, 0); err == nil {
			t.Errorf("%q is %d tables", answer, count)
		}
	}
	if _, err := postgresTablesAnswer("tables 3\n", 3); err == nil {
		t.Error("a script that failed counted something")
	}
}

// A dump that failed is over once its sessions are: one that PostgreSQL did not end in time, or a client
// that had no connection, is asked again, and the action has not ended while nobody knows.
func TestDumpDatabaseWaitsForTheEndOfItsSessions(t *testing.T) {
	refused, still := psqlRun{code: 2, stderr: "FATAL: sorry, too many clients already"}, psqlRun{stdout: "waiting\n"}
	run := dumped
	run.code = 1
	engine := newDumpEngine(run)
	engine.ending = []psqlRun{refused, still, ready}
	if update := dump(t, engine, &fakeArchiver{}, dumpRequest("dump:stays")); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the database's dump failed" {
		t.Fatalf("update = %v", update)
	}
	if events := engine.seen(); !slices.Equal(events, []string{"psql", "pg_dump", "closed", "psql", "psql", "psql"}) {
		t.Fatalf("events = %v", events)
	}
	ending := func(answer psqlRun) *dumpEngine {
		engine := newDumpEngine(run)
		engine.ending = []psqlRun{answer}
		return engine
	}
	for name, engine := range map[string]DatabaseHost{
		"no connection":         ending(refused),
		"a session that stays":  ending(still),
		"a script that was cut": ending(psqlRun{}),
		"a failed statement":    ending(psqlRun{code: 3, stdout: "done\n"}),
		// Its processes are still there, sessions included.
		"a paused container": &changingEngine{dumpEngine: ending(ready), after: 3, status: "paused", running: true},
		// Docker takes the connection, and says nothing more.
		"a call without an answer": &silentEngine{dumpEngine: ending(ready)},
	} {
		out, asked := &recorder{}, time.Now()
		dumpDispatcherWithin(20*time.Millisecond, open(t), engine, &fakeArchiver{}, &intentlock.Locks{}).Handle(context.Background(), dumpRequest("dump:never"), out.send)
		// The action's own deadline is a minute away.
		if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATING || time.Since(asked) > 30*time.Second {
			t.Errorf("%s, after %v: %v", name, time.Since(asked), update)
		}
	}
	// One that stops meanwhile has no session left.
	stopping := &changingEngine{dumpEngine: ending(still), after: 5, status: "exited"}
	if update := dump(t, stopping, &fakeArchiver{}, dumpRequest("dump:stopping")); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED {
		t.Errorf("the container stops: %v", update)
	}
	// One that goes on after a pause is asked then.
	engine = ending(ready)
	resumed := &changingEngine{dumpEngine: engine, after: 3, status: "paused", running: true, looks: 5}
	if update := dump(t, resumed, &fakeArchiver{}, dumpRequest("dump:resumed")); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED {
		t.Errorf("the container goes on: %v", update)
	}
	if events := engine.seen(); !slices.Equal(events, []string{"psql", "pg_dump", "closed", "psql"}) {
		t.Errorf("after a pause: %v", events)
	}
}

// changingEngine is a database whose container has another state after that many events: for good, or
// until it was looked at that many times.
type changingEngine struct {
	*dumpEngine
	after   int
	status  string
	running bool
	looks   int
	looked  int
}

func (e *changingEngine) Container(ctx context.Context, ref string) (docker.Container, error) {
	container, err := e.dumpEngine.Container(ctx, ref)
	if len(e.seen()) >= e.after {
		if e.looked++; e.looks == 0 || e.looked <= e.looks {
			container.State.Running, container.State.Status = e.running, e.status
		}
	}
	return container, err
}

// silentEngine never answers the start of a client once the dump is over.
type silentEngine struct{ *dumpEngine }

func (e *silentEngine) StartExec(ctx context.Context, instance docker.ExecInstance) (AttachedExec, error) {
	if len(e.seen()) < 3 {
		return e.dumpEngine.StartExec(ctx, instance)
	}
	<-ctx.Done()
	return nil, ctx.Err()
}

// A storage that fails says so itself, and the dump it leaves behind is ended.
func TestDumpDatabaseSaysWhatTheStorageSaid(t *testing.T) {
	engine, archiver := newDumpEngine(dumped), &fakeArchiver{failAfter: 10, failure: transfer.ErrStorageFull}
	if update := dump(t, engine, archiver, dumpRequest("dump:full")); update.GetError() != "no space in the bucket" || archiver.completed != 0 {
		t.Fatalf("update = %v", update)
	}
	if events := engine.seen(); !slices.Equal(events, []string{"psql", "pg_dump", "closed", "psql"}) {
		t.Fatalf("events = %v", events)
	}
}

func TestDumpDatabaseNeedsARunningDatabaseOfItsEngine(t *testing.T) {
	const notReady = "the database does not accept connections"
	for name, test := range map[string]struct {
		change func(*docker.Container)
		asked  psqlRun
		want   string
	}{
		"an application":    {change: func(c *docker.Container) { delete(c.Config.Labels, DatabaseLabel) }, asked: ready, want: errFailed},
		"not Shipkeep's":    {change: func(c *docker.Container) { delete(c.Config.Labels, docker.ManagedLabel) }, asked: ready, want: errFailed},
		"stopped":           {change: func(c *docker.Container) { c.State.Running = false }, asked: ready, want: notReady},
		"still starting":    {asked: psqlRun{stdout: "starting\n"}, want: notReady},
		"answering nobody":  {asked: psqlRun{code: 2}, want: notReady},
		"without this name": {asked: psqlRun{stdout: "missing\n"}, want: "the database does not exist in its container"},
	} {
		t.Run(name, func(t *testing.T) {
			engine, archiver := newDumpEngine(dumped), &fakeArchiver{}
			engine.asked = test.asked
			if test.change != nil {
				container := engine.containers[dbContainer]
				test.change(&container)
				engine.containers[dbContainer] = container
			}
			// Nothing of a dump that never began is looked for, in an engine that may answer nobody.
			if update := dump(t, engine, archiver, dumpRequest("dump:state")); update.GetError() != test.want || len(archiver.jobs) != 0 || slices.Contains(engine.seen(), "pg_dump") || strings.Contains(strings.Join(engine.inputs, ""), "pg_terminate_backend") {
				t.Fatalf("%v, %v", update, engine.seen())
			}
		})
	}
	// One copy of a database at a time, whatever asks for it.
	locks := &intentlock.Locks{}
	done, err := locks.Copy(t.Context(), dbContainer)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	out := &recorder{}
	dumpDispatcher(open(t), newDumpEngine(dumped), &fakeArchiver{}, locks).Handle(context.Background(), dumpRequest("dump:twice"), out.send)
	if update := out.last(t); update.GetError() != "a backup or a restore of it is running" {
		t.Fatalf("update = %v", update)
	}
}

// A dump is one snapshot: an agent that stopped in the middle never takes it up again. It ends what
// the dump left in the database, and says why, so that the control plane starts another one.
func TestDumpDatabaseIsNotResumedAfterARestart(t *testing.T) {
	store := open(t)
	ctx, crash := context.WithCancel(context.Background())
	run := dumped
	run.during = crash
	first, archiver := newDumpEngine(run), &fakeArchiver{}
	dumpDispatcher(store, first, archiver, &intentlock.Locks{}).Handle(ctx, dumpRequest("dump:crash"), (&recorder{}).send)
	if archiver.completed != 0 || !slices.Equal(first.seen(), []string{"psql", "pg_dump", "closed"}) {
		t.Fatalf("stopped after %v", first.seen())
	}
	// Another process, the same journal: the control plane delivers the action again.
	second := newDumpEngine(dumped)
	out := &recorder{}
	dumpDispatcher(store, second, archiver, &intentlock.Locks{}).Handle(context.Background(), dumpRequest("dump:crash"), out.send)
	update := out.last(t)
	if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the agent stopped during the backup or the restore" ||
		archiver.completed != 0 || !slices.Equal(second.seen(), []string{"psql"}) || second.inputs[0] != postgresEndDump(testID) {
		t.Fatalf("%v after %v", update, second.seen())
	}
	// The container may be gone by then, or stopped: nothing is left to end.
	for name, change := range map[string]func(*dumpEngine){
		"gone": func(e *dumpEngine) { e.containers = nil },
		"stopped": func(e *dumpEngine) {
			container := e.containers[dbContainer]
			container.State.Running = false
			e.containers[dbContainer] = container
		},
	} {
		engine := newDumpEngine(dumped)
		change(engine)
		plan, err := dumpDispatcher(nil, engine, archiver, nil).Handlers["dump_database"].Plan(dumpRequest("dump:gone"))
		if err != nil {
			t.Fatal(err)
		}
		if err := plan.Steps[0].Compensate(t.Context()); err != nil || len(engine.seen()) != 0 {
			t.Errorf("%s: %v after %v", name, err, engine.seen())
		}
	}
}

func TestDumpDatabaseRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.DumpDatabase
	cases := map[string]func(*action){
		"no engine":           func(a *action) { a.Engine = agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED },
		"no container":        func(a *action) { a.ContainerId = "" },
		"container prefix":    func(a *action) { a.ContainerId = dbID[:12] },
		"container path":      func(a *action) { a.ContainerId = "../" + dbContainer },
		"no target":           func(a *action) { a.S3Target = nil },
		"a URL as the host":   func(a *action) { a.S3Target.EndpointHost = "https://attacker.example.com/" },
		"a key that climbs":   func(a *action) { a.S3Target.ObjectKey = "../../etc/passwd" },
		"an X25519 recipient": func(a *action) { a.S3Target.Recipient = "age1" + strings.Repeat("q", 58) },
		"an identity":         func(a *action) { a.S3Target.Identity = "AGE-SECRET-KEY-PQ-1QQ" },
		"a volume's first line": func(a *action) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "postgresql-18", "volume", 1)
		},
		"another engine's line": func(a *action) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "postgresql-18", "mysql-8.4", 1)
		},
		"two first lines":        func(a *action) { a.S3Target.FirstLine += "\nx" },
		"the engine's database":  func(a *action) { a.Database = "postgres" },
		"a template":             func(a *action) { a.Database = "template1" },
		"a pg_ name":             func(a *action) { a.Database = "pg_app" },
		"an option as the name":  func(a *action) { a.Database = "--file=/etc/passwd" },
		"a connection string":    func(a *action) { a.Database = "app host=attacker.example.com" },
		"a URL as the name":      func(a *action) { a.Database = "postgresql://attacker.example.com/app" },
		"a quote":                func(a *action) { a.Database = "app'" },
		"a shell's substitution": func(a *action) { a.Database = "$(id)" },
		"a line break":           func(a *action) { a.Database = "app\n" },
		"a NUL":                  func(a *action) { a.Database = "app\x00" },
		"a look-alike":           func(a *action) { a.Database = "\u0430pp" },
		"a megabyte":             func(a *action) { a.Database = strings.Repeat("a", 1<<20) },
		"no name":                func(a *action) { a.Database = "" },
	}
	for name, mutate := range cases {
		engine, req := newDumpEngine(dumped), dumpRequest("dump:bad")
		mutate(req.GetDumpDatabase())
		if update := dump(t, engine, &fakeArchiver{}, req); update.GetError() != errInvalid || len(engine.configs) != 0 {
			t.Errorf("%s: %v, %d execs", name, update, len(engine.configs))
		}
	}
	req := dumpRequest("dump:empty")
	req.Action = &agentv1.ActionRequest_DumpDatabase{}
	if update := dump(t, newDumpEngine(dumped), &fakeArchiver{}, req); update.GetError() != errInvalid {
		t.Errorf("an empty action: %v", update)
	}
	// An engine this agent cannot dump yet is said to be unsupported: the server needs an upgrade.
	for _, engine := range []agentv1.DatabaseEngine{agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB, 99} {
		req := dumpRequest("dump:engine")
		req.GetDumpDatabase().Engine = engine
		if update := dump(t, newDumpEngine(dumped), &fakeArchiver{}, req); update.GetError() != errUnsupported {
			t.Errorf("%v: %v", engine, update)
		}
	}
}

// What the agent says of a failure is a text the control plane knows, or it would show "unknown".
func TestTheControlPlaneKnowsEveryFailure(t *testing.T) {
	source, err := os.ReadFile("../../../apps/api/src/modules/fleet/domain/agent-action.ts")
	if err != nil {
		t.Fatal(err)
	}
	known := map[string]string{}
	for _, match := range regexp.MustCompile(`(?m)^  ['"](.+)['"]:\s+'([a-z_]+)',$`).FindAllStringSubmatch(string(source), -1) {
		known[match[1]] = match[2]
	}
	for cause, text := range failureTexts {
		if known[text] != cause {
			t.Errorf("%q says %q: the control plane reads %q", cause, text, known[text])
		}
	}
	for _, failure := range transfer.Failures {
		if failureTexts[failure.Cause()] != failure.Error() {
			t.Errorf("%s has no text", failure.Cause())
		}
	}
}
