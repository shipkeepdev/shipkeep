package actions

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// mongoSaid names a script of MongoDB's shell by what it does.
func mongoSaid(script string) string {
	for _, known := range []struct{ holds, means string }{
		{"replSetInitiate", "configure"}, {"createRole", "lend"}, {"const running", "take back"},
		{"? 'holding' : 'empty'", "holds"}, {"getCollectionInfos", "tables"},
	} {
		if strings.Contains(script, known.holds) {
			return "mongosh " + known.means
		}
	}
	return "mongosh unknown"
}

func newFakeMongo() *fakeRedis {
	mongo := newFakeRedis()
	mongo.container.Config.Labels[DatabaseLabel] = "mongodb"
	mongo.scripted = map[string]string{"mongosh tables": "12\n", "mongosh holds": "empty\n"}
	mongo.dump = dumpRun{chunks: [][]byte{{0x6d, 0xe2, 0x99, 0x81}, {0, 255, 10}}, stderr: "2026-12-19T20:13:11.728+0000\t\tdumped 1 oplog entry\n"}
	return mongo
}

// ofMongo makes a request MongoDB's: no password of its administrator, and its own backups.
func ofMongo(req *agentv1.ActionRequest) *agentv1.ActionRequest {
	const engine = agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB
	if action := req.GetConfigureDatabase(); action != nil {
		action.Engine = engine
	}
	if action := req.GetDumpDatabase(); action != nil {
		action.Engine = engine
		action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", "mongodb-9.0", 1)
	}
	if action := req.GetRestoreDatabase(); action != nil {
		action.Engine = engine
		action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", "mongodb-9.0", 1)
	}
	return req
}

func configureMongoRequest(set ...string) *agentv1.ActionRequest {
	req := ofMongo(configureDatabaseRequest("db:mongo"))
	req.GetConfigureDatabase().Logins = logins(set...)
	return req
}

// The shell runs as the image's own account, with arguments that never change, and reads each script
// whole. They are kept in a file, to be read as they run.
func TestMongoRunsTheFixedProgramsAndScripts(t *testing.T) {
	said := strings.Builder{}
	for _, scenario := range []struct {
		name     string
		req      *agentv1.ActionRequest
		archiver Archiver
		programs []string
	}{
		{"a first login, or the only one left", configureMongoRequest("app", dbPassword1), nil, []string{"mongosh configure"}},
		{"a rotation", configureMongoRequest("app_2", dbPassword2, "app", dbPassword1), nil, []string{"mongosh configure"}},
		{"a dump", ofMongo(dumpRequest("dump:mongo")), &fakeArchiver{}, []string{
			"mongosh tables", "mongosh lend", "install -m 600 /dev/stdin /dev/shm/shipkeep.yaml",
			"mongodump --config=/dev/shm/shipkeep.yaml --host=127.0.0.1 --port=27017 --username=shipkeep_dump --authenticationDatabase=admin --archive --oplog",
			"mongosh take back", "rm -f /dev/shm/shipkeep.yaml", "mongosh tables",
		}},
		{"a restore", ofMongo(restoreRequest("restore:mongo")), &fakeLibrary{pieces: backup}, []string{
			"mongosh holds", "mongosh lend", "install -m 600 /dev/stdin /dev/shm/shipkeep.yaml",
			"mongorestore --config=/dev/shm/shipkeep.yaml --host=127.0.0.1 --port=27017 --username=shipkeep_restore --authenticationDatabase=admin --archive --oplogReplay --stopOnError --bypassDocumentValidation",
			"mongosh take back", "rm -f /dev/shm/shipkeep.yaml", "mongosh tables",
		}},
	} {
		mongo := newFakeMongo()
		update := onRedis(t, mongo, scenario.archiver, scenario.req)
		if !succeeded(update) || !slices.Equal(mongo.events(), scenario.programs) {
			t.Fatalf("%s: %v\n%s", scenario.name, update, strings.Join(mongo.events(), "\n"))
		}
		if transfer := update.GetResult().GetTransfer(); scenario.archiver != nil && (transfer.Tables == nil || transfer.GetTables() != 12) {
			t.Errorf("%s: %v", scenario.name, transfer)
		}
		for _, config := range mongo.configs {
			shell := []string{"mongosh", "--quiet", "--norc", "--nodb", "--file", "/dev/stdin"}
			if config.User != "mongodb" || config.TTY || config.Argv[0] == "mongosh" && !slices.Equal(config.Argv, shell) {
				t.Errorf("%s runs %+v", scenario.name, config)
			}
			for _, variable := range config.Env {
				if variable.Expose() != "HOME=/tmp" {
					t.Errorf("%s: an environment with %d bytes more", scenario.name, len(variable.Expose()))
				}
			}
		}
		if scenario.name == "a restore" && mongo.files["restored"] != string(slices.Concat(backup...)) {
			t.Errorf("%d bytes reached the tool", len(mongo.files["restored"]))
		}
		said.WriteString("//===== " + scenario.name + "\n")
		for index, script := range mongo.scripts {
			// The password of a copy is drawn each time.
			script = regexp.MustCompile(`pwd: '[A-Za-z0-9_-]{43}', roles: \[copier\]`).ReplaceAllString(script, "pwd: '<43 letters, digits, - and _>', roles: [copier]")
			fmt.Fprintf(&said, "//----- %d\n%s", index+1, script)
		}
	}
	const path = "testdata/mongodb-scripts.txt"
	if *updateGolden {
		if err := os.WriteFile(path, []byte(said.String()), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil || said.String() != string(want) {
		t.Fatalf("%v: the scripts are not those of %s: read the change with -update-golden", err, path)
	}
}

// The passwords are on a standard input alone: in no argument, update, error, environment or file of the
// agent's state, whatever the outcome. The one of a copy is worth nothing once the copy has ended.
func TestMongoHasNoPasswordInWhatItWrites(t *testing.T) {
	for name, test := range map[string]struct {
		req      *agentv1.ActionRequest
		archiver Archiver
		fails    string
	}{
		"configured":           {configureMongoRequest("app_2", dbPassword2, "app", dbPassword1), nil, ""},
		"refused":              {configureMongoRequest("app_2", dbPassword2, "app", dbPassword1), nil, "mongosh configure"},
		"dumped":               {ofMongo(dumpRequest("dump:mongo")), &fakeArchiver{}, ""},
		"not dumped":           {ofMongo(dumpRequest("dump:mongo")), &fakeArchiver{}, "mongosh lend"},
		"restored":             {ofMongo(restoreRequest("restore:mongo")), &fakeLibrary{pieces: backup}, ""},
		"restored and not let": {ofMongo(restoreRequest("restore:mongo")), &fakeLibrary{pieces: backup}, "mongosh take back"},
	} {
		dir := t.TempDir()
		store, err := journal.Open(context.Background(), dir)
		if err != nil {
			t.Fatal(err)
		}
		mongo, out := newFakeMongo(), &recorder{}
		if test.fails != "" {
			mongo.answers[test.fails] = []psqlRun{{stdout: "MongoServerError: " + dbPassword1, stderr: dbPassword2, code: 1}}
		}
		redisDispatcher(store, mongo, test.archiver).Handle(context.Background(), test.req, out.send)
		if succeeded(out.last(t)) == (test.fails != "") {
			t.Fatalf("%s: %v", name, out.last(t))
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
		journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
		if err != nil || !bytes.Contains(journaled, []byte("_database")) {
			t.Fatalf("the journal: %v", err)
		}
		secrets := []string{dbPassword1, dbPassword2}
		for _, script := range mongo.scripts {
			if lent := regexp.MustCompile(`pwd: '([^']+)', roles: \[copier\]`).FindStringSubmatch(script); lent != nil {
				secrets = append(secrets, lent[1])
			}
		}
		if strings.HasSuffix(name, "ed") && name != "configured" && name != "refused" && len(secrets) != 3 {
			t.Errorf("%s: %d passwords", name, len(secrets))
		}
		seen := map[string]string{"journal": string(journaled), "programs": strings.Join(mongo.events(), ""), "configs": fmt.Sprintf("%+v", mongo.configs)}
		for _, update := range out.updates {
			seen["updates"] += update.String()
		}
		for where, text := range seen {
			for _, password := range secrets {
				if strings.Contains(text, password) {
					t.Errorf("%s: a password in the %s", name, where)
				}
			}
		}
		if _, left := mongo.files["/dev/shm/shipkeep.yaml"]; left && test.fails == "" {
			t.Errorf("%s: the password of the copy is still in the container", name)
		}
	}
}

// refusedByMongo are the names that MongoDB or the agent keep.
var refusedByMongo = []string{"admin", "config", "local", "test", "shipkeep", "shipkeep_dump", "shipkeep_restore", "shipkeepx"}

func TestMongoRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.ConfigureDatabase
	cases := map[string]func(*action){
		"container path":              func(a *action) { a.ContainerId = "../" + dbContainer },
		"no login":                    func(a *action) { a.Logins = nil },
		"nil login":                   func(a *action) { a.Logins = []*agentv1.DatabaseLogin{nil} },
		"three logins":                func(a *action) { a.Logins = append(a.Logins, logins("app_3", dbPassword1)...) },
		"one name twice":              func(a *action) { a.Logins[1].Name = a.Logins[0].Name },
		"an administrator's password": func(a *action) { a.AdministratorPassword = dbAdministrator },
	}
	for name, value := range maliciousNames {
		cases["database "+name] = func(a *action) { a.Database = value }
		cases["login "+name] = func(a *action) { a.Logins[0].Name = value }
	}
	for _, name := range refusedByMongo {
		cases["the database "+name] = func(a *action) { a.Database = name }
		cases["the login "+name] = func(a *action) { a.Logins[0].Name = name }
	}
	for name, value := range maliciousPasswords {
		cases["login's "+name] = func(a *action) { a.Logins[0].Password = value }
	}
	handlers := redisDispatcher(nil, nil, nil).Handlers
	for name, mutate := range cases {
		req := configureMongoRequest("app_2", dbPassword2, "app", dbPassword1)
		mutate(req.GetConfigureDatabase())
		if _, err := handlers["configure_database"].Plan(req); !errors.Is(err, errInput) {
			t.Errorf("%s: accepted: %v", name, err)
		}
	}
	for name, mutate := range map[string]func(*agentv1.RestoreDatabase){
		"a login":                     func(a *agentv1.RestoreDatabase) { a.Login = logins("app", dbPassword1)[0] },
		"an administrator's password": func(a *agentv1.RestoreDatabase) { a.AdministratorPassword = dbAdministrator },
		"a backup of Redis": func(a *agentv1.RestoreDatabase) {
			a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, "mongodb-", "redis-", 1)
		},
	} {
		req := ofMongo(restoreRequest("restore:mongo"))
		mutate(req.GetRestoreDatabase())
		if _, err := handlers["restore_database"].Plan(req); !errors.Is(err, errInput) {
			t.Errorf("a restore with %s: %v", name, err)
		}
	}
}

// A server that starts is waited for, one that was never configured is not ready, and what is no answer
// is a failure.
func TestMongoBelievesOnlyItsAnswers(t *testing.T) {
	starting, closed := psqlRun{stdout: "starting\n", code: 3}, psqlRun{stdout: "closed\n", code: 4}
	const unready, failed = "the database does not accept connections", "action failed"
	for name, test := range map[string]struct {
		script string
		runs   []psqlRun
		req    *agentv1.ActionRequest
		want   string
	}{
		"starts, then answers":        {"mongosh configure", []psqlRun{starting, starting, {stdout: "done\n"}}, configureMongoRequest("app", dbPassword1), ""},
		"never starts":                {"mongosh configure", []psqlRun{starting}, configureMongoRequest("app", dbPassword1), unready},
		"says it starts, and did not": {"mongosh configure", []psqlRun{{stdout: "starting\n", code: 1}}, configureMongoRequest("app", dbPassword1), failed},
		"ends early":                  {"mongosh configure", []psqlRun{{}}, configureMongoRequest("app", dbPassword1), failed},
		"is killed":                   {"mongosh configure", []psqlRun{{stdout: "done\n", code: 137}}, configureMongoRequest("app", dbPassword1), failed},
		"was never configured":        {"mongosh tables", []psqlRun{closed}, ofMongo(dumpRequest("dump:mongo")), unready},
		"counts nothing":              {"mongosh tables", []psqlRun{{stdout: "done\n"}}, ofMongo(dumpRequest("dump:mongo")), failed},
		"counts something else":       {"mongosh tables", []psqlRun{{stdout: "-1\ndone\n"}}, ofMongo(dumpRequest("dump:mongo")), failed},
		"holds something":             {"mongosh holds", []psqlRun{{stdout: "holding\ndone\n"}}, ofMongo(restoreRequest("restore:mongo")), "the database already holds something"},
		"holds who knows what":        {"mongosh holds", []psqlRun{{stdout: "perhaps\ndone\n"}}, ofMongo(restoreRequest("restore:mongo")), failed},
	} {
		mongo := newFakeMongo()
		mongo.answers[test.script] = test.runs
		var archiver Archiver = &fakeLibrary{pieces: backup}
		if test.req.GetDumpDatabase() != nil {
			archiver = &fakeArchiver{}
		}
		if update := onRedis(t, mongo, archiver, test.req); update.GetError() != test.want {
			t.Errorf("%s: %v", name, update)
		}
	}
}

// A dump or a restore that fails says why in one fixed text, read from the tool's last words and not
// from the names it printed before. Its login is dropped whatever happened.
func TestMongoCopiesSayWhyTheyFailed(t *testing.T) {
	const at = "2026-12-19T21:12:42.986+0000\t"
	names := at + "writing `app.Failed: oplog overflow` to `archive on stdout`\n" + at + "done dumping `app.cannot dump with oplog while renames occur` (1 document)\n"
	for said, want := range map[string]string{
		"Failed: error dumping oplog: error writing data for collection `.oplog` to disk: cannot dump with oplog while renames occur": "a collection of the database was renamed during the backup",
		"Failed: oplog overflow: mongodump was unable to capture all new oplog entries during execution":                              "the backup lasted longer than the database keeps its changes",
		"Failed: error connecting to host: connection refused":                                                                        "the database's dump failed",
		"": "the database's dump failed",
	} {
		mongo := newFakeMongo()
		mongo.dump = dumpRun{stderr: names + at + said + "\n", code: 1}
		update := onRedis(t, mongo, &fakeArchiver{}, ofMongo(dumpRequest("dump:mongo")))
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != want {
			t.Errorf("%q: %v", said, update)
		}
		if events := mongo.events(); !slices.Equal(events[len(events)-2:], []string{"mongosh take back", "rm -f /dev/shm/shipkeep.yaml"}) {
			t.Errorf("%q ends with %v", said, events)
		}
	}
	for said, want := range map[string]string{
		"Failed: restore error: error applying oplog: applyOps: (Unauthorized) not authorized on admin to execute command { applyOps: [": "the backup holds what only the engine's administrator may create",
		"Failed: app.big: error restoring from archive on stdin: (OutOfDiskSpace) available disk space is less than needed":              "no space left on the server",
		"Failed: app.x: error restoring from archive on stdin: bulk write exception: write errors: [E11000 duplicate key error":          "the database's restore failed",
	} {
		mongo := newFakeMongo()
		mongo.answers["mongorestore"] = []psqlRun{{stderr: at + "restoring `app.(Unauthorized)` from `archive on stdin`\n" + at + said + "\n", code: 1}}
		update := onRedis(t, mongo, &fakeLibrary{pieces: backup}, ofMongo(restoreRequest("restore:mongo")))
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != want {
			t.Errorf("%q: %v", said, update)
		}
		if events := mongo.events(); !slices.Equal(events[len(events)-2:], []string{"mongosh take back", "rm -f /dev/shm/shipkeep.yaml"}) {
			t.Errorf("%q ends with %v", said, events)
		}
	}
	// One whose login stays has not ended.
	mongo := newFakeMongo()
	mongo.dump.code = 1
	mongo.answers["mongosh take back"] = []psqlRun{{stdout: "running\n", code: 1}}
	if update := onRedis(t, mongo, &fakeArchiver{}, ofMongo(dumpRequest("dump:mongo"))); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATING {
		t.Errorf("a dump that still runs: %v", update)
	}
}

// A login that changed during a dump would be in the oplog that ends it, and no restore could write it
// back: neither begins while the other lasts.
func TestMongoLoginsStayAsTheyAreDuringACopy(t *testing.T) {
	const running = "a backup or a restore of it is running"
	mongo, locks := newFakeMongo(), &intentlock.Locks{}
	settings := &databaseSettings{engine: mongo, timeout: 30 * time.Second, readiness: 100 * time.Millisecond, poll: time.Millisecond, ending: time.Second, closing: time.Second, archiver: &fakeArchiver{}, locks: locks}
	handle := func(req *agentv1.ActionRequest) *agentv1.ActionUpdate {
		out := &recorder{}
		(&Dispatcher{Journal: open(t), Epoch: func() uint64 { return 3 }, Handlers: map[string]Handler{"configure_database": settings.handler(), "dump_database": settings.dumpHandler()}}).Handle(context.Background(), req, out.send)
		return out.last(t)
	}
	done, err := locks.Copy(context.Background(), dbContainer)
	if err != nil {
		t.Fatal(err)
	}
	if update := handle(configureMongoRequest("app", dbPassword1)); update.GetError() != running || len(mongo.scripts) != 0 {
		t.Errorf("configured during a copy: %v", update)
	}
	// The agent's own handlers share the lock.
	out := &recorder{}
	handlers := DockerHandlers(newFakeEngine(), nil, open(t), WithDatabases(mongo), WithIntentLocks(locks))
	(&Dispatcher{Journal: open(t), Epoch: func() uint64 { return 3 }, Handlers: handlers}).Handle(context.Background(), configureMongoRequest("app", dbPassword1), out.send)
	if update := out.last(t); update.GetError() != running {
		t.Errorf("configured during a copy by the agent's handlers: %v", update)
	}
	done()
	mongo.after["mongosh configure"] = func() {
		if update := handle(ofMongo(dumpRequest("dump:mongo"))); update.GetError() != running {
			t.Errorf("a dump began while the logins changed: %v", update)
		}
	}
	if update := handle(configureMongoRequest("app", dbPassword1)); !succeeded(update) || locks.Copying(dbContainer) {
		t.Errorf("configured: %v", update)
	}
}

// volumeHost is the files of a container that Docker just made.
type volumeHost struct {
	DatabaseHost
	files  map[string]*tar.Header
	data   map[string][]byte
	broken bool
}

func (h *volumeHost) ReadArchive(_ context.Context, id, path string) (io.ReadCloser, error) {
	if _, found := h.files[id+":"+path]; !found {
		return nil, docker.ErrNotFound
	}
	return io.NopCloser(strings.NewReader("")), nil
}

func (h *volumeHost) WriteArchive(_ context.Context, id, path string, archive io.Reader) error {
	if h.broken {
		return errors.New("docker PUT archive: status 500")
	}
	files := tar.NewReader(archive)
	for {
		header, err := files.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		data, err := io.ReadAll(files)
		if err != nil {
			return err
		}
		h.files[id+":"+path+"/"+header.Name], h.data[id+":"+path+"/"+header.Name] = header, data
	}
}

// The key of the set is on the volume before the engine first starts, for its account alone, and a
// volume that has one keeps it: another would lock the engine out of its own data.
func TestMongoFindsItsKeyBeforeItStarts(t *testing.T) {
	host := &volumeHost{files: map[string]*tar.Header{}, data: map[string][]byte{}}
	engine := newFakeEngine()
	spec := validSpec()
	spec.DatabaseEngine = agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB
	made := func() *agentv1.ActionUpdate {
		out := &recorder{}
		handlers := dockerHandlers(engine, confirmer{}, &fakeProber{}, nil, WithDatabases(host))
		(&Dispatcher{Journal: open(t), Epoch: func() uint64 { return 3 }, Handlers: handlers}).Handle(context.Background(), &agentv1.ActionRequest{
			ActionId: testID, IdempotencyKey: "create:mongo", LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
			Action: &agentv1.ActionRequest_CreateContainer{CreateContainer: &agentv1.CreateContainer{Spec: spec}},
		}, out.send)
		return out.last(t)
	}
	// Docker fails: the container goes, so that the next try begins again.
	host.broken = true
	if update := made(); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || len(engine.containers) != 0 {
		t.Fatalf("without its key: %v, %d containers", update, len(engine.containers))
	}
	host.broken = false
	update := made()
	place := update.GetResult().GetContainerId() + ":/data/db/shipkeep.key"
	header := host.files[place]
	if !succeeded(update) || header == nil || header.Mode != 0o400 || header.Uid != 999 || header.Gid != 999 {
		t.Fatalf("%v, written %+v", update, host.files)
	}
	// The shell of its image tells MongoDB who runs it, and logs what it is asked, unless told not to.
	settings := update.GetResult().GetContainerId() + ":/etc/mongosh.conf"
	if header := host.files[settings]; header == nil || header.Mode != 0o644 || header.Uid != 0 ||
		string(host.data[settings]) != "mongosh:\n  enableTelemetry: false\n  disableLogging: true\n" {
		t.Fatalf("the shell's settings: %+v, %q", header, host.data[settings])
	}
	first := host.data[place]
	if raw, err := base64.StdEncoding.DecodeString(string(first)); err != nil || len(raw) != 756 || len(first) > 1024 {
		t.Fatalf("a key of %d characters: %v", len(first), err)
	}
	// Asked again after a stop of the agent: the same container, with the key it has, or with one if the
	// agent stopped before it wrote it.
	if update := made(); !succeeded(update) || !bytes.Equal(host.data[place], first) {
		t.Fatalf("another key: %v", update)
	}
	delete(host.files, place)
	if update := made(); !succeeded(update) || host.files[place] == nil || bytes.Equal(host.data[place], first) {
		t.Fatalf("no key after a stop: %v", update)
	}
	// The other engines, and an application, want nothing.
	for _, kind := range []agentv1.DatabaseEngine{0, agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS} {
		host.files, engine, spec = map[string]*tar.Header{}, newFakeEngine(), validSpec()
		spec.DatabaseEngine = kind
		if update := made(); !succeeded(update) || len(host.files) != 0 {
			t.Errorf("%v: %v, %d files", kind, update, len(host.files))
		}
	}
}

// What is accepted fills names and passwords alone: the rest of the script stays the same. The script
// expected is the one of placeholders, found nowhere else in it, with these names and this password
// put in their places. Looking for them in the script instead would take a database named w for the
// 'w' of its fs.openSync.
func FuzzConfigureMongo(f *testing.F) {
	const place, holder, held = "placeholder_database", "placeholder_login", "PlaceholderPlaceholderPlaceholderPlacehold1"
	f.Add("app", "app", dbPassword1)
	f.Add("app'; db.dropDatabase(); '", "a\\u0027", "');")
	f.Add("w", "app", dbPassword1)
	f.Add("app", "find", dbPassword1)
	script := func(t *testing.T, database, login, password string) (string, bool) {
		t.Helper()
		req := configureMongoRequest(login, password)
		req.GetConfigureDatabase().Database = database
		if _, err := configureDatabase(&databaseSettings{}, req.GetConfigureDatabase()); err != nil {
			return "", false
		}
		mongo := newFakeMongo()
		if update := onRedis(t, mongo, nil, req); !succeeded(update) {
			t.Fatal(update)
		}
		return mongo.scripts[0], true
	}
	f.Fuzz(func(t *testing.T, database, login, password string) {
		got, accepted := script(t, database, login, password)
		if !accepted {
			return
		}
		fixed, accepted := script(t, place, holder, held)
		if !accepted || !strings.Contains(fixed, place) || !strings.Contains(fixed, holder) || !strings.Contains(fixed, held) {
			t.Fatalf("the placeholders are not in the script:\n%s", fixed)
		}
		if want := strings.NewReplacer(place, database, holder, login, held, password).Replace(fixed); got != want {
			t.Fatalf("%q, %q and %q change the script:\n%s", database, login, password, got)
		}
	})
}
