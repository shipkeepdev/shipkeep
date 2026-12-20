package actions

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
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
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	dbContainer = "sk-db-billing-r1-0"
	dbID        = execContainer
)

// Obviously fake passwords, of the shape the control plane makes: 43 letters and digits.
var (
	dbPassword1 = "FakePasswordOne" + strings.Repeat("1", 28)
	dbPassword2 = "FakePasswordTwo" + strings.Repeat("2", 28)
)

// psqlRun is what one psql answers: its output by stream, then its exit code.
type psqlRun struct {
	stdout, stderr string
	code           int
	hang           bool
}

// fakeDatabase is a Docker whose containers hold databases: each exec answers the next of runs, and
// the last one again once they are spent.
type fakeDatabase struct {
	mu         sync.Mutex
	containers map[string]docker.Container
	runs       []psqlRun
	// tables are the answers to how many there are, the last one again and again.
	tables     []int
	configs    []docker.ExecConfig
	inputs     []string
	current    psqlRun
	failWrites bool
	// createErr, startErr and inspectErr fail their call.
	createErr, startErr, inspectErr error
	// sessions answer the scripts that list them, in order, when there are any left.
	sessions []string
	// stillRunning is how many inspections of an ended exec say that it runs.
	stillRunning int
}

func fakeEngineOf(runs ...psqlRun) *fakeDatabase {
	var container docker.Container
	container.ID, container.Name = dbID, "/"+dbContainer
	container.Config.Labels = map[string]string{docker.ManagedLabel: "true", DatabaseLabel: "postgresql"}
	container.State.Running, container.State.Status = true, "running"
	return &fakeDatabase{containers: map[string]docker.Container{dbContainer: container}, runs: runs, tables: []int{3}}
}

func (f *fakeDatabase) Container(_ context.Context, ref string) (docker.Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for name, container := range f.containers {
		if ref == name || ref == container.ID {
			return container, nil
		}
	}
	return docker.Container{}, docker.ErrNotFound
}

func (f *fakeDatabase) CreateExec(_ context.Context, ref string, config docker.ExecConfig) (docker.ExecInstance, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if ref != dbID {
		return docker.ExecInstance{}, docker.ErrNotFound
	}
	f.configs = append(f.configs, config)
	return docker.ExecInstance{ID: strings.Repeat("e", 64), TTY: config.TTY}, f.createErr
}

func (f *fakeDatabase) StartExec(ctx context.Context, _ docker.ExecInstance) (AttachedExec, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.startErr != nil {
		return nil, f.startErr
	}
	f.current = f.runs[min(len(f.configs), len(f.runs))-1]
	return &fakePsql{ctx: ctx, engine: f, run: f.current}, nil
}

func (f *fakeDatabase) ResizeExec(context.Context, string, uint32, uint32) error { return nil }

// ReadArchive and WriteArchive are for an engine that leaves a file, which none of these does.
func (f *fakeDatabase) ReadArchive(context.Context, string, string) (io.ReadCloser, error) {
	return nil, errors.New("nothing is read in these databases")
}

func (f *fakeDatabase) WriteArchive(context.Context, string, string, io.Reader) error {
	return errors.New("nothing is written in these databases")
}

func (f *fakeDatabase) InspectExec(context.Context, string) (docker.ExecState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.stillRunning > 0 {
		f.stillRunning--
		return docker.ExecState{Running: true}, nil
	}
	return docker.ExecState{Exited: true, ExitCode: f.current.code}, f.inspectErr
}

// fakePsql answers only once its standard input is closed, as psql ends its script there.
type fakePsql struct {
	ctx    context.Context
	engine *fakeDatabase
	run    psqlRun
	input  bytes.Buffer
	closed bool
	sent   int
}

func (p *fakePsql) Write(data []byte) (int, error) {
	if p.engine.failWrites {
		return 0, errors.New("write: broken pipe")
	}
	return p.input.Write(data)
}

func (p *fakePsql) CloseStdin() error {
	p.closed = true
	p.engine.mu.Lock()
	defer p.engine.mu.Unlock()
	p.engine.inputs = append(p.engine.inputs, p.input.String())
	if left := p.engine.sessions; len(left) > 0 && strings.Contains(p.input.String(), mysqlList) {
		p.run, p.engine.sessions = psqlRun{stdout: left[0]}, left[1:]
	}
	if strings.Contains(p.input.String(), "SELECT COUNT(*) FROM information_schema.tables") && p.run.code == 0 && strings.HasPrefix(p.run.stdout, "present\n") {
		p.run = psqlRun{stdout: fmt.Sprintf("present\n%d\ndone\n", p.engine.tables[0])}
		p.engine.tables = p.engine.tables[min(1, len(p.engine.tables)-1):]
	}
	// A database that is ready says so with the number of its tables, when that is what is asked.
	if strings.Contains(p.input.String(), " AS tables ") && p.run.code == 0 && (p.run == ready || strings.HasPrefix(p.run.stdout, "login ")) {
		p.run = psqlRun{stdout: fmt.Sprintf("tables %d\n", p.engine.tables[0])}
		p.engine.tables = p.engine.tables[min(1, len(p.engine.tables)-1):]
	}
	return nil
}

func (p *fakePsql) Next(int) (int, []byte, error) {
	if p.run.hang || !p.closed {
		<-p.ctx.Done()
		return 0, nil, p.ctx.Err()
	}
	p.sent++
	switch {
	case p.sent == 1 && p.run.stderr != "":
		return docker.Stderr, []byte(p.run.stderr), nil
	case p.sent <= 2 && p.run.stdout != "":
		p.sent = 2
		return docker.Stdout, []byte(p.run.stdout), nil
	default:
		return 0, nil, io.EOF
	}
}

func (p *fakePsql) Close() error { return nil }

func logins(pairs ...string) []*agentv1.DatabaseLogin {
	var set []*agentv1.DatabaseLogin
	for pair := range slices.Chunk(pairs, 2) {
		set = append(set, &agentv1.DatabaseLogin{Name: pair[0], Password: pair[1]})
	}
	return set
}

func configureDatabaseRequest(key string) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{
		ActionId: testID, IdempotencyKey: key, LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: dbContainer, Database: "app",
			Logins: logins("app", dbPassword1, "app_2", dbPassword2),
		}},
	}
}

// databaseDispatcher handles ConfigureDatabase with engine, quickly where a server would wait.
func databaseDispatcher(store Executor, engine *fakeDatabase) *Dispatcher {
	settings := &databaseSettings{engine: engine, timeout: 30 * time.Second, readiness: 20 * time.Second, poll: time.Millisecond, ending: time.Second}
	return &Dispatcher{Journal: store, Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{"configure_database": settings.handler()}}
}

func configure(t *testing.T, engine *fakeDatabase, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	out := &recorder{}
	databaseDispatcher(open(t), engine).Handle(context.Background(), req, out.send)
	return out.last(t)
}

var ready = psqlRun{stdout: "done\n"}

// askNothing runs the client with an empty script.
func askNothing(ctx context.Context, client databaseClient) error {
	return postgresAsk(ctx, client, nil)
}

// The client runs as the engine's own account, with arguments that never change, and gets the whole
// script on its standard input. The script is compared whole: it is what a superuser runs.
func TestConfigureDatabaseRunsTheFixedClientAndScript(t *testing.T) {
	engine := fakeEngineOf(ready)
	update := configure(t, engine, configureDatabaseRequest("db:1"))
	if !succeeded(update) || update.GetResult().GetContainerId() != dbID {
		t.Fatalf("update = %v", update)
	}
	want := docker.ExecConfig{User: "postgres", Argv: []string{
		"psql", "--no-psqlrc", "--no-password", "--quiet", "--no-align", "--tuples-only",
		"--set=ON_ERROR_STOP=1", "--set=VERBOSITY=sqlstate", "--file=-",
		"--dbname=host=/var/run/postgresql user=postgres dbname=postgres connect_timeout=5 application_name=shipkeep " +
			"options='-c role=none -c search_path=pg_catalog -c default_transaction_read_only=off -c client_min_messages=warning " +
			"-c lock_timeout=10s -c statement_timeout=30s " +
			"-c log_statement=none -c log_min_error_statement=panic -c log_min_duration_statement=-1'",
	}}
	if len(engine.configs) != 1 || !slices.Equal(engine.configs[0].Argv, want.Argv) || engine.configs[0].User != want.User || engine.configs[0].TTY {
		t.Fatalf("execs = %+v", engine.configs)
	}
	golden, err := os.ReadFile("testdata/configure-database-postgresql.sql")
	if err != nil {
		t.Fatal(err)
	}
	verifier := regexp.MustCompile(`SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=`)
	if found := verifier.FindAllString(engine.inputs[0], -1); len(found) != 2 || found[0] == found[1] {
		t.Fatalf("verifiers = %q", found)
	}
	if got := verifier.ReplaceAllString(engine.inputs[0], "<verifier>"); got != string(golden) {
		t.Fatalf("script:\n%s", got)
	}
}

// The password is nowhere the agent writes: not in an argument, the script, an update, an error or
// any file of its state directory, whatever the outcome. The verifiers are in the script alone.
func TestConfigureDatabaseWritesNoPassword(t *testing.T) {
	for name, run := range map[string]psqlRun{
		"succeeds": ready,
		"fails":    {stderr: "psql:<stdin>:12: ERROR:  " + dbPassword1 + "\n", stdout: dbPassword2, code: 3},
		"missing":  {stdout: "missing\n"},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			store, err := journal.Open(context.Background(), dir)
			if err != nil {
				t.Fatal(err)
			}
			engine := fakeEngineOf(run)
			out := &recorder{}
			databaseDispatcher(store, engine).Handle(context.Background(), configureDatabaseRequest("db:secret"), out.send)
			if len(out.updates) == 0 || len(engine.inputs) != 1 {
				t.Fatalf("%d updates, %d runs", len(out.updates), len(engine.inputs))
			}
			seen := map[string]string{"script": engine.inputs[0], "arguments": strings.Join(engine.configs[0].Argv, " ")}
			for _, update := range out.updates {
				seen["updates"] += update.String()
			}
			// Before the journal closes, with what its write-ahead log still holds, and after.
			readAll := func(when string) {
				entries, err := os.ReadDir(dir)
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range entries {
					data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
					if err != nil {
						t.Fatal(err)
					}
					seen[when+entry.Name()] = string(data)
				}
			}
			readAll("open ")
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			readAll("closed ")
			if !strings.Contains(seen["closed agent.sqlite"], "configure_database") {
				t.Fatal("the action is not in the journal read here")
			}
			for where, text := range seen {
				for _, password := range []string{dbPassword1, dbPassword2, base64.StdEncoding.EncodeToString([]byte(dbPassword1))} {
					if strings.Contains(text, password) {
						t.Errorf("a password in the %s", where)
					}
				}
				if where != "script" && strings.Contains(text, "SCRAM") {
					t.Errorf("a verifier in the %s", where)
				}
			}
		})
	}
	// Whatever is written of a request loses the fields marked debug_redact.
	req := configureDatabaseRequest("db:strip")
	statefile.Strip(req.ProtoReflect())
	if set := req.GetConfigureDatabase().GetLogins(); len(set) != 2 || set[0].GetName() != "app" || set[0].GetPassword() != "" || set[1].GetPassword() != "" {
		t.Fatalf("after redaction: %v", set)
	}
}

// maliciousNames and maliciousPasswords are refused for every engine, in every field that takes one.
var maliciousNames = map[string]string{
	"empty": "", "digit first": "1app", "underscore first": "_app", "upper case": "App", "hyphen": "my-app", "32 bytes": strings.Repeat("a", 32), "megabyte": strings.Repeat("a", 1<<20),
	"double quote": `app" SUPERUSER; --`, "single quote": "app' OR '1'='1", "statement": "app; DROP DATABASE app", "comment": "app--", "backslash": `app\`,
	"psql command": "app\n\\! id\n", "psql variable": ":app", "newline": "app\n", "carriage return": "app\r", "NUL": "app\x00", "space": "my app", "path": "../app",
	"connection string": "app host=attacker.example.com", "URL": "postgresql://attacker.example.com/app", "Cyrillic": "\u0430pp", "accent": "caf\u00e9", "combining mark": "app\u0301",
	"right-to-left": "app\u202e", "invalid UTF-8": "app\xff", "placeholder": "{database}",
	"an option": "--init-command=x", "backtick": "app`.* TO x; --", "wildcard": "app%", "shell": "$(id)",
}

var maliciousPasswords = map[string]string{
	"no password": "", "short password": dbPassword1[1:], "long password": dbPassword1 + "a", "megabyte password": strings.Repeat("a", 1<<20),
	"quote in password": "'" + dbPassword1[1:], "dollar in password": "$" + dbPassword1[1:], "backslash in password": `\` + dbPassword1[1:], "NUL in password": "\x00" + dbPassword1[1:],
	"newline after it": dbPassword1[1:] + "\n", "unicode password": strings.Repeat("\u00e9", 43), "full-width digits": "\uff11" + dbPassword1[1:],
}

func TestConfigureDatabaseRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.ConfigureDatabase
	cases := map[string]func(*action){
		"no engine":         func(a *action) { a.Engine = agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED },
		"no container":      func(a *action) { a.ContainerId = "" },
		"container prefix":  func(a *action) { a.ContainerId = dbID[:12] },
		"container path":    func(a *action) { a.ContainerId = "../" + dbContainer },
		"foreign container": func(a *action) { a.ContainerId = "postgres" },
		"no login":          func(a *action) { a.Logins = nil },
		"nil login":         func(a *action) { a.Logins = []*agentv1.DatabaseLogin{nil} },
		"three logins":      func(a *action) { a.Logins = logins("a", dbPassword1, "b", dbPassword1, "c", dbPassword1) },
		"a login twice":     func(a *action) { a.Logins = logins("app", dbPassword1, "app", dbPassword2) },
		"the owner's name":  func(a *action) { a.Logins[0].Name = "app_owner" },
		"the administrator": func(a *action) { a.Logins[0].Name = "postgres" },
		"a predefined role": func(a *action) { a.Logins[0].Name = "pg_execute_server_program" },
		"everyone":          func(a *action) { a.Logins[0].Name = "public" },
		"no role":           func(a *action) { a.Logins[0].Name = "none" },
		"engine's database": func(a *action) { a.Database = "postgres" },
		"template database": func(a *action) { a.Database = "template1" },
		"template0":         func(a *action) { a.Database = "template0" },
		"a pg_ database":    func(a *action) { a.Database = "pg_app" },
		"second password":   func(a *action) { a.Logins[1].Password = "short" },
		"second name":       func(a *action) { a.Logins[1].Name = `b"; DROP` },
	}
	for name, value := range maliciousNames {
		cases["database "+name] = func(a *action) { a.Database = value }
		cases["login "+name] = func(a *action) { a.Logins[0].Name = value }
	}
	for name, value := range maliciousPasswords {
		cases[name] = func(a *action) { a.Logins[0].Password = value }
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			engine := fakeEngineOf(ready)
			req := configureDatabaseRequest("db:bad")
			mutate(req.GetConfigureDatabase())
			if update := configure(t, engine, req); update.GetError() != errInvalid || len(engine.configs) != 0 {
				t.Fatalf("accepted: %v, %d execs", update, len(engine.configs))
			}
		})
	}
	// An engine this agent does not know yet is said to be unsupported: the server needs an upgrade.
	for _, other := range []agentv1.DatabaseEngine{agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB, 99} {
		engine, req := fakeEngineOf(ready), configureDatabaseRequest("db:engine")
		req.GetConfigureDatabase().Engine = other
		if update := configure(t, engine, req); update.GetError() != errUnsupported || len(engine.configs) != 0 {
			t.Fatalf("%v: %v", other, update)
		}
	}
	// Nor an action without its message, nor any on an agent that has no client for databases.
	req := configureDatabaseRequest("db:empty")
	req.Action = &agentv1.ActionRequest_ConfigureDatabase{}
	if update := configure(t, fakeEngineOf(ready), req); update.GetError() != errInvalid {
		t.Fatalf("an empty action: %v", update)
	}
}

// It acts on one kind of container: Shipkeep's own, created as a database of that engine, running.
func TestConfigureDatabaseTouchesOnlyARunningDatabaseOfItsEngine(t *testing.T) {
	for name, test := range map[string]struct {
		change func(*docker.Container)
		text   string
	}{
		"not Shipkeep's":     {func(c *docker.Container) { delete(c.Config.Labels, docker.ManagedLabel) }, errFailed},
		"an application":     {func(c *docker.Container) { delete(c.Config.Labels, DatabaseLabel) }, errFailed},
		"another engine":     {func(c *docker.Container) { c.Config.Labels[DatabaseLabel] = "mysql" }, errFailed},
		"stopped":            {func(c *docker.Container) { c.State.Running, c.State.Status = false, "exited" }, "the database does not accept connections"},
		"restarting":         {func(c *docker.Container) { c.State.Status = "restarting" }, "the database does not accept connections"},
		"paused":             {func(c *docker.Container) { c.State.Status = "paused" }, "the database does not accept connections"},
		"another's database": {func(c *docker.Container) { c.Config.Labels = map[string]string{DatabaseLabel: "postgresql"} }, errFailed},
	} {
		t.Run(name, func(t *testing.T) {
			engine := fakeEngineOf(ready)
			container := engine.containers[dbContainer]
			test.change(&container)
			engine.containers[dbContainer] = container
			if update := configure(t, engine, configureDatabaseRequest("db:other")); succeeded(update) || update.GetError() != test.text || len(engine.configs) != 0 {
				t.Fatalf("%v, %d execs", update, len(engine.configs))
			}
		})
	}
	engine := fakeEngineOf(ready)
	engine.containers = nil
	if update := configure(t, engine, configureDatabaseRequest("db:gone")); succeeded(update) || update.GetError() != errFailed || len(engine.configs) != 0 {
		t.Fatalf("a missing container: %v", update)
	}
}

// A database that is starting is waited for, a moment only: the server's other actions wait too.
func TestConfigureDatabaseWaitsForTheDatabase(t *testing.T) {
	refused := psqlRun{stderr: "psql: error: connection to server on socket failed\n", code: 2}
	starting := psqlRun{stdout: "starting\n"}
	engine := fakeEngineOf(refused, starting, refused, ready)
	if update := configure(t, engine, configureDatabaseRequest("db:wait")); !succeeded(update) || len(engine.configs) != 4 {
		t.Fatalf("%v after %d runs", update, len(engine.configs))
	}
	// How often it was asked in so short a time depends on the machine: that it is asked again is above.
	for name, run := range map[string]psqlRun{"refused": refused, "starting": starting} {
		engine := fakeEngineOf(run)
		settings := &databaseSettings{engine: engine, timeout: 30 * time.Second, readiness: 50 * time.Millisecond, poll: time.Millisecond, ending: time.Second}
		d := &Dispatcher{Journal: open(t), Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{"configure_database": settings.handler()}}
		out := &recorder{}
		d.Handle(context.Background(), configureDatabaseRequest("db:never"), out.send)
		update := out.last(t)
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the database does not accept connections" {
			t.Fatalf("%s: %v after %d runs", name, update, len(engine.configs))
		}
	}
	// The action's own end is heard while it waits.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	settings := &databaseSettings{engine: fakeEngineOf(refused), timeout: time.Minute, readiness: time.Minute, poll: time.Minute, ending: time.Second}
	if _, err := settings.ask(ctx, dbContainer, postgresEngine{}, askNothing); !errors.Is(err, context.Canceled) {
		t.Fatalf("waited past its end: %v", err)
	}
}

// Only the script's last word, with a clean exit, is a success.
func TestConfigureDatabaseBelievesOnlyACompleteScript(t *testing.T) {
	for name, test := range map[string]struct {
		run    psqlRun
		change func(*fakeDatabase)
		text   string
	}{
		"no such database":   {run: psqlRun{stdout: "missing\n"}, text: "the database does not exist in its container"},
		"failed statement":   {run: psqlRun{stderr: "psql:<stdin>:9: ERROR:  42501\n", code: 3}},
		"client not there":   {run: psqlRun{code: 127}},
		"cut script":         {run: psqlRun{}},
		"done, then failed":  {run: psqlRun{stdout: "done\n", code: 1}},
		"something else too": {run: psqlRun{stdout: "t\ndone\n"}},
		"endless output":     {run: psqlRun{stdout: strings.Repeat("a", maxDatabaseOutput+1)}},
		"endless errors":     {run: psqlRun{stderr: strings.Repeat("a", maxDatabaseOutput+1), stdout: "done\n"}},
		"no exec":            {run: ready, change: func(f *fakeDatabase) { f.createErr = errors.New("status 409") }},
		"no start":           {run: ready, change: func(f *fakeDatabase) { f.startErr = errors.New("status 500") }},
		"no exit code":       {run: ready, change: func(f *fakeDatabase) { f.inspectErr = errors.New("status 500") }},
	} {
		t.Run(name, func(t *testing.T) {
			engine := fakeEngineOf(test.run)
			if test.change != nil {
				test.change(engine)
			}
			if test.text == "" {
				test.text = errFailed
			}
			if update := configure(t, engine, configureDatabaseRequest("db:out")); succeeded(update) || update.GetError() != test.text || len(engine.configs) != 1 {
				t.Fatalf("%v after %d runs", update, len(engine.configs))
			}
		})
	}
	// psql may end before it read everything, when it cannot connect: its exit code says so.
	engine := fakeEngineOf(psqlRun{code: 2}, ready)
	engine.failWrites = true
	if update := configure(t, engine, configureDatabaseRequest("db:pipe")); !succeeded(update) || len(engine.configs) != 2 {
		t.Fatalf("%v after %d runs", update, len(engine.configs))
	}
	// Docker may still say that an exec runs, right after its output ended.
	engine = fakeEngineOf(ready)
	engine.stillRunning = 2
	if update := configure(t, engine, configureDatabaseRequest("db:lag")); !succeeded(update) {
		t.Fatalf("update = %v", update)
	}
	// One that never answers ends with the action's own bound, not with the journal's lane held.
	settings := &databaseSettings{engine: fakeEngineOf(psqlRun{hang: true}), timeout: 50 * time.Millisecond, readiness: time.Minute, poll: time.Millisecond, ending: time.Second}
	if _, err := settings.ask(context.Background(), dbContainer, postgresEngine{}, askNothing); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a client that never answers: %v", err)
	}
}

// Stopped in the middle, the action runs again from the start once the agent is back; repeated
// with its key, it answers what it answered.
func TestConfigureDatabaseRunsAgainAfterACrash(t *testing.T) {
	store := open(t)
	engine := fakeEngineOf(psqlRun{hang: true}, ready)
	d := databaseDispatcher(store, engine)
	ctx, crash := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.Handle(ctx, configureDatabaseRequest("db:crash"), (&recorder{}).send)
	}()
	for {
		engine.mu.Lock()
		started := len(engine.inputs) == 1
		engine.mu.Unlock()
		if started {
			break
		}
		time.Sleep(time.Millisecond)
	}
	crash()
	<-done
	for range 2 {
		out := &recorder{}
		d.Handle(context.Background(), configureDatabaseRequest("db:crash"), out.send)
		if update := out.last(t); !succeeded(update) || len(engine.configs) != 2 {
			t.Fatalf("%v after %d runs", update, len(engine.configs))
		}
	}
	// The same key with another password is another action.
	other := configureDatabaseRequest("db:crash")
	other.GetConfigureDatabase().Logins[0].Password = dbPassword2
	out := &recorder{}
	d.Handle(context.Background(), other, out.send)
	if update := out.last(t); update.GetError() != errConflict || len(engine.configs) != 2 {
		t.Fatalf("another password under the same key: %v", update)
	}
}

// RFC 7677's example: the verifier opens for the password's proof, and gives the server's answer.
func TestScramVerifierMatchesTheRFC(t *testing.T) {
	salt, _ := base64.StdEncoding.DecodeString("W22ZaJ0SNY7soEsUEjb6gQ==")
	verifier, err := scramVerifier("pencil", salt)
	if err != nil {
		t.Fatal(err)
	}
	rest, ok := strings.CutPrefix(verifier, "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$")
	stored64, server64, _ := strings.Cut(rest, ":")
	stored, errStored := base64.StdEncoding.DecodeString(stored64)
	server, errServer := base64.StdEncoding.DecodeString(server64)
	if !ok || errStored != nil || errServer != nil {
		t.Fatalf("verifier = %q", verifier)
	}
	const nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0"
	message := []byte("n=user,r=rOprNGfwEbeRWgbNEkqO,r=" + nonce + ",s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=" + nonce)
	sign := func(key []byte) []byte {
		mac := hmac.New(sha256.New, key)
		mac.Write(message)
		return mac.Sum(nil)
	}
	if got := base64.StdEncoding.EncodeToString(sign(server)); got != "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=" {
		t.Fatalf("server signature = %s", got)
	}
	key, _ := base64.StdEncoding.DecodeString("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=")
	for index, b := range sign(stored) {
		key[index] ^= b
	}
	if sum := sha256.Sum256(key); !bytes.Equal(sum[:], stored) {
		t.Fatal("the password's proof does not open the verifier")
	}
}

// ADR 0038: the engine a container was created with is the agent's to write down, from a typed
// field; no label of the control plane's says it, and no one-off task is a database.
func TestOnlyTheTypedFieldMarksADatabase(t *testing.T) {
	spec := validSpec()
	if _, config, err := containerConfig(spec, Workloads{}); err != nil || config.Labels[DatabaseLabel] != "" {
		t.Fatalf("an application is marked %q: %v", config.Labels[DatabaseLabel], err)
	}
	spec.DatabaseEngine = agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL
	engine := newFakeEngine()
	if update := create(t, engine, spec); !succeeded(update) || engine.created[0].Labels[DatabaseLabel] != "postgresql" {
		t.Fatalf("a database is not marked: %v", update)
	}
	task := newFakeEngine()
	if update := run(t, task, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Spec: spec}}}); update.GetError() != errInvalid || len(task.created) != 0 {
		t.Fatalf("a release task passes for a database: %v", update)
	}
	for name, mutate := range map[string]func(*agentv1.ContainerSpec){
		"forged label":   func(s *agentv1.ContainerSpec) { s.Labels[DatabaseLabel] = "postgresql" },
		"MongoDB":        func(s *agentv1.ContainerSpec) { s.DatabaseEngine = agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB },
		"unknown engine": func(s *agentv1.ContainerSpec) { s.DatabaseEngine = -1 },
	} {
		spec := validSpec()
		mutate(spec)
		if _, _, err := containerConfig(spec, Workloads{}); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// What is accepted can only fill the script's names and verifiers: the statements stay the same.
func FuzzConfigureDatabase(f *testing.F) {
	f.Add("app", "app", dbPassword1, "app_2", dbPassword2, dbContainer)
	f.Add("app", "app", dbPassword1, "", "", dbID)
	f.Add(`app"; DROP ROLE postgres; --`, "pg_monitor", "'", "app_owner", strings.Repeat("\u00e9", 43), "../x")
	f.Add("template1", "postgres", strings.Repeat("a", 42)+"\n", "app\\!", "{verifier}", "sk-db")
	plain, err := postgresScript("a", []databaseLogin{{name: "b"}, {name: "c"}})
	if err != nil {
		f.Fatal(err)
	}
	quoted := regexp.MustCompile(`"[^"\n]*"|'[^'\n]*'`)
	statements := strings.Count(quoted.ReplaceAllString(string(plain), "''"), "\n")
	f.Fuzz(func(t *testing.T, database, name1, password1, name2, password2, container string) {
		action := &agentv1.ConfigureDatabase{Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: container, Database: database, Logins: logins(name1, password1, name2, password2)}
		set, err := databaseLogins(postgresEngine{}, action.GetDatabase(), action.GetLogins())
		if err != nil {
			return
		}
		grammar := regexp.MustCompile(`^[a-z][a-z0-9_]{0,30}$`)
		for _, name := range []string{database, name1, name2} {
			if !grammar.MatchString(name) || strings.HasPrefix(name, "pg_") || name == "postgres" {
				t.Fatalf("accepted the name %q", name)
			}
		}
		if len(password1) != 43 || len(password2) != 43 || name1 == name2 || name1 == database+"_owner" || name2 == database+"_owner" {
			t.Fatalf("accepted %q and %q of %q", name1, name2, database)
		}
		script, err := postgresScript(database, set)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(script, []byte(password1)) || bytes.Contains(script, []byte(password2)) || bytes.ContainsAny(script, "{}") {
			t.Fatal("a password or a placeholder in the script")
		}
		if got := strings.Count(quoted.ReplaceAllString(string(script), "''"), "\n"); got != statements {
			t.Fatalf("%d lines, want %d", got, statements)
		}
	})
}
