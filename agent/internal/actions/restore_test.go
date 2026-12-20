package actions

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// restoreIdentity is a hybrid identity of age made for this run.
var restoreIdentity = func() string {
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		panic(err)
	}
	return identity.String()
}()

// restoreEngine is a database's container: psql answers asked, and pg_restore reads its input.
type restoreEngine struct {
	*fakeDatabase
	asked psqlRun
	run   restoreRun
	// ending are the answers to the script that ends what a restore left, the last one again and again.
	ending []psqlRun
	// code is how the last psql ended.
	code int

	mu     sync.Mutex
	events []string
	input  bytes.Buffer
}

// restoreRun is what one pg_restore does.
type restoreRun struct {
	stderr string
	code   int
	// after ends it once it read that many bytes, when not 0; cut loses its connection then.
	after int
	cut   bool
	// endless never ends, and unknown leaves the exit code out.
	endless, unknown bool
}

func newRestoreEngine(run restoreRun) *restoreEngine {
	return &restoreEngine{fakeDatabase: fakeEngineOf(ready), run: run, asked: psqlRun{stdout: "login app\n"}, ending: []psqlRun{ready}}
}

func (e *restoreEngine) note(event string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, event)
}

func (e *restoreEngine) seen() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.events)
}

func (e *restoreEngine) CreateExec(ctx context.Context, ref string, config docker.ExecConfig) (docker.ExecInstance, error) {
	instance, err := e.fakeDatabase.CreateExec(ctx, ref, config)
	if config.Argv[0] == "pg_restore" || slices.Contains(config.Argv, "--skip-reconnect") {
		instance.ID = strings.Repeat("d", 64)
	}
	return instance, err
}

func (e *restoreEngine) StartExec(ctx context.Context, instance docker.ExecInstance) (AttachedExec, error) {
	if instance.ID != strings.Repeat("d", 64) {
		e.note("psql")
		e.code = e.asked.code
		return &restorePsql{fakePsql: &fakePsql{ctx: ctx, engine: e.fakeDatabase, run: e.asked}, engine: e}, nil
	}
	e.note("pg_restore")
	if e.startErr != nil {
		return nil, e.startErr
	}
	return &fakeRestore{engine: e, run: e.run, ended: make(chan struct{})}, nil
}

func (e *restoreEngine) InspectExec(_ context.Context, id string) (docker.ExecState, error) {
	switch {
	case id != strings.Repeat("d", 64):
		return docker.ExecState{Exited: true, ExitCode: e.code}, nil
	case e.run.endless:
		return docker.ExecState{Running: true}, nil
	case e.run.unknown:
		return docker.ExecState{}, nil
	}
	return docker.ExecState{Exited: true, ExitCode: e.run.code}, nil
}

// restorePsql answers the script that ends a restore apart from the one that comes before it.
type restorePsql struct {
	*fakePsql
	engine *restoreEngine
}

func (p *restorePsql) CloseStdin() error {
	if strings.Contains(p.input.String(), "pg_terminate_backend") {
		p.run = p.engine.ending[0]
		p.engine.code = p.run.code
		p.engine.ending = p.engine.ending[min(1, len(p.engine.ending)-1):]
	}
	return p.fakePsql.CloseStdin()
}

// fakeRestore ends once its input did, or when its run says so.
type fakeRestore struct {
	engine *restoreEngine
	run    restoreRun
	once   sync.Once
	ended  chan struct{}
	said   bool
}

func (r *fakeRestore) end() { r.once.Do(func() { close(r.ended) }) }

func (r *fakeRestore) Write(data []byte) (int, error) {
	select {
	case <-r.ended:
		return 0, errors.New("write: broken pipe")
	default:
	}
	r.engine.mu.Lock()
	defer r.engine.mu.Unlock()
	r.engine.input.Write(data)
	if r.run.after > 0 && r.engine.input.Len() >= r.run.after {
		r.end()
	}
	return len(data), nil
}

func (r *fakeRestore) CloseStdin() error { r.engine.note("input ended"); r.end(); return nil }
func (r *fakeRestore) Close() error      { r.engine.note("closed"); r.end(); return nil }

func (r *fakeRestore) Next(int) (int, []byte, error) {
	<-r.ended
	if r.run.stderr != "" && !r.said {
		r.said = true
		return docker.Stderr, []byte(r.run.stderr), nil
	}
	if r.run.cut {
		return 0, nil, errors.New("docker exec: output ended inside a frame")
	}
	return 0, nil, io.EOF
}

// fakeLibrary gives an archive back, piece by piece, then ends it or fails.
type fakeLibrary struct {
	fakeArchiver
	pieces  [][]byte
	failure error
	asked   []transfer.Restore
	// waits keeps the next piece until the archive is closed.
	waits  bool
	inside func()
}

func (l *fakeLibrary) Download(ctx context.Context, restore transfer.Restore, sink transfer.Sink) (transfer.Result, error) {
	l.asked = append(l.asked, restore)
	if l.inside != nil {
		l.inside()
	}
	archive := &fakeArchive{library: l, closed: make(chan struct{})}
	err := sink(ctx, archive)
	if archive.failed != nil {
		return transfer.Result{}, archive.failed
	}
	if err != nil {
		return transfer.Result{}, err
	}
	return transfer.Result{Size: 4242, SHA256: strings.Repeat("ab", 32), Parts: 2, Duration: 3 * time.Second}, nil
}

type fakeArchive struct {
	library *fakeLibrary
	given   int
	rest    []byte
	failed  error
	once    sync.Once
	closed  chan struct{}
}

func (a *fakeArchive) Read(p []byte) (int, error) {
	if len(a.rest) == 0 && a.given < len(a.library.pieces) {
		a.rest = a.library.pieces[a.given]
		a.given++
	}
	if len(a.rest) > 0 {
		n := copy(p, a.rest)
		a.rest = a.rest[n:]
		return n, nil
	}
	if a.library.waits {
		<-a.closed
		return 0, errors.New("the archive is closed")
	}
	if a.library.failure != nil {
		a.failed = a.library.failure
		return 0, a.failed
	}
	return 0, io.EOF
}

func (a *fakeArchive) Close() error { a.once.Do(func() { close(a.closed) }); return nil }

func restoreRequest(key string) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{
		ActionId: testID, IdempotencyKey: key, LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action: &agentv1.ActionRequest_RestoreDatabase{RestoreDatabase: &agentv1.RestoreDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: dbContainer, Database: "app", ExpectedSizeBytes: 4242, ExpectedSha256: strings.Repeat("ab", 32),
			S3Target: &agentv1.S3Target{
				EndpointHost: "s3.example.com", ObjectKey: "shipkeep/a.age", Identity: restoreIdentity, PartSizeBytes: 16 << 20,
				FirstLine: "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-18 " + dumpNonce,
			},
		}},
	}
}

func restoreDispatcher(store Executor, engine ExecEngine, archiver Archiver, locks *intentlock.Locks) *Dispatcher {
	return restoreDispatcherWithin(30*time.Second, store, engine, archiver, locks)
}

// restoreDispatcherWithin gives the end of a restore's session only that long.
func restoreDispatcherWithin(closing time.Duration, store Executor, engine ExecEngine, archiver Archiver, locks *intentlock.Locks) *Dispatcher {
	settings := &databaseSettings{engine: engine, timeout: 30 * time.Second, readiness: 20 * time.Millisecond, poll: time.Millisecond, ending: 20 * time.Millisecond, closing: closing, archiver: archiver, locks: locks}
	return &Dispatcher{Journal: store, Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{"restore_database": settings.restoreHandler()}}
}

func restore(t *testing.T, engine ExecEngine, archiver Archiver, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	out := &recorder{}
	restoreDispatcher(open(t), engine, archiver, &intentlock.Locks{}).Handle(context.Background(), req, out.send)
	return out.last(t)
}

var backup = [][]byte{[]byte("PGDMP\x01\x00"), bytes.Repeat([]byte{0, 255, 10}, 10_000), []byte("end")}

// The backup reaches pg_restore byte for byte, under the application's login, in arguments that hold
// nothing but validated names. Delivered again, the action answers and restores nothing.
func TestRestoreDatabaseGivesPgRestoreTheBackup(t *testing.T) {
	dir := t.TempDir()
	store, err := journal.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	engine, library, locks := newRestoreEngine(restoreRun{stderr: "pg_restore: warning: hostile words\n"}), &fakeLibrary{pieces: backup}, &intentlock.Locks{}
	library.inside = func() {
		if !locks.Copying(dbContainer) {
			t.Error("the database is not marked while it is restored")
		}
	}
	d := restoreDispatcher(store, engine, library, locks)
	var texts string
	for range 2 {
		out := &recorder{}
		d.Handle(context.Background(), restoreRequest("restore:1"), out.send)
		result := out.last(t).GetResult().GetTransfer()
		if !succeeded(out.last(t)) || result.GetSizeBytes() != 4242 || result.GetSha256() != strings.Repeat("ab", 32) || result.Tables == nil || result.GetTables() != 3 || result.GetDuration().AsDuration() != 3*time.Second {
			t.Fatalf("update = %v", out.last(t))
		}
		for _, update := range out.updates {
			texts += update.String()
		}
	}
	if !bytes.Equal(engine.input.Bytes(), slices.Concat(backup...)) || len(library.asked) != 1 || locks.Copying(dbContainer) {
		t.Fatalf("%d bytes given in %d restores, still marked: %v", engine.input.Len(), len(library.asked), locks.Copying(dbContainer))
	}
	if events := engine.seen(); !slices.Equal(events[:3], []string{"psql", "pg_restore", "input ended"}) || engine.inputs[0] != postgresEmpty("app") {
		t.Fatalf("events = %v", events)
	}
	want := []string{
		"pg_restore", "--format=custom", "--no-owner", "--no-privileges", "--no-password", "--exit-on-error", "--single-transaction",
		"--dbname=host=/var/run/postgresql user=app dbname=app connect_timeout=5 application_name=shipkeep-restore-" + testID + " " +
			"options='-c role=app_owner -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0'",
	}
	if len(engine.configs) != 3 || engine.inputs[1] != postgresTables("app") || !slices.Equal(engine.configs[1].Argv, want) || engine.configs[1].User != "postgres" || engine.configs[1].TTY {
		t.Fatalf("the restore runs %+v", engine.configs)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
	if err != nil || !bytes.Contains(journaled, []byte("restore_database")) {
		t.Fatalf("the journal: %v", err)
	}
	for where, text := range map[string]string{"journal": string(journaled), "updates": texts, "arguments": strings.Join(slices.Concat(engine.configs[0].Argv, engine.configs[1].Argv), " "), "script": engine.inputs[0]} {
		for _, secret := range []string{dumpNonce, restoreIdentity, "hostile"} {
			if strings.Contains(text, secret) {
				t.Errorf("a secret, or the tool's words, in the %s", where)
			}
		}
	}
}

func TestRestoreDatabaseHasItsOwnLane(t *testing.T) {
	plan, err := restoreDispatcher(nil, newRestoreEngine(restoreRun{}), &fakeLibrary{}, nil).Handlers["restore_database"].Plan(restoreRequest("restore:plan"))
	if err != nil || plan.Lane != journal.CopyLane || len(plan.Steps) != 1 || plan.Steps[0].RetrySafe || plan.Steps[0].Interrupted != causeCopyInterrupted {
		t.Fatalf("plan = %+v, %v", plan, err)
	}
}

// Only a pg_restore that took the whole backup and ended with 0 is a success. What it said chooses
// one fixed text, read from its own error and not from the statement it quotes.
func TestRestoreDatabaseSaysWhyItFailed(t *testing.T) {
	const (
		failed = "the database's restore failed"
		denied = "the backup holds what only the engine's administrator may create"
		quoted = "\nCommand was: COPY x TO PROGRAM 'permission denied'; -- No space left on device\n"
	)
	for name, test := range map[string]struct {
		run      restoreRun
		startErr error
		want     string
	}{
		"fails":                       {run: restoreRun{code: 1, stderr: "pg_restore: error: could not execute query: ERROR:  syntax error" + quoted}, want: failed},
		"fails before it read all":    {run: restoreRun{code: 1, after: 5, stderr: "pg_restore: error: could not execute query: ERROR:  division by zero" + quoted}, want: failed},
		"is denied":                   {run: restoreRun{code: 1, after: 5, stderr: "pg_restore: error: could not execute query: ERROR:  permission denied to create extension \"x\"\nHINT:  Must be superuser to create this extension.\n"}, want: denied},
		"needs a superuser":           {run: restoreRun{code: 1, stderr: "pg_restore: error: could not execute query: ERROR:  must be superuser to create a subscription" + quoted}, want: denied},
		"has no room":                 {run: restoreRun{code: 1, after: 5, stderr: "pg_restore: error: COPY failed for table \"x\": ERROR:  could not extend file \"base/1/2\": No space left on device\nHINT:  Check free disk space.\n"}, want: "no space left on the server"},
		"is killed":                   {run: restoreRun{code: 137, after: 5}, want: failed},
		"is not there":                {run: restoreRun{code: 127, after: 1}, want: failed},
		"loses its connection":        {run: restoreRun{cut: true}, want: failed},
		"has no exit code":            {run: restoreRun{unknown: true}, want: failed},
		"closes its output and stays": {run: restoreRun{endless: true}, want: failed},
		"does not start":              {startErr: errors.New("status 409"), want: failed},
		"says more than is kept":      {run: restoreRun{code: 1, stderr: strings.Repeat("pg_restore: warning: x\n", 10_000) + "pg_restore: error: ERROR:  permission denied\n"}, want: denied},
	} {
		t.Run(name, func(t *testing.T) {
			engine := newRestoreEngine(test.run)
			engine.startErr = test.startErr
			update := restore(t, engine, &fakeLibrary{pieces: backup}, restoreRequest("restore:fail"))
			if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != test.want {
				t.Fatalf("update = %v", update)
			}
			// Whatever is left of it in the engine is ended.
			if script := engine.inputs[len(engine.inputs)-1]; script != postgresEndRestore("app", testID) {
				t.Fatalf("after the failure:\n%s", script)
			}
		})
	}
	// One that ends while the next part is waited for ends the wait.
	engine := newRestoreEngine(restoreRun{code: 1, after: 5})
	if update := restore(t, engine, &fakeLibrary{pieces: backup, waits: true}, restoreRequest("restore:wait")); update.GetError() != failed {
		t.Fatalf("update = %v", update)
	}
}

// An engine killed at the memory limit of its container says nothing of the backup: only a kill that
// came during the restore, and that Docker may tell late, is one.
func TestRestoreDatabaseSaysWhenMemoryRanOut(t *testing.T) {
	const ran, failed = "the database ran out of memory", "the database's restore failed"
	for name, test := range map[string]struct {
		before bool
		// after says how many looks come before Docker knows.
		after     int
		restarted bool
		run       restoreRun
		want      string
	}{
		"killed":                {run: restoreRun{code: 1, after: 5}, want: ran},
		"known a moment later":  {run: restoreRun{code: 1, after: 5}, after: 2, want: ran},
		"never known":           {run: restoreRun{code: 1, after: 5}, after: 9, want: failed},
		"killed before":         {run: restoreRun{code: 1, after: 5}, before: true, want: failed},
		"started again since":   {run: restoreRun{code: 1, after: 5}, restarted: true, want: failed},
		"refused, and killed":   {run: restoreRun{code: 1, stderr: "pg_restore: error: ERROR:  permission denied\n"}, want: "the backup holds what only the engine's administrator may create"},
		"restored all the same": {run: restoreRun{}},
	} {
		t.Run(name, func(t *testing.T) {
			engine := &hungryEngine{restoreEngine: newRestoreEngine(test.run), after: test.after, restarted: test.restarted}
			container := engine.containers[dbContainer]
			container.State.OOMKilled = test.before
			engine.containers[dbContainer] = container
			if update := restore(t, engine, &fakeLibrary{pieces: backup}, restoreRequest("restore:memory")); update.GetError() != test.want {
				t.Fatalf("update = %v", update)
			}
		})
	}
}

// hungryEngine is killed for memory once its restore began.
type hungryEngine struct {
	*restoreEngine
	after     int
	restarted bool
}

func (e *hungryEngine) Container(ctx context.Context, ref string) (docker.Container, error) {
	container, err := e.restoreEngine.Container(ctx, ref)
	if slices.Contains(e.seen(), "pg_restore") {
		e.after--
		container.State.OOMKilled = container.State.OOMKilled || e.after < 0
		if e.restarted {
			container.State.StartedAt = "2026-12-19T21:00:00Z"
		}
	}
	return container, err
}

// A restore that failed has not ended while PostgreSQL may still hold its session, as a dump's.
func TestRestoreDatabaseWaitsForTheEndOfItsSession(t *testing.T) {
	still := psqlRun{stdout: "waiting\n"}
	engine := newRestoreEngine(restoreRun{code: 1})
	engine.ending = []psqlRun{{code: 2}, still, ready}
	if update := restore(t, engine, &fakeLibrary{pieces: backup}, restoreRequest("restore:stays")); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED {
		t.Errorf("%v after %v", update, engine.seen())
	}
	engine = newRestoreEngine(restoreRun{code: 1})
	engine.ending = []psqlRun{still}
	out := &recorder{}
	restoreDispatcherWithin(20*time.Millisecond, open(t), engine, &fakeLibrary{pieces: backup}, &intentlock.Locks{}).Handle(context.Background(), restoreRequest("restore:never"), out.send)
	if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATING {
		t.Errorf("%v after %v", update, engine.seen())
	}
}

// An archive that fails names itself, and pg_restore never sees a clean end of its input.
func TestRestoreDatabaseNeverEndsABrokenBackup(t *testing.T) {
	for _, failure := range []transfer.Error{transfer.ErrArchiveDamaged, transfer.ErrArchiveReplaced, transfer.ErrStorageUnreachable} {
		engine := newRestoreEngine(restoreRun{code: 1, stderr: "pg_restore: error: could not read from input file: end of file\n"})
		update := restore(t, engine, &fakeLibrary{pieces: backup[:2], failure: failure}, restoreRequest("restore:cut"))
		if update.GetError() != failure.Error() || slices.Contains(engine.seen(), "input ended") {
			t.Fatalf("%v after %v", update, engine.seen())
		}
	}
}

func TestRestoreDatabaseNeedsAnEmptyDatabaseOfItsEngine(t *testing.T) {
	const notReady = "the database does not accept connections"
	for name, test := range map[string]struct {
		change func(*docker.Container)
		asked  psqlRun
		want   string
	}{
		"an application":         {change: func(c *docker.Container) { delete(c.Config.Labels, DatabaseLabel) }, want: errFailed},
		"not Shipkeep's":         {change: func(c *docker.Container) { delete(c.Config.Labels, docker.ManagedLabel) }, want: errFailed},
		"stopped":                {change: func(c *docker.Container) { c.State.Running = false }, want: notReady},
		"still starting":         {asked: psqlRun{stdout: "starting\n"}, want: notReady},
		"answering nobody":       {asked: psqlRun{code: 2}, want: notReady},
		"without this name":      {asked: psqlRun{stdout: "missing\n"}, want: "the database does not exist in its container"},
		"holding something":      {asked: psqlRun{stdout: "holding\n"}, want: "the database already holds something"},
		"without a login":        {asked: psqlRun{stdout: "closed\n"}, want: notReady},
		"the administrator":      {asked: psqlRun{stdout: "login postgres\n"}, want: errFailed},
		"the owner's role":       {asked: psqlRun{stdout: "login app_owner\n"}, want: errFailed},
		"a hostile login":        {asked: psqlRun{stdout: "login app host=attacker.example.com\n"}, want: errFailed},
		"a login, then an error": {asked: psqlRun{stdout: "login app\n", code: 3}, want: errFailed},
		"another answer":         {asked: psqlRun{stdout: "done\n"}, want: errFailed},
		"no answer":              {asked: psqlRun{}, want: errFailed},
	} {
		t.Run(name, func(t *testing.T) {
			engine, library := newRestoreEngine(restoreRun{}), &fakeLibrary{pieces: backup}
			engine.asked = test.asked
			if test.change != nil {
				container := engine.containers[dbContainer]
				test.change(&container)
				engine.containers[dbContainer] = container
			}
			req := restoreRequest("restore:state")
			// No token opens what holds something.
			req.GetRestoreDatabase().ConfirmationToken = wellformed
			if update := restore(t, engine, library, req); update.GetError() != test.want || len(library.asked) != 0 || slices.Contains(engine.seen(), "pg_restore") {
				t.Fatalf("%v, %v", update, engine.seen())
			}
			// What follows a refusal only ends the sessions of a database that holds nothing.
			for _, script := range engine.inputs[min(1, len(engine.inputs)):] {
				if script != postgresEndRestore("app", testID) && script != postgresEmpty("app") {
					t.Fatalf("after the refusal:\n%s", script)
				}
			}
		})
	}
	locks := &intentlock.Locks{}
	done, err := locks.Copy(t.Context(), dbContainer)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	out := &recorder{}
	restoreDispatcher(open(t), newRestoreEngine(restoreRun{}), &fakeLibrary{}, locks).Handle(context.Background(), restoreRequest("restore:twice"), out.send)
	if update := out.last(t); update.GetError() != "a backup or a restore of it is running" {
		t.Fatalf("update = %v", update)
	}
}

// What an agent that stopped in the middle left is not known: it never goes on, nor starts again.
func TestRestoreDatabaseIsNotResumedAfterARestart(t *testing.T) {
	store := open(t)
	ctx, crash := context.WithCancel(context.Background())
	first, library := newRestoreEngine(restoreRun{code: 1}), &fakeLibrary{pieces: backup}
	library.inside = crash
	restoreDispatcher(store, first, library, &intentlock.Locks{}).Handle(ctx, restoreRequest("restore:crash"), (&recorder{}).send)
	second := newRestoreEngine(restoreRun{})
	out := &recorder{}
	restoreDispatcher(store, second, library, &intentlock.Locks{}).Handle(context.Background(), restoreRequest("restore:crash"), out.send)
	update := out.last(t)
	if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the agent stopped during the backup or the restore" ||
		len(library.asked) != 1 || !slices.Equal(second.seen(), []string{"psql"}) || second.inputs[0] != postgresEndRestore("app", testID) {
		t.Fatalf("%v after %v", update, second.seen())
	}
}

func TestRestoreDatabaseRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.RestoreDatabase
	cases := map[string]func(*action){
		"no engine":          func(a *action) { a.Engine = agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED },
		"no container":       func(a *action) { a.ContainerId = "" },
		"container path":     func(a *action) { a.ContainerId = "../" + dbContainer },
		"no target":          func(a *action) { a.S3Target = nil },
		"a URL as the host":  func(a *action) { a.S3Target.EndpointHost = "https://attacker.example.com/" },
		"a key that climbs":  func(a *action) { a.S3Target.ObjectKey = "../../etc/passwd" },
		"no identity":        func(a *action) { a.S3Target.Identity = "" },
		"an X25519 identity": func(a *action) { a.S3Target.Identity = "AGE-SECRET-KEY-1" + strings.Repeat("Q", 58) },
		"a recipient":        func(a *action) { a.S3Target.Recipient = dumpRecipient },
		"a volume's first line": func(a *action) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "postgresql-18", "volume", 1)
		},
		"another engine's line": func(a *action) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "postgresql-18", "mysql-8.4", 1)
		},
		"two first lines":       func(a *action) { a.S3Target.FirstLine += "\nx" },
		"no size":               func(a *action) { a.ExpectedSizeBytes = 0 },
		"an endless size":       func(a *action) { a.ExpectedSizeBytes = ^uint64(0) },
		"no sum":                func(a *action) { a.ExpectedSha256 = "" },
		"a sum that is none":    func(a *action) { a.ExpectedSha256 = strings.Repeat("zz", 32) },
		"the engine's database": func(a *action) { a.Database = "postgres" },
		"a template":            func(a *action) { a.Database = "template1" },
		"a pg_ name":            func(a *action) { a.Database = "pg_app" },
		"an option as the name": func(a *action) { a.Database = "--file=/etc/passwd" },
		"a connection string":   func(a *action) { a.Database = "app host=attacker.example.com" },
		"a quote":               func(a *action) { a.Database = "app'" },
		"SQL as the name":       func(a *action) { a.Database = `app"; DROP DATABASE x; --` },
		"a command of psql":     func(a *action) { a.Database = "app\n\\! id" },
		"a NUL":                 func(a *action) { a.Database = "app\x00" },
		"a look-alike":          func(a *action) { a.Database = "\u0430pp" },
		"a megabyte":            func(a *action) { a.Database = strings.Repeat("a", 1<<20) },
		"no name":               func(a *action) { a.Database = "" },
		// PostgreSQL's restore finds its login itself, and has no use for a password.
		"a login": func(a *action) { a.Login = logins("app", dbPassword1)[0] },
	}
	for name, mutate := range cases {
		engine, library, req := newRestoreEngine(restoreRun{}), &fakeLibrary{}, restoreRequest("restore:bad")
		mutate(req.GetRestoreDatabase())
		if update := restore(t, engine, library, req); update.GetError() != errInvalid || len(engine.configs)+len(library.asked) != 0 {
			t.Errorf("%s: %v, %d execs", name, update, len(engine.configs))
		}
	}
	req := restoreRequest("restore:empty")
	req.Action = &agentv1.ActionRequest_RestoreDatabase{}
	if update := restore(t, newRestoreEngine(restoreRun{}), &fakeLibrary{}, req); update.GetError() != errInvalid {
		t.Errorf("an empty action: %v", update)
	}
	for _, engine := range []agentv1.DatabaseEngine{agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB, agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, 99} {
		req := restoreRequest("restore:engine")
		req.GetRestoreDatabase().Engine = engine
		if update := restore(t, newRestoreEngine(restoreRun{}), &fakeLibrary{}, req); update.GetError() != errUnsupported {
			t.Errorf("%v: %v", engine, update)
		}
	}
}
