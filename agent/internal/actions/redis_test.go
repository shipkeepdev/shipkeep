package actions

import (
	"archive/tar"
	"bytes"
	"context"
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
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// Obviously fake, of the shape the control plane makes.
var dbAdministrator = "FakePasswordAdmin" + strings.Repeat("0", 26)

// fakeRedis is a container of Redis: its client, the few programs of its image the agent runs, and
// the files of its volume.
type fakeRedis struct {
	mu        sync.Mutex
	container docker.Container
	// said is what the agent did, in order: the arguments of each program, and what it read.
	said    []string
	configs []docker.ExecConfig
	files   map[string]string
	// logins are the lines of ACL LIST; keyspace, functions, indexes and clients what Redis holds.
	logins                                []string
	keyspace, functions, indexes, clients string
	run                                   string
	rewrites                              int
	// rewritten is how each rewrite ends, the last one again and again.
	rewritten []string
	free      string
	dump      dumpRun
	// answers are what the client prints instead, for a script that holds the key. One is used up
	// unless it is the last.
	answers map[string][]psqlRun
	// codes are how the programs end, by name.
	codes map[string]int
	// after runs once the agent asked for what it holds, by the same keys.
	after    map[string]func()
	archives []string
	// blind is a Docker that reads no file.
	blind bool
	// scripts are those of MongoDB's shell, and scripted what each kind prints before its last word.
	scripts  []string
	scripted map[string]string
}

// untouched are the logins of a Redis that was never configured: anybody inside is in.
var untouched = []string{"user default on nopass sanitize-payload ~* &* +@all"}

func newFakeRedis(logins ...string) *fakeRedis {
	redis := &fakeRedis{
		logins: logins, files: map[string]string{}, keyspace: "# Keyspace\r\n", functions: "[]", indexes: "[]", run: strings.Repeat("a", 40),
		rewritten: []string{"ok"}, free: "Avail\n1099511627776\n", answers: map[string][]psqlRun{}, codes: map[string]int{}, after: map[string]func(){},
		dump: dumpRun{chunks: [][]byte{[]byte("REDIS0012"), {0, 255, 10}}, stderr: "Transfer finished with success after 12 bytes\n"},
	}
	redis.container.ID, redis.container.Name = dbID, "/"+dbContainer
	redis.container.Config.Labels = map[string]string{docker.ManagedLabel: "true", DatabaseLabel: "redis"}
	redis.container.State.Running, redis.container.State.Status = true, "running"
	return redis
}

func configuredRedis() *fakeRedis {
	return newFakeRedis("user default off resetchannels -@all", "user app on #"+redisHash(secret.NewString(dbPassword1))+" ~* &* +@all", "user shipkeep on #"+redisHash(secret.NewString(dbAdministrator))+" ~* &* +@all")
}

func (f *fakeRedis) Container(_ context.Context, ref string) (docker.Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if ref != dbContainer && ref != f.container.ID {
		return docker.Container{}, docker.ErrNotFound
	}
	return f.container, nil
}

func (f *fakeRedis) CreateExec(_ context.Context, _ string, config docker.ExecConfig) (docker.ExecInstance, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configs = append(f.configs, config)
	return docker.ExecInstance{ID: fmt.Sprintf("%064x", len(f.configs)-1)}, nil
}

func (f *fakeRedis) StartExec(ctx context.Context, instance docker.ExecInstance) (AttachedExec, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var index int
	_, _ = fmt.Sscanf(instance.ID, "%x", &index)
	return &fakeProgram{ctx: ctx, redis: f, index: index, argv: f.configs[index].Argv, done: make(chan struct{})}, nil
}

func (f *fakeRedis) ResizeExec(context.Context, string, uint32, uint32) error { return nil }

func (f *fakeRedis) InspectExec(_ context.Context, id string) (docker.ExecState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var index int
	_, _ = fmt.Sscanf(id, "%x", &index)
	return docker.ExecState{Exited: true, ExitCode: f.codes["exec "+id]}, nil
}

// ReadArchive finds the files of the volume.
func (f *fakeRedis) ReadArchive(_ context.Context, _, path string) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.blind {
		return nil, errors.New("docker GET archive: status 500")
	}
	content, found := f.files[path]
	if !found {
		return nil, docker.ErrNotFound
	}
	return io.NopCloser(strings.NewReader(content)), nil
}

// WriteArchive notes the files of an archive, with their size and their mode.
func (f *fakeRedis) WriteArchive(_ context.Context, id, path string, archive io.Reader) error {
	files := tar.NewReader(archive)
	for {
		file, err := files.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		f.mu.Lock()
		f.archives = append(f.archives, fmt.Sprintf("%s %s/%s %d bytes %o", id[:4], path, file.Name, file.Size, file.Mode))
		f.mu.Unlock()
	}
}

func (f *fakeRedis) events() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.said)
}

// answer is what a program prints, and how it ends, once it read its input.
func (f *fakeRedis) answer(argv []string, input string) psqlRun {
	f.mu.Lock()
	var after func()
	defer func() {
		f.mu.Unlock()
		if after != nil {
			after()
		}
	}()
	said := strings.Join(argv, " ")
	if argv[0] == "redis-cli" {
		said = "redis-cli " + strings.Join(argv[10:], " ") + ": " + strings.ReplaceAll(strings.TrimSuffix(input, "\n"), "\n", "; ")
	}
	if argv[0] == "mongosh" {
		f.scripts = append(f.scripts, input)
		said = mongoSaid(input)
	}
	f.said = append(f.said, said)
	for key := range f.after {
		if strings.Contains(said, key) {
			after = f.after[key]
			delete(f.after, key)
		}
	}
	for key, runs := range f.answers {
		if strings.Contains(said, key) {
			f.answers[key] = runs[min(1, len(runs)-1):]
			return runs[0]
		}
	}
	switch argv[0] {
	case "redis-cli":
		return psqlRun{stdout: f.reply(input)}
	case "mongosh":
		return psqlRun{stdout: f.scripted[said] + "done\n"}
	case "mongorestore":
		f.files["restored"] = input
	case "install":
		f.files[argv[len(argv)-1]] = input
	case "mv":
		f.files[argv[3]] = f.files[argv[2]]
		delete(f.files, argv[2])
	case "rm":
		delete(f.files, argv[2])
	case "df":
		return psqlRun{stdout: f.free}
	}
	return psqlRun{code: f.codes[argv[0]]}
}

func (f *fakeRedis) reply(input string) string {
	var out strings.Builder
	inside := 0
	for line := range strings.Lines(input) {
		command := strings.TrimSuffix(line, "\n")
		switch {
		case command == "PING":
			out.WriteString("\"PONG\"\n")
		case command == "MULTI":
			out.WriteString("\"OK\"\n")
			inside = 1
		case command == "EXEC":
			out.WriteString("[" + strings.TrimSuffix(strings.Repeat("\"OK\",", inside-1), ",") + "]\n")
			inside = 0
		case inside > 0:
			out.WriteString("\"QUEUED\"\n")
			inside++
		case command == "ACL LIST":
			out.WriteString("[\"" + strings.Join(f.logins, `","`) + "\"]\n")
		case command == "FUNCTION LIST":
			out.WriteString(f.functions + "\n")
		case command == "FT._LIST":
			out.WriteString(f.indexes + "\n")
		case command == "INFO keyspace":
			out.WriteString(f.keyspace)
		case command == "CLIENT LIST":
			out.WriteString(f.clients)
		case strings.HasPrefix(command, "CLIENT KILL ID "):
			id := strings.TrimPrefix(command, "CLIENT KILL ID ")
			f.clients = regexp.MustCompile(`(?m)^id=`+id+` .*\n`).ReplaceAllString(f.clients, "")
			out.WriteString("1\n")
		case command == "DEBUG RELOAD NOSAVE":
			f.keyspace = "# Keyspace\r\ndb0:keys=7,expires=2,avg_ttl=12,subexpiry=0\r\ndb3:keys=1,expires=0,avg_ttl=0,subexpiry=0\r\n"
			out.WriteString("\"OK\"\n")
		case command == "BGREWRITEAOF":
			f.rewrites++
			out.WriteString("\"Background append only file rewriting started\"\n")
		case command == "INFO server persistence":
			status := f.rewritten[0]
			if f.rewrites > 0 {
				f.rewritten = f.rewritten[min(1, len(f.rewritten)-1):]
			}
			fmt.Fprintf(&out, "# Server\r\nrun_id:%s\r\n\r\n# Persistence\r\nloading:0\r\nrdb_bgsave_in_progress:0\r\naof_enabled:1\r\naof_rewrite_in_progress:0\r\naof_rewrite_scheduled:0\r\naof_last_bgrewrite_status:%s\r\naof_rewrites:%d\r\naof_last_write_status:ok\r\n", f.run, status, f.rewrites)
		default:
			out.WriteString("error:\"ERR unknown command\"\n")
		}
	}
	return out.String()
}

// fakeProgram answers once its input is closed.
type fakeProgram struct {
	ctx   context.Context
	redis *fakeRedis
	index int
	argv  []string
	mu    sync.Mutex
	input bytes.Buffer
	once  sync.Once
	done  chan struct{}
	run   psqlRun
	sent  int
}

func (p *fakeProgram) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.input.Write(data)
}

func (p *fakeProgram) CloseStdin() error {
	p.once.Do(func() {
		if slices.Contains(p.argv, "--rdb") || p.argv[0] == "mongodump" {
			dump := p.redis.dump
			p.redis.answer(p.argv, "")
			p.run = psqlRun{stdout: string(slices.Concat(dump.chunks...)), stderr: dump.stderr, code: dump.code}
		} else {
			p.run = p.redis.answer(p.argv, p.input.String())
		}
		p.redis.mu.Lock()
		p.redis.codes[fmt.Sprintf("exec %064x", p.index)] = p.run.code
		p.redis.mu.Unlock()
		close(p.done)
	})
	return nil
}

func (p *fakeProgram) Close() error { return p.CloseStdin() }

func (p *fakeProgram) Next(int) (int, []byte, error) {
	select {
	case <-p.done:
	case <-p.ctx.Done():
	}
	// An agent that stops reads nothing more, even of a program that has ended.
	if err := p.ctx.Err(); err != nil {
		return 0, nil, err
	}
	if p.run.hang {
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
	}
	return 0, nil, io.EOF
}

func configureRedisRequest(passwords ...string) *agentv1.ActionRequest {
	req := configureDatabaseRequest("db:redis")
	action := req.GetConfigureDatabase()
	action.Engine, action.Logins, action.AdministratorPassword = agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, nil, dbAdministrator
	for _, password := range passwords {
		action.Logins = append(action.Logins, &agentv1.DatabaseLogin{Name: "app", Password: password})
	}
	return req
}

func dumpRedisRequest() *agentv1.ActionRequest {
	req := dumpRequest("dump:redis")
	action := req.GetDumpDatabase()
	action.Engine, action.AdministratorPassword = agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, dbAdministrator
	action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", "redis-8.2", 1)
	return req
}

func restoreRedisRequest() *agentv1.ActionRequest {
	req := restoreRequest("restore:redis")
	action := req.GetRestoreDatabase()
	action.Engine, action.AdministratorPassword = agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, dbAdministrator
	action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", "redis-8.2", 1)
	return req
}

// redisDispatcher handles the three actions of redis, quickly where a server would wait.
func redisDispatcher(store Executor, redis *fakeRedis, archiver Archiver) *Dispatcher {
	settings := &databaseSettings{engine: redis, timeout: 30 * time.Second, readiness: 100 * time.Millisecond, poll: time.Millisecond, ending: time.Second, closing: time.Second, archiver: archiver, locks: &intentlock.Locks{}}
	return &Dispatcher{Journal: store, Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{
		"configure_database": settings.handler(), "dump_database": settings.dumpHandler(), "restore_database": settings.restoreHandler(),
	}}
}

func onRedis(t *testing.T, redis *fakeRedis, archiver Archiver, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	out := &recorder{}
	redisDispatcher(open(t), redis, archiver).Handle(context.Background(), req, out.send)
	return out.last(t)
}

// What the administrator runs is compared whole, with the file its logins are kept in.
func TestConfigureRedisRunsTheFixedProgramsAndCommands(t *testing.T) {
	first, second := redisHash(secret.NewString(dbPassword1)), redisHash(secret.NewString(dbPassword2))
	with := func(lines ...string) []string {
		return append([]string{"user default off resetchannels -@all", "user shipkeep on #" + redisHash(secret.NewString(dbAdministrator)) + " ~* &* +@all"}, lines...)
	}
	var text strings.Builder
	for _, scenario := range []struct {
		name      string
		passwords []string
		logins    []string
	}{
		{"a new database", []string{dbPassword1}, untouched},
		{"a rotation starts", []string{dbPassword2, dbPassword1}, with("user app on #" + first + " ~* &* +@all")},
		{"a rotation ends", []string{dbPassword2}, with("user app on #" + first + " #" + second + " ~* &* +@all")},
		{"a password leaked, and someone made a login", []string{dbPassword2}, with("user app on #"+first+" ~* &* +@all", `user x\"\n on nopass ~* +@all (~a +get)`)},
	} {
		redis := newFakeRedis(scenario.logins...)
		if update := onRedis(t, redis, nil, configureRedisRequest(scenario.passwords...)); !succeeded(update) || update.GetResult().GetContainerId() != dbID {
			t.Fatalf("%s: %v", scenario.name, update)
		}
		for _, config := range redis.configs {
			client := []string{"redis-cli", "-h", "127.0.0.1", "-p", "6379", "-t", "5", "--user", "shipkeep", "--no-auth-warning", "--json"}
			var env []string
			for _, one := range config.Env {
				env = append(env, one.Expose())
			}
			if config.User != "redis" || config.TTY || config.Argv[0] == "redis-cli" && (!slices.Equal(config.Argv, client) || !slices.Equal(env, []string{"REDISCLI_AUTH=" + dbAdministrator})) || config.Argv[0] != "redis-cli" && env != nil {
				t.Fatalf("it runs %+v", config)
			}
		}
		if len(redis.files) != 1 {
			t.Fatalf("%s leaves %v", scenario.name, redis.files)
		}
		text.WriteString("===== " + scenario.name + "\n" + strings.ReplaceAll(strings.Join(redis.events(), "\n"), "; ", "\n    ") + "\n----- /data/shipkeep.conf\n" + redis.files["/data/shipkeep.conf"])
	}
	got := strings.NewReplacer(first, "<hash of first>", second, "<hash of second>", redisHash(secret.NewString(dbAdministrator)), "<hash of administrator>").Replace(text.String())
	path := "testdata/configure-database-redis.txt"
	if *updateGolden {
		if err := os.WriteFile(path, []byte(got), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	golden, err := os.ReadFile(path)
	if err != nil || got != string(golden) {
		t.Errorf("not what %s says (%v):\n%s", path, err, got)
	}
}

// The passwords are in the environment of the client alone: not in an argument, a command, a file, an
// update or the agent's state, whatever the outcome.
func TestRedisHasNoPasswordInWhatItWrites(t *testing.T) {
	library := &fakeLibrary{pieces: backup}
	for name, test := range map[string]struct {
		redis *fakeRedis
		req   *agentv1.ActionRequest
		fails bool
	}{
		"configured": {configuredRedis(), configureRedisRequest(dbPassword2, dbPassword1), false},
		"refused": {func() *fakeRedis {
			redis := configuredRedis()
			redis.answers["MULTI"] = []psqlRun{{stdout: "\"PONG\"\nerror:\"ERR " + dbPassword1 + dbPassword2 + "\"\n", stderr: dbAdministrator}}
			return redis
		}(), configureRedisRequest(dbPassword2, dbPassword1), true},
		"dumped":   {configuredRedis(), dumpRedisRequest(), false},
		"restored": {configuredRedis(), restoreRedisRequest(), false},
	} {
		dir := t.TempDir()
		store, err := journal.Open(context.Background(), dir)
		if err != nil {
			t.Fatal(err)
		}
		var archiver Archiver = library
		if name == "dumped" {
			archiver = &fakeArchiver{}
		}
		out := &recorder{}
		redisDispatcher(store, test.redis, archiver).Handle(context.Background(), test.req, out.send)
		if succeeded(out.last(t)) == test.fails {
			t.Fatalf("%s: %v", name, out.last(t))
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
		journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
		if err != nil || !bytes.Contains(journaled, []byte("_database")) {
			t.Fatalf("the journal: %v", err)
		}
		seen := map[string]string{"journal": string(journaled), "programs": strings.Join(test.redis.events(), ""), "files": fmt.Sprint(test.redis.files), "configs": fmt.Sprintf("%+v", test.redis.configs)}
		for _, update := range out.updates {
			seen["updates"] += update.String()
		}
		for where, text := range seen {
			for _, password := range []string{dbPassword1, dbPassword2, dbAdministrator} {
				if strings.Contains(text, password) {
					t.Errorf("%s: a password in the %s", name, where)
				}
			}
		}
	}
}

var refusedByRedis = []string{"default", "shipkeep", "shipkeep_", "shipkeep_x"}

func TestRedisRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.ConfigureDatabase
	cases := map[string]func(*action){
		"container path":     func(a *action) { a.ContainerId = "../" + dbContainer },
		"no login":           func(a *action) { a.Logins = nil },
		"nil login":          func(a *action) { a.Logins = []*agentv1.DatabaseLogin{nil} },
		"three passwords":    func(a *action) { a.Logins = append(a.Logins, a.Logins[0]) },
		"two names":          func(a *action) { a.Logins[1].Name = "app_2" },
		"one password twice": func(a *action) { a.Logins[1].Password = a.Logins[0].Password },
	}
	for name, value := range maliciousNames {
		cases["database "+name] = func(a *action) { a.Database = value }
		cases["login "+name] = func(a *action) { a.Logins[0].Name, a.Logins[1].Name = value, value }
	}
	for _, name := range refusedByRedis {
		cases["the login "+name] = func(a *action) { a.Logins[0].Name, a.Logins[1].Name = name, name }
	}
	for name, value := range maliciousPasswords {
		cases["login's "+name] = func(a *action) { a.Logins[0].Password = value }
		cases["administrator's "+name] = func(a *action) { a.AdministratorPassword = value }
	}
	handlers := redisDispatcher(nil, nil, nil).Handlers
	for name, mutate := range cases {
		req := configureRedisRequest(dbPassword1, dbPassword2)
		mutate(req.GetConfigureDatabase())
		if _, err := handlers["configure_database"].Plan(req); !errors.Is(err, errInput) {
			t.Errorf("%s: accepted: %v", name, err)
		}
	}
	for name, value := range maliciousPasswords {
		dumps, restores := dumpRedisRequest(), restoreRedisRequest()
		dumps.GetDumpDatabase().AdministratorPassword, restores.GetRestoreDatabase().AdministratorPassword = value, value
		if _, err := handlers["dump_database"].Plan(dumps); !errors.Is(err, errInput) {
			t.Errorf("a dump with %s: %v", name, err)
		}
		if _, err := handlers["restore_database"].Plan(restores); !errors.Is(err, errInput) {
			t.Errorf("a restore with %s: %v", name, err)
		}
	}
	// A restore under the application's login, and a backup of another engine.
	for name, mutate := range map[string]func(*agentv1.RestoreDatabase){
		"a login": func(a *agentv1.RestoreDatabase) { a.Login = logins("app", dbPassword1)[0] },
		"a backup of PostgreSQL": func(a *agentv1.RestoreDatabase) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "redis-", "postgresql-", 1)
		},
	} {
		req := restoreRedisRequest()
		mutate(req.GetRestoreDatabase())
		if _, err := handlers["restore_database"].Plan(req); !errors.Is(err, errInput) {
			t.Errorf("a restore with %s: %v", name, err)
		}
	}
	// The engines whose administrator has no password take none.
	for _, engine := range []agentv1.DatabaseEngine{agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL, agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB} {
		req := configureRedisRequest(dbPassword1)
		req.GetConfigureDatabase().Engine = engine
		if _, err := handlers["configure_database"].Plan(req); !errors.Is(err, errInput) {
			t.Errorf("%v took an administrator's password: %v", engine, err)
		}
	}
}

// A server that starts is waited for, and what is no answer is a failure.
func TestRedisBelievesOnlyItsAnswers(t *testing.T) {
	pong := func(lines ...string) psqlRun { return psqlRun{stdout: "\"PONG\"\n" + strings.Join(lines, "\n") + "\n"} }
	loading := psqlRun{stdout: "error:\"LOADING Redis is loading the dataset in memory\"\nerror:\"LOADING\"\n"}
	busy := psqlRun{stdout: "error:\"BUSY Redis is busy running a script. You can only call SCRIPT KILL or SHUTDOWN NOSAVE.\"\n"}
	list := pong(`["user default on nopass ~* &* +@all"]`)
	for name, test := range map[string]struct {
		key  string
		runs []psqlRun
		code string
		want string
	}{
		"starts":                       {"ACL LIST", []psqlRun{{code: 1, stderr: "Could not connect to Redis"}, loading, busy, list}, "", ""},
		"never starts":                 {"ACL LIST", []psqlRun{{code: 1}}, "", "the database does not accept connections"},
		"refuses the administrator":    {"ACL LIST", []psqlRun{{stdout: "error:\"NOAUTH Authentication required.\"\nerror:\"NOAUTH\"\n"}}, "", "the database refuses its administrator's password"},
		"has no client":                {"ACL LIST", []psqlRun{{code: 127}}, "", errFailed},
		"answers nothing":              {"ACL LIST", []psqlRun{{}}, "", errFailed},
		"lists no login":               {"ACL LIST", []psqlRun{pong("[]")}, "", errFailed},
		"lists something else":         {"ACL LIST", []psqlRun{pong(`["user"]`)}, "", errFailed},
		"says too much":                {"ACL LIST", []psqlRun{pong(`["user default on nopass"]`, "1")}, "", errFailed},
		"is cut short":                 {"ACL LIST", []psqlRun{{stdout: list.stdout, code: 1}}, "", errFailed},
		"refuses a login":              {"MULTI", []psqlRun{pong(`"OK"`, `"QUEUED"`, `error:"ERR x"`, `"QUEUED"`, `error:"EXECABORT"`)}, "", errFailed},
		"refuses one inside":           {"MULTI", []psqlRun{pong(`"OK"`, `"QUEUED"`, `"QUEUED"`, `"QUEUED"`, `["OK",error:"ERR x","OK"]`)}, "", errFailed},
		"does less":                    {"MULTI", []psqlRun{pong(`"OK"`, `"QUEUED"`, `"QUEUED"`, `"QUEUED"`, `["OK","OK"]`)}, "", errFailed},
		"answers another thing inside": {"MULTI", []psqlRun{pong(`"OK"`, `"QUEUED"`, `"QUEUED"`, `"QUEUED"`, `["OK",null,"OK"]`)}, "", errFailed},
		"cannot write the file":        {"", nil, "install", errFailed},
		"cannot keep the file":         {"", nil, "sync", errFailed},
		"cannot replace the file":      {"", nil, "mv", errFailed},
	} {
		redis := newFakeRedis(untouched...)
		if test.runs != nil {
			redis.answers[test.key] = test.runs
		}
		redis.codes[test.code] = 1
		update := onRedis(t, redis, nil, configureRedisRequest(dbPassword1))
		if update.GetError() != test.want || succeeded(update) != (test.want == "") {
			t.Errorf("%s: %v", name, update)
		}
		// The running server never has logins its file lacks.
		if test.code != "" && slices.ContainsFunc(redis.events(), func(event string) bool { return strings.Contains(event, "MULTI") }) {
			t.Errorf("%s: the logins changed all the same", name)
		}
	}
}

func TestDumpRedisSendsWhatItsClientPrints(t *testing.T) {
	redis, archiver := configuredRedis(), &fakeArchiver{}
	redis.keyspace = "# Keyspace\r\ndb0:keys=5,expires=2,avg_ttl=1,subexpiry=0\r\ndb15:keys=1,expires=0,avg_ttl=0,subexpiry=0\r\n"
	update := onRedis(t, redis, archiver, dumpRedisRequest())
	if result := update.GetResult().GetTransfer(); !succeeded(update) || result.Tables == nil || result.GetTables() != 4 {
		t.Fatalf("update = %v", update)
	}
	if want := []string{"redis-cli --json: PING; INFO keyspace", "redis-cli --rdb -: ", "redis-cli --json: PING; INFO keyspace"}; !slices.Equal(redis.events(), want) {
		t.Fatalf("events = %q", redis.events())
	}
	if env := redis.configs[1].Env; redis.configs[1].User != "redis" || len(env) != 1 || env[0].Expose() != "REDISCLI_AUTH="+dbAdministrator || !bytes.Equal(archiver.archive.Bytes(), slices.Concat(redis.dump.chunks...)) {
		t.Fatalf("it ran %+v, and sent %q", redis.configs[1], archiver.archive.Bytes())
	}
	// A database at work: the two counts differ, and the backup has none.
	redis = configuredRedis()
	redis.after["--rdb"] = func() { redis.keyspace = "# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=1,subexpiry=0\r\n" }
	if update := onRedis(t, redis, &fakeArchiver{}, dumpRedisRequest()); !succeeded(update) || update.GetResult().GetTransfer().Tables != nil {
		t.Fatalf("update = %v", update)
	}
	for name, keyspace := range map[string]string{
		"nothing": "", "another section": "# Server\r\n", "no number": "# Keyspace\r\ndb0:keys=x,expires=0,avg_ttl=0\r\n", "more that expire than there are": "# Keyspace\r\ndb0:keys=1,expires=2,avg_ttl=0\r\n",
		"too long a number": "# Keyspace\r\ndb0:keys=99999999999999999999,expires=0,avg_ttl=0\r\n", "more than a count holds": "# Keyspace\r\ndb0:keys=4294967296,expires=0,avg_ttl=0\r\n",
	} {
		redis := configuredRedis()
		redis.keyspace = keyspace
		if update := onRedis(t, redis, &fakeArchiver{}, dumpRedisRequest()); update.GetError() != errFailed {
			t.Errorf("%s: %v", name, update)
		}
	}
}

// A dump that failed leaves no connection that reads for nobody. The applications keep theirs,
// whatever name they give it.
func TestDumpRedisEndsWithItsConnections(t *testing.T) {
	redis := configuredRedis()
	redis.dump.code, redis.dump.stderr = 1, "I/O Error reading RDB payload from socket\n"
	redis.clients = "id=3 addr=10.0.0.9:4242 laddr=10.0.0.2:6379 name=cmd=sync flags=N db=0 cmd=get user=app\n" +
		"id=4 addr=127.0.0.1:1 laddr=127.0.0.1:6379 name= flags=N db=0 cmd=client|list user=shipkeep\n" +
		"id=5 addr=127.0.0.1:2 laddr=127.0.0.1:6379 name= flags=S db=0 cmd=sync user=shipkeep\n" +
		"id=6 addr=127.0.0.1:3 laddr=127.0.0.1:6379 name= flags=N db=0 cmd=NULL user=default\n" +
		"id=7 addr=127.0.0.1:4 laddr=127.0.0.1:6379 name= flags=N db=0 cmd=replconf user=shipkeep\n" +
		"id=8 addr=10.0.0.9:4243 laddr=10.0.0.2:6379 name= flags=N db=0 cmd=auth user=app\n\n"
	update := onRedis(t, redis, &fakeArchiver{}, dumpRedisRequest())
	if update.GetError() != "the database's dump failed" {
		t.Fatalf("update = %v", update)
	}
	want := []string{"redis-cli --json: PING; INFO keyspace", "redis-cli --rdb -: ", "redis-cli --json: PING; CLIENT LIST", "redis-cli --json: PING; CLIENT KILL ID 5; CLIENT KILL ID 6; CLIENT KILL ID 7", "redis-cli --json: PING; CLIENT LIST"}
	if !slices.Equal(redis.events(), want) {
		t.Fatalf("events = %q", redis.events())
	}
	client := databaseClient{settings: &databaseSettings{engine: redis, poll: time.Nanosecond, ending: time.Second}, container: dbID, config: redisEngine{}.client()}
	for name, test := range map[string]struct {
		list, kill psqlRun
		passes     int
	}{
		"never ends":          {psqlRun{stdout: "\"PONG\"\nid=5 addr=127.0.0.1:2 flags=S cmd=sync\n"}, psqlRun{stdout: "\"PONG\"\n1\n"}, 2 * maxRedisPasses},
		"lists something":     {psqlRun{stdout: "\"PONG\"\nid=x cmd=sync\n"}, psqlRun{}, 1},
		"lists no command":    {psqlRun{stdout: "\"PONG\"\nid=5\n"}, psqlRun{}, 1},
		"does not answer":     {psqlRun{code: 1}, psqlRun{}, 1},
		"refuses to end them": {psqlRun{stdout: "\"PONG\"\nid=5 addr=127.0.0.1:2 flags=S cmd=sync\n"}, psqlRun{stdout: "\"PONG\"\nerror:\"ERR\"\n"}, 2},
	} {
		redis.said, redis.answers = nil, map[string][]psqlRun{"CLIENT LIST": {test.list}, "CLIENT KILL": {test.kill}}
		if err := (redisEngine{}).endDump(t.Context(), client, testID); err == nil || len(redis.events()) != test.passes {
			t.Errorf("%s: %v after %q", name, err, redis.events())
		}
	}
}

// The backup is in a file until Redis has written it down, and Redis reads it only once it is whole.
func TestRestoreRedisLoadsAVerifiedFileThenWritesItDown(t *testing.T) {
	redis, library := configuredRedis(), &fakeLibrary{pieces: backup}
	redis.rewritten = []string{"err", "ok"}
	redis.after["DEBUG RELOAD"] = func() {
		if redis.files[redisDump] != string(slices.Concat(backup...)) {
			t.Errorf("Redis reads %d bytes", len(redis.files[redisDump]))
		}
	}
	update := onRedis(t, redis, library, restoreRedisRequest())
	if result := update.GetResult().GetTransfer(); !succeeded(update) || result.GetTables() != 6 {
		t.Fatalf("update = %v", update)
	}
	const ask, state = "redis-cli --json: PING; ", "redis-cli --json: PING; INFO server persistence"
	empty := []string{ask + "FUNCTION LIST; FT._LIST", ask + "INFO keyspace"}
	want := slices.Concat([]string{ask + "ACL LIST"}, empty, []string{"df --block-size=1 --output=avail /data", "install -m 600 /dev/stdin /data/dump.rdb", state}, empty,
		[]string{ask + "DEBUG RELOAD NOSAVE", ask + "BGREWRITEAOF", state, ask + "BGREWRITEAOF", state, "rm -f /data/dump.rdb", ask + "INFO keyspace"})
	if !slices.Equal(redis.events(), want) || len(redis.files) != 0 {
		t.Fatalf("%v left after %s", redis.files, strings.Join(redis.events(), "\n"))
	}
}

func TestRestoreRedisNeedsRoomAndAnEmptyDatabase(t *testing.T) {
	const notEmpty, noRoom = "the database already holds something", "the server has no room to restore the backup"
	for name, test := range map[string]struct {
		change func(*fakeRedis)
		want   string
	}{
		"a key":             {func(f *fakeRedis) { f.keyspace = "# Keyspace\r\ndb9:keys=1,expires=1,avg_ttl=0,subexpiry=0\r\n" }, notEmpty},
		"a function":        {func(f *fakeRedis) { f.functions = `[{"library_name":"l"}]` }, notEmpty},
		"an index":          {func(f *fakeRedis) { f.indexes = `["i"]` }, notEmpty},
		"no login yet":      {func(f *fakeRedis) { f.logins = untouched }, "the database does not accept connections"},
		"a byte too little": {func(f *fakeRedis) { f.free = fmt.Sprintf("Avail\n%d\n", 2*4242+redisMargin-1) }, noRoom},
		"no number":         {func(f *fakeRedis) { f.free = "Avail\n-\n" }, errFailed},
		"something else":    {func(f *fakeRedis) { f.free = "12\n" }, errFailed},
		"no df":             {func(f *fakeRedis) { f.codes["df"], f.free = 1, "" }, errFailed},
	} {
		redis, library := configuredRedis(), &fakeLibrary{pieces: backup}
		test.change(redis)
		update := onRedis(t, redis, library, restoreRedisRequest())
		if update.GetError() != test.want || len(library.asked) != 0 || len(redis.files) != 0 || slices.ContainsFunc(redis.events(), func(event string) bool { return strings.Contains(event, "DEBUG") || strings.HasPrefix(event, "rm") }) {
			t.Errorf("%s: %v after %q", name, update, redis.events())
		}
	}
	redis := configuredRedis()
	redis.free = fmt.Sprintf("Avail\n%d\n", 2*4242+redisMargin)
	if update := onRedis(t, redis, &fakeLibrary{pieces: backup}, restoreRedisRequest()); !succeeded(update) {
		t.Errorf("just enough: %v", update)
	}
}

// Whatever ends a restore, the backup in clear goes, and the action never says that it succeeded.
func TestRestoreRedisLeavesNoBackupBehind(t *testing.T) {
	const failed = "the database's restore failed"
	for name, test := range map[string]struct {
		change  func(*fakeRedis, *fakeLibrary)
		want    string
		loads   int
		written string
	}{
		"the archive was changed": {func(_ *fakeRedis, l *fakeLibrary) { l.failure = transfer.Failures[len(transfer.Failures)-1] }, transfer.Failures[len(transfer.Failures)-1].Error(), 0, ""},
		"the file is not written": {func(f *fakeRedis, _ *fakeLibrary) { f.codes["install"] = 1 }, failed, 0, ""},
		"the disk is full": {func(f *fakeRedis, _ *fakeLibrary) {
			f.answers["install"] = []psqlRun{{stderr: "install: error writing '/data/dump.rdb': No space left on device\n", code: 1}}
		}, "no space left on the server", 0, ""},
		"it is no dump": {func(f *fakeRedis, _ *fakeLibrary) {
			f.answers["DEBUG"] = []psqlRun{{stdout: "\"PONG\"\nerror:\"ERR Error trying to load the RDB dump, check server logs.\"\n"}}
		}, failed, 1, ""},
		"Redis dies as it reads it": {func(f *fakeRedis, _ *fakeLibrary) {
			f.answers["DEBUG"] = []psqlRun{{stdout: "\"PONG\"\n", stderr: "Error: Server closed the connection\n", code: 1}}
		}, failed, 1, ""},
		"it is never written down": {func(f *fakeRedis, _ *fakeLibrary) { f.rewritten = []string{"err"} }, failed, 1, ""},
		"Redis restarts before it is written down": {func(f *fakeRedis, _ *fakeLibrary) {
			f.after["BGREWRITEAOF"] = func() { f.run = strings.Repeat("b", 40) }
		}, failed, 1, ""},
		"it takes more memory than there is": {func(f *fakeRedis, _ *fakeLibrary) {
			f.rewritten = []string{"err"}
			f.after["BGREWRITEAOF"] = func() { f.container.State.OOMKilled = true }
		}, "the database ran out of memory", 1, ""},
		"a key came in meanwhile": {func(f *fakeRedis, _ *fakeLibrary) {
			f.after["install"] = func() { f.keyspace = "# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0,subexpiry=0\r\n" }
		}, "the database already holds something", 0, ""},
		"it keeps no append-only file": {func(f *fakeRedis, _ *fakeLibrary) {
			f.answers["INFO server"] = []psqlRun{{stdout: "\"PONG\"\nrun_id:a\r\naof_enabled:0\r\n"}, {stdout: "\"PONG\"\nrun_id:a\r\naof_enabled:1\r\nloading:0\r\nrdb_bgsave_in_progress:0\r\naof_rewrite_in_progress:0\r\naof_rewrite_scheduled:0\r\n"}}
		}, failed, 0, ""},
		"the database stops": {func(f *fakeRedis, _ *fakeLibrary) {
			f.after["DEBUG RELOAD"] = func() { f.container.State.Running, f.container.State.Status = false, "exited" }
			f.answers["BGREWRITEAOF"] = []psqlRun{{code: 1}}
		}, failed, 1, dbID[:4] + " /data/dump.rdb 0 bytes 600"},
	} {
		redis, library := configuredRedis(), &fakeLibrary{pieces: backup}
		test.change(redis, library)
		update := onRedis(t, redis, library, restoreRedisRequest())
		loads := 0
		for _, event := range redis.events() {
			if strings.Contains(event, "DEBUG") {
				loads++
			}
		}
		_, left := redis.files[redisDump]
		if succeeded(update) || update.GetError() != test.want || loads != test.loads || strings.Join(redis.archives, "") != test.written || left != (test.written != "") {
			t.Errorf("%s: %v, loaded %d times, emptied %v, left %v", name, update, loads, redis.archives, left)
		}
	}
}

// An agent that stopped in the middle does not go on: what it left is removed when the action comes
// again, and the restore has failed even if Redis had read it.
func TestRestoreRedisIsNotResumedAfterARestart(t *testing.T) {
	for _, at := range []string{"install", "DEBUG RELOAD", "BGREWRITEAOF"} {
		store, redis := open(t), configuredRedis()
		ctx, crash := context.WithCancel(context.Background())
		redis.after[at] = crash
		redisDispatcher(store, redis, &fakeLibrary{pieces: backup}).Handle(ctx, restoreRedisRequest(), (&recorder{}).send)
		if _, left := redis.files[redisDump]; !left {
			t.Fatalf("%s: stopped after %q", at, redis.events())
		}
		redis.said = nil
		out := &recorder{}
		redisDispatcher(store, redis, &fakeLibrary{pieces: backup}).Handle(context.Background(), restoreRedisRequest(), out.send)
		want := []string{"rm -f /data/dump.rdb", "rm -f /data/dump.rdb", "redis-cli --json: PING; INFO server persistence"}
		if update := out.last(t); update.GetError() != "the agent stopped during the backup or the restore" || !slices.Equal(redis.events(), want) || len(redis.files) != 0 {
			t.Errorf("%s: %v after %q", at, update, redis.events())
		}
	}
}

// An agent that starts after a restore nobody will ask for again removes the backup it left, in a database
// that runs or not, and touches nothing else.
func TestAnAgentThatStartsRemovesTheBackupsThatAreLeft(t *testing.T) {
	const left = "REDIS0012 in clear"
	summary := func(labels map[string]string, state string) docker.ContainerSummary {
		return docker.ContainerSummary{ID: dbID, Names: []string{"/" + dbContainer}, Labels: labels, State: state}
	}
	managed := map[string]string{docker.ManagedLabel: "true", DatabaseLabel: "redis"}
	for name, test := range map[string]struct {
		container docker.ContainerSummary
		change    func(*fakeRedis)
		ran       []string
		written   int
		fails     bool
	}{
		"it runs":               {summary(managed, "running"), nil, []string{"rm -f /data/dump.rdb"}, 0, false},
		"it is stopped":         {summary(managed, "exited"), nil, nil, 1, false},
		"stopped, with nothing": {summary(managed, "exited"), func(f *fakeRedis) { delete(f.files, redisDump) }, nil, 0, false},
		"Docker does not look":  {summary(managed, "exited"), func(f *fakeRedis) { f.blind = true }, nil, 0, true},
		"it is not removed":     {summary(managed, "running"), func(f *fakeRedis) { f.codes["rm"] = 1; f.answers["rm"] = []psqlRun{{code: 1}} }, []string{"rm -f /data/dump.rdb"}, 0, true},
		"another engine":        {summary(map[string]string{docker.ManagedLabel: "true", DatabaseLabel: "mysql"}, "running"), nil, nil, 0, false},
		"somebody else's":       {summary(map[string]string{DatabaseLabel: "redis"}, "running"), nil, nil, 0, false},
		"an application":        {summary(map[string]string{docker.ManagedLabel: "true"}, "running"), nil, nil, 0, false},
	} {
		redis := configuredRedis()
		redis.files[redisDump] = left
		if test.change != nil {
			test.change(redis)
		}
		err := RemoveLeftBackups(t.Context(), redis, func(context.Context) ([]docker.ContainerSummary, error) {
			return []docker.ContainerSummary{test.container}, nil
		})
		if (err != nil) != test.fails || !slices.Equal(redis.events(), test.ran) || len(redis.archives) != test.written {
			t.Errorf("%s: %v, ran %q, emptied %v", name, err, redis.events(), redis.archives)
		}
	}
	if err := RemoveLeftBackups(t.Context(), nil, func(context.Context) ([]docker.ContainerSummary, error) { return nil, errors.New("status 500") }); err == nil {
		t.Error("a Docker that lists nothing is no error")
	}
}

// What is accepted can only fill a name and hashes: the commands and the file stay the same.
func FuzzConfigureRedis(f *testing.F) {
	f.Add("app", dbPassword1, dbPassword2, dbAdministrator, "x")
	f.Add("app on nopass", "'", "\n", "x\nFLUSHALL", "a\"\nFLUSHALL\n")
	f.Add("default", strings.Repeat("a", 42)+"\n", dbPassword2, dbAdministrator, "\\x00")
	hash := regexp.MustCompile(`#[0-9a-f]{64}`)
	run := func(login, first, second, administrator string) (string, bool) {
		known, err := knownEngine(agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, administrator)
		if err != nil {
			return "", false
		}
		set, err := databaseLogins(known, "app", logins(login, first, login, second))
		if err != nil {
			return "", false
		}
		redis := newFakeRedis(untouched...)
		settings := &databaseSettings{engine: redis, poll: time.Nanosecond, ending: time.Second}
		if err := known.configure(context.Background(), databaseClient{settings: settings, container: dbID, config: known.client()}, "app", set); err != nil {
			return err.Error(), true
		}
		text := strings.Join(redis.events(), "\n") + redis.files[redisUsers]
		return hash.ReplaceAllString(strings.ReplaceAll(text, " "+login+" ", " LOGIN "), "#"), true
	}
	plain, _ := run("a", dbPassword1, dbPassword2, dbAdministrator)
	quoted := regexp.MustCompile(`^"(?:\\x[0-9a-f]{2})*"$`)
	f.Fuzz(func(t *testing.T, login, first, second, administrator, intruder string) {
		if word := redisQuote(intruder); !quoted.MatchString(word) || len(word) != 2+4*len(intruder) {
			t.Fatalf("%q is written %s", intruder, word)
		}
		text, accepted := run(login, first, second, administrator)
		if !accepted {
			return
		}
		if !regexp.MustCompile(`^[a-z][a-z0-9_]{0,30}$`).MatchString(login) || slices.Contains(refusedByRedis, login) || len(first) != 43 || len(second) != 43 || len(administrator) != 43 {
			t.Fatalf("accepted %q", login)
		}
		if text != plain {
			t.Fatalf("other commands:\n%s", text)
		}
	})
}
