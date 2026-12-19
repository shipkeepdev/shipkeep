package actions

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

var updateGolden = flag.Bool("update-golden", false, "write the golden scripts again, to read them in the diff")

// mysqlEngines are both, which every test here goes through.
var mysqlEngines = map[string]agentv1.DatabaseEngine{
	"mysql":   agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL,
	"mariadb": agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB,
}

// marked makes the fake container one of engine.
func marked(database *fakeDatabase, engine string) *fakeDatabase {
	container := database.containers[dbContainer]
	container.Config.Labels = map[string]string{docker.ManagedLabel: "true", DatabaseLabel: engine}
	database.containers[dbContainer] = container
	return database
}

func configureMysqlRequest(engine string, passwords ...string) *agentv1.ActionRequest {
	req := configureDatabaseRequest("db:" + engine)
	action := req.GetConfigureDatabase()
	action.Engine, action.Logins = mysqlEngines[engine], nil
	for _, password := range passwords {
		action.Logins = append(action.Logins, &agentv1.DatabaseLogin{Name: "app", Password: password})
	}
	return req
}

func answered(lines ...string) psqlRun { return psqlRun{stdout: strings.Join(lines, "\n") + "\n"} }

// The client is the engine's own, with arguments that never change, and the scripts are compared
// whole: they are what the administrator runs. Each scenario starts from what the engine says of the
// login, and a script that ends in KILL is followed by another look.
func TestConfigureMySQLRunsTheFixedClientAndScripts(t *testing.T) {
	// An application at work, whose statement looks like a line of the list, and what is never ended.
	const (
		work     = "17\tapp\t10.0.0.9:4242\tapp\tQuery\t2\texecuting\tSELECT '\\n99\\troot\\tx"
		intruder = "4294967301\tintruder\tlocalhost\tNULL\tSleep\t2\t\tNULL"
		stay     = "5\tevent_scheduler\tlocalhost\tNULL\tDaemon\t9\tWaiting\tNULL\n6\troot\tlocalhost\tNULL\tQuery\t0\tinit\tSHOW PROCESSLIST\n" +
			"7\tshipkeep_dump\tlocalhost\tapp\tQuery\t2\t\tSELECT\n8\tunauthenticated user\t10.0.0.9:1\tNULL\tConnect\t0\t\tNULL\n9\tother\t10.0.0.9:2\tNULL\tKilled\t0\t\tNULL"
	)
	none := answered(stay, "done")
	for engine := range mysqlEngines {
		said, known := strings.Builder{}, map[string]string{}
		for _, scenario := range []struct {
			name      string
			passwords []string
			runs      []psqlRun
			scripts   int
		}{
			{"a new login", []string{dbPassword1}, []psqlRun{answered("present", "absent", "plain", "done"), answered("closed", "done"), none, none, answered("open", "done")}, 5},
			{"a rotation starts", []string{dbPassword2, dbPassword1}, []psqlRun{answered("present", "known", "plain", "done"), answered("none", "done"), answered(stay, work, "done"), answered("open", "done")}, 4},
			{"the same rotation again", []string{dbPassword2, dbPassword1}, []psqlRun{answered("present", "same", "plain", "done"), answered("none", "done"), none, answered("open", "done")}, 4},
			{"a rotation ends", []string{dbPassword2}, []psqlRun{answered("present", "known", "plain", "done"), answered("none", "done"), none, answered("open", "done")}, 4},
			{"a password leaked, and the login has the server's privileges", []string{dbPassword2}, []psqlRun{
				answered("present", "unknown", "powers", "done"), answered("closed", "done"), answered(work, intruder, "done"), {code: 1}, answered(work, "done"), {}, none, none, answered("open", "done"),
			}, 9},
			{"a run that was cut short", []string{dbPassword2}, []psqlRun{answered("present", "closed", "plain", "done"), answered("none", "done"), none, none, answered("open", "done")}, 5},
		} {
			database := marked(fakeEngineOf(scenario.runs...), engine)
			if update := configure(t, database, configureMysqlRequest(engine, scenario.passwords...)); !succeeded(update) || update.GetResult().GetContainerId() != dbID {
				t.Fatalf("%s, %s: %v", engine, scenario.name, update)
			}
			if len(database.inputs) != scenario.scripts {
				t.Fatalf("%s, %s: %d scripts, want %d", engine, scenario.name, len(database.inputs), scenario.scripts)
			}
			want := docker.ExecConfig{User: "mysql", Argv: []string{
				engine, "--no-defaults", "--user=root", "--protocol=socket", "--socket=/var/run/mysqld/mysqld.sock",
				"--batch", "--skip-column-names", "--binary-mode", "--default-character-set=utf8mb4", "--connect-timeout=5",
			}}
			for _, config := range database.configs {
				if !slices.Equal(config.Argv, want.Argv) || config.User != want.User || config.TTY || len(config.Env) != 0 {
					t.Fatalf("%s runs %+v", engine, config)
				}
			}
			said.WriteString("===== " + scenario.name + "\n")
			for index, script := range database.inputs {
				if first, again := known[script]; again {
					script = "-- as in " + first + "\n"
				} else {
					known[script] = scenario.name + ", " + strconv.Itoa(index+1)
				}
				said.WriteString("----- " + strconv.Itoa(index+1) + "\n" + script)
			}
		}
		// The passwords by their place, so that the golden file reads like what it means.
		text := said.String()
		for name, password := range map[string]string{"<first>": dbPassword1, "<second>": dbPassword2} {
			hidden := secret.NewString(password)
			text = strings.NewReplacer(password, name, mysqlEngine{mariadb: true}.mark(hidden), "<hash of "+name[1:], mysqlEngine{}.mark(hidden), "<hash of "+name[1:]).Replace(text)
		}
		path := "testdata/configure-database-" + engine + ".sql"
		if *updateGolden {
			if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		golden, err := os.ReadFile(path)
		if err != nil || text != string(golden) {
			t.Errorf("%s: the scripts are not those of %s (%v):\n%s", engine, path, err, text)
		}
	}
}

// What MariaDB stores of a password, from its own manual: PASSWORD('mariadb').
func TestMySQLNativeHash(t *testing.T) {
	if got := mysqlNativeHash(secret.NewString("mariadb")); got != "*54958E764CE10E50764C2EECBB71D01F08549980" {
		t.Fatalf("hash = %s", got)
	}
}

// The password is in the script alone, which goes over the client's standard input: not in an
// argument, an update, an error or any file of the agent's state, whatever the outcome.
func TestConfigureMySQLWritesNoPassword(t *testing.T) {
	for engine := range mysqlEngines {
		for name, runs := range map[string][]psqlRun{
			"succeeds": {answered("present", "known", "plain", "done"), answered("none", "done"), answered("done"), answered("open", "done")},
			"fails":    {answered("present", "known", "plain", "done"), {stdout: dbPassword2, stderr: "ERROR 1064 (42000) at line 4: near '" + dbPassword1 + "'", code: 1}},
		} {
			dir := t.TempDir()
			store, err := journal.Open(context.Background(), dir)
			if err != nil {
				t.Fatal(err)
			}
			database, out := marked(fakeEngineOf(runs...), engine), &recorder{}
			databaseDispatcher(store, database).Handle(context.Background(), configureMysqlRequest(engine, dbPassword2, dbPassword1), out.send)
			if succeeded(out.last(t)) != (name == "succeeds") {
				t.Fatalf("%s, %s: %v", engine, name, out.last(t))
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
			if err != nil || !bytes.Contains(journaled, []byte("configure_database")) {
				t.Fatalf("the journal: %v", err)
			}
			seen := map[string]string{"journal": string(journaled)}
			for _, config := range database.configs {
				seen["arguments"] += strings.Join(config.Argv, " ")
			}
			for _, update := range out.updates {
				seen["updates"] += update.String()
			}
			if engine == "mariadb" {
				// Its scripts carry what the engine stores, which opens nothing.
				seen["scripts"] = strings.Join(database.inputs, "")
			}
			for where, text := range seen {
				for _, password := range []string{dbPassword1, dbPassword2} {
					if strings.Contains(text, password) {
						t.Errorf("%s, %s: a password in the %s", engine, name, where)
					}
				}
			}
		}
	}
}

// refusedByMySQL are the names these engines or the agent keep.
var refusedByMySQL = []string{
	"mysql", "mariadb", "sys", "information_schema", "performance_schema", "root", "healthcheck", "event_scheduler", "public", "none", "current_user", "current_role", "shipkeep_dump", "shipkeep_",
}

func TestConfigureMySQLRefusesMaliciousInput(t *testing.T) {
	type action = agentv1.ConfigureDatabase
	cases := map[string]func(*action){
		"no container":       func(a *action) { a.ContainerId = "" },
		"container path":     func(a *action) { a.ContainerId = "../" + dbContainer },
		"foreign container":  func(a *action) { a.ContainerId = "mysql" },
		"no login":           func(a *action) { a.Logins = nil },
		"nil login":          func(a *action) { a.Logins = []*agentv1.DatabaseLogin{nil} },
		"three passwords":    func(a *action) { a.Logins = append(a.Logins, a.Logins[0]) },
		"two names":          func(a *action) { a.Logins[1].Name = "app_2" },
		"one password twice": func(a *action) { a.Logins[1].Password = a.Logins[0].Password },
		"second password":    func(a *action) { a.Logins[1].Password = "short" },
	}
	for name, value := range maliciousNames {
		cases["database "+name] = func(a *action) { a.Database = value }
		cases["login "+name] = func(a *action) { a.Logins[0].Name, a.Logins[1].Name = value, value }
	}
	for name, value := range maliciousPasswords {
		cases[name] = func(a *action) { a.Logins[0].Password = value }
	}
	for _, name := range refusedByMySQL {
		cases["the database "+name] = func(a *action) { a.Database = name }
		cases["the login "+name] = func(a *action) { a.Logins[0].Name, a.Logins[1].Name = name, name }
	}
	for engine := range mysqlEngines {
		for name, mutate := range cases {
			req := configureMysqlRequest(engine, dbPassword1, dbPassword2)
			mutate(req.GetConfigureDatabase())
			if _, err := databaseDispatcher(nil, nil).Handlers["configure_database"].Plan(req); !errors.Is(err, errInput) {
				t.Errorf("%s, %s: accepted: %v", engine, name, err)
			}
		}
		// The two are not one another: a container of one is none of the other.
		other := map[string]string{"mysql": "mariadb", "mariadb": "mysql"}[engine]
		database := marked(fakeEngineOf(ready), other)
		if update := configure(t, database, configureMysqlRequest(engine, dbPassword1)); succeeded(update) || len(database.configs) != 0 {
			t.Errorf("%s took a container of %s: %v", engine, other, update)
		}
	}
}

// A database that starts is waited for; anything the scripts do not print is a failure.
func TestConfigureMySQLBelievesOnlyWhatItsScriptsPrint(t *testing.T) {
	refused := psqlRun{stderr: "ERROR 2002 (HY000): Can't connect to local server through socket\n", code: 1}
	starting := psqlRun{stdout: "starting\n", stderr: "ERROR 1064 (42000)", code: 1}
	known, set, left, open := answered("present", "known", "plain", "done"), answered("none", "done"), answered("done"), answered("open", "done")
	const failed, missing = errFailed, "the database does not exist in its container"
	for name, test := range map[string]struct {
		runs []psqlRun
		want string
		seen int
	}{
		"starts":                          {[]psqlRun{refused, starting, refused, known, set, left, open}, "", 7},
		"has no such database":            {[]psqlRun{{stdout: "missing\n", code: 1}}, missing, 1},
		"claims to be missing":            {[]psqlRun{answered("missing")}, failed, 1},
		"claims to start":                 {[]psqlRun{answered("starting")}, failed, 1},
		"has no client":                   {[]psqlRun{{code: 127}}, failed, 1},
		"answers another question":        {[]psqlRun{answered("present", "done")}, failed, 1},
		"says too much":                   {[]psqlRun{answered("present", "known", "plain", "done", "done")}, failed, 1},
		"answers, then fails":             {[]psqlRun{{stdout: known.stdout, code: 1}}, failed, 1},
		"refuses the login":               {[]psqlRun{known, {code: 1}}, failed, 2},
		"ends the second script early":    {[]psqlRun{known, answered("none")}, failed, 2},
		"lists what is no number":         {[]psqlRun{known, set, answered("1; DROP USER root\tx\t\t\tQuery", "done")}, failed, 3},
		"lists less than it should":       {[]psqlRun{known, set, answered("7\tx", "done")}, failed, 3},
		"lists without an end":            {[]psqlRun{known, set, {stdout: strings.Repeat("7\tx\t\t\tQuery\n", maxMysqlSessions/8)}}, failed, 3},
		"lists a number that is too long": {[]psqlRun{known, set, answered(strings.Repeat("1", 21)+"\tx\t\t\tQuery", "done")}, failed, 3},
		"does not open the login":         {[]psqlRun{known, set, left, answered("done")}, failed, 4},
		"never ends a session":            {[]psqlRun{known, set, answered("7\tx\t\t\tQuery", "done")}, failed, 2 + 2*maxMysqlPasses},
	} {
		for engine := range mysqlEngines {
			database := marked(fakeEngineOf(test.runs...), engine)
			update := configure(t, database, configureMysqlRequest(engine, dbPassword1))
			if update.GetError() != test.want || succeeded(update) != (test.want == "") || len(database.configs) != test.seen {
				t.Errorf("%s %s: %v after %d scripts", engine, name, update, len(database.configs))
			}
		}
	}
}

func dumpMysqlRequest(engine string) *agentv1.ActionRequest {
	req := dumpRequest("dump:" + engine)
	action := req.GetDumpDatabase()
	action.Engine = mysqlEngines[engine]
	action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", engine+"-11.8", 1)
	return req
}

func newMysqlDump(engine string, run dumpRun) *dumpEngine {
	fake := newDumpEngine(run)
	marked(fake.fakeDatabase, engine)
	fake.asked = answered("present", "done")
	return fake
}

// The dump reads under an account that can write nothing, in arguments that hold nothing but a
// validated name.
func TestDumpMySQLReadsUnderAnAccountOfItsOwn(t *testing.T) {
	for engine := range mysqlEngines {
		fake, archiver := newMysqlDump(engine, dumped), &fakeArchiver{}
		update := dump(t, fake, archiver, dumpMysqlRequest(engine))
		if !succeeded(update) || !bytes.Equal(archiver.archive.Bytes(), slices.Concat(dumped.chunks...)) || update.GetResult().GetTransfer().GetTables() != 3 {
			t.Fatalf("%s: %v", engine, update)
		}
		want := []string{"mysqldump"}
		if engine == "mariadb" {
			want[0] = "mariadb-dump"
		}
		want = append(want, "--no-defaults", "--user=shipkeep_dump", "--protocol=socket", "--socket=/var/run/mysqld/mysqld.sock",
			"--single-transaction", "--quick", "--routines", "--triggers", "--events", "--no-tablespaces", "--skip-comments", "--default-character-set=utf8mb4", "--max-allowed-packet=1G")
		if engine == "mysql" {
			want = append(want, "--set-gtid-purged=OFF")
		}
		want = append(want, "app")
		// Counted before and after: the dump is one snapshot in between.
		if len(fake.configs) != 3 || !slices.Equal(fake.configs[1].Argv, want) || fake.configs[1].User != "mysql" || len(fake.configs[1].Env) != 0 {
			t.Fatalf("%s: the dump runs %+v", engine, fake.configs)
		}
		routines := map[string]string{"mysql": "SHOW_ROUTINE ON *.*", "mariadb": "SHOW CREATE ROUTINE ON `app`.*"}[engine]
		reads := mysqlEngine{mariadb: engine == "mariadb"}.fill(mysqlPresence, "{database}", "app") + "CREATE USER IF NOT EXISTS 'shipkeep_dump'@'localhost';\n" +
			"GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON `app`.* TO 'shipkeep_dump'@'localhost';\nGRANT " + routines + " TO 'shipkeep_dump'@'localhost';\n" +
			"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'app' AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED');\nSELECT 'done';\n"
		if fake.inputs[0] != reads {
			t.Fatalf("%s: before the dump:\n%s", engine, fake.inputs[0])
		}
		// A table made or dropped meanwhile: the number says nothing of the snapshot, and is left out.
		changed := newMysqlDump(engine, dumped)
		changed.tables = []int{3, 4}
		if update := dump(t, changed, &fakeArchiver{}, dumpMysqlRequest(engine)); !succeeded(update) || update.GetResult().GetTransfer().Tables != nil {
			t.Errorf("%s: tables that changed: %v", engine, update)
		}
	}
}

// Only a whole answer is a number, and one that does not fit is none.
func TestTablesOfMySQLAreCountedOrLeftOut(t *testing.T) {
	for text, want := range map[string]uint32{"0": 0, "4294967295": 1<<32 - 1} {
		if count, err := mysqlTablesAnswer("present\n"+text+"\ndone\n", 0); err != nil || count != want {
			t.Errorf("%s is %d tables, %v", text, count, err)
		}
	}
	for _, answer := range []string{"", "done\n", "present\ndone\n", "present\n\ndone\n", "present\n-1\ndone\n", "present\n4294967296\ndone\n", "present\n3\n3\ndone\n", "present\n3 \ndone\n", "3\ndone\n", "present\n3\n"} {
		if count, err := mysqlTablesAnswer(answer, 0); err == nil {
			t.Errorf("%q is %d tables", answer, count)
		}
	}
	if _, err := mysqlTablesAnswer("present\n3\ndone\n", 1); err == nil {
		t.Error("a client that failed counts")
	}
}

func TestDumpMySQLSaysWhyItFailed(t *testing.T) {
	const failed, broken = "the database's dump failed", "a view of the database refers to something that no longer exists"
	for said, want := range map[string]string{
		"mysqldump: Couldn't execute 'SHOW FIELDS FROM `v`': View 'app.v' references invalid table(s) or column(s) (1356)\n":         broken,
		"mariadb-dump: Couldn't execute 'show create table `v`': The user specified as a definer ('x'@'%') does not exist (1449)\n":  broken,
		"mysqldump: Couldn't execute 'SHOW FIELDS FROM `(1356)\n`': Table definition has changed, please retry transaction (1412)\n": failed,
		"mysqldump: Error 2013: Lost connection to MySQL server during query when dumping table `t (1356)` at row: 224\n":            failed,
		"": failed,
	} {
		for engine := range mysqlEngines {
			fake := newMysqlDump(engine, dumpRun{chunks: dumped.chunks, stderr: said, code: 2})
			const app, others = "6\tapp\t10.0.0.9:1\tapp\tQuery\n", "7\tshipkeep_dump\tlocalhost\tapp\t"
			fake.sessions = []string{app + others + "Query\ndone\n", app + others + "Killed\ndone\n", app + "done\n"}
			update := dump(t, fake, &fakeArchiver{}, dumpMysqlRequest(engine))
			if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != want {
				t.Errorf("%s, %q: %v", engine, said, update)
			}
			// The dumps' session is ended once, waited for until it is gone, and the application's stays.
			if script := fake.inputs[2]; script != "KILL CONNECTION 7;\n" || len(fake.sessions) != 0 {
				t.Errorf("%s: after the failure:\n%s", engine, script)
			}
		}
	}
}

// A copy that failed is over once the engine says that none of its sessions is left. An engine that
// refuses the client, or keeps a session, is asked again, and the action has not ended meanwhile.
func TestCopiesOfMySQLEndWithTheirSessions(t *testing.T) {
	const reader, gone = "7\tshipkeep_dump\tlocalhost\tapp\t", "6\tapp\t10.0.0.9:1\tapp\tQuery\ndone\n"
	refused := psqlRun{code: 1, stderr: "ERROR 1040 (HY000): Too many connections"}
	failing := dumpRun{chunks: dumped.chunks, code: 2}
	for engine := range mysqlEngines {
		fake := newMysqlDump(engine, failing)
		fake.ending = []psqlRun{refused, {stdout: reader + "Query\ndone\n"}, {code: 1}, {stdout: reader + "Killed\ndone\n"}, refused, {stdout: gone}}
		if update := dump(t, fake, &fakeArchiver{}, dumpMysqlRequest(engine)); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || len(fake.ending) != 1 {
			t.Errorf("%s: %v, %d answers left", engine, update, len(fake.ending))
		}
		for name, answer := range map[string]psqlRun{
			"refuses the client": refused, "keeps a session": {stdout: reader + "Query\ndone\n"}, "is undoing its last statement": {stdout: reader + "Killed\ndone\n"},
			"says nothing": {}, "answers, then fails": {stdout: gone, code: 1}, "answers another question": answered("present", "done"),
		} {
			fake := newMysqlDump(engine, failing)
			fake.ending = []psqlRun{answer}
			out := &recorder{}
			dumpDispatcherWithin(20*time.Millisecond, open(t), fake, &fakeArchiver{}, &intentlock.Locks{}).Handle(context.Background(), dumpMysqlRequest(engine), out.send)
			if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATING {
				t.Errorf("%s %s: %v", engine, name, update)
			}
		}
		// A copy that never began asks nothing: it has no session, and someone else's is not its own.
		idle := newMysqlDump(engine, failing)
		idle.asked = refused
		if update := dump(t, idle, &fakeArchiver{}, dumpMysqlRequest(engine)); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || strings.Contains(strings.Join(idle.inputs, ""), mysqlList) {
			t.Errorf("%s: a dump that never began: %v", engine, update)
		}
		held := newMysqlRestore(engine, restoreRun{})
		held.asked = answered("present", "holding", "done")
		if update := restore(t, held, &fakeLibrary{}, restoreMysqlRequest(engine)); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || strings.Contains(strings.Join(held.inputs, ""), mysqlList) {
			t.Errorf("%s: a restore that was refused: %v", engine, update)
		}
	}
}

func restoreMysqlRequest(engine string) *agentv1.ActionRequest {
	req := restoreRequest("restore:" + engine)
	action := req.GetRestoreDatabase()
	action.Engine, action.Login = mysqlEngines[engine], &agentv1.DatabaseLogin{Name: "app", Password: dbPassword1}
	action.S3Target.FirstLine = strings.Replace(action.S3Target.FirstLine, "postgresql-18", engine+"-11.8", 1)
	return req
}

func newMysqlRestore(engine string, run restoreRun) *restoreEngine {
	fake := newRestoreEngine(run)
	marked(fake.fakeDatabase, engine)
	fake.asked = answered("present", "empty", "done")
	return fake
}

// The backup reaches the engine's client byte for byte, under the application's login. Its password
// is in the environment of that one exec, and nowhere else.
func TestRestoreMySQLRunsUnderTheApplicationsLogin(t *testing.T) {
	for engine := range mysqlEngines {
		dir := t.TempDir()
		store, err := journal.Open(context.Background(), dir)
		if err != nil {
			t.Fatal(err)
		}
		fake, library, out := newMysqlRestore(engine, restoreRun{}), &fakeLibrary{pieces: backup}, &recorder{}
		restoreDispatcher(store, fake, library, &intentlock.Locks{}).Handle(context.Background(), restoreMysqlRequest(engine), out.send)
		if !succeeded(out.last(t)) || !bytes.Equal(fake.input.Bytes(), slices.Concat(backup...)) || out.last(t).GetResult().GetTransfer().GetTables() != 3 {
			t.Fatalf("%s: %v", engine, out.last(t))
		}
		want := []string{
			engine, "--no-defaults", "--user=app", "--protocol=socket", "--socket=/var/run/mysqld/mysqld.sock", "--batch", "--binary-mode", "--skip-reconnect", "--local-infile=0",
			"--default-character-set=utf8mb4", "--max-allowed-packet=1G", "--connect-timeout=5", "--database=app",
		}
		tool := fake.configs[1]
		if len(fake.configs) != 3 || !slices.Equal(tool.Argv, want) || tool.User != "mysql" || len(tool.Env) != 1 || tool.Env[0].Expose() != "MYSQL_PWD="+dbPassword1 || len(fake.configs[0].Env) != 0 {
			t.Fatalf("%s: the restore runs %q", engine, tool.Argv)
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
		journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
		if err != nil || !bytes.Contains(journaled, []byte("restore_database")) {
			t.Fatalf("the journal: %v", err)
		}
		for where, text := range map[string]string{"journal": string(journaled), "script": fake.inputs[0], "arguments": strings.Join(tool.Argv, " "), "last update": out.last(t).String()} {
			if strings.Contains(text, dbPassword1) {
				t.Errorf("%s: the password in the %s", engine, where)
			}
		}
	}
	req := restoreMysqlRequest("mysql")
	statefile.Strip(req.ProtoReflect())
	if login := req.GetRestoreDatabase().GetLogin(); login.GetName() != "app" || login.GetPassword() != "" {
		t.Fatalf("after redaction: %v", login)
	}
}

// The client only says that it lost its connection when the kernel kills the engine, or itself: the
// agent asks Docker. What the engine refused stays what it is.
func TestRestoreMySQLThatRanOutOfMemorySaysSo(t *testing.T) {
	for engine := range mysqlEngines {
		for said, want := range map[string]string{
			"ERROR 2013 (HY000) at line 3: Lost connection to MySQL server during query\n": "the database ran out of memory",
			"": "the database ran out of memory",
			"ERROR 1142 (42000) at line 3: SELECT command denied to user 'app'\n": "the backup holds what only the engine's administrator may create",
		} {
			fake := &hungryEngine{restoreEngine: newMysqlRestore(engine, restoreRun{code: 1, after: 5, stderr: said})}
			fake.sessions = []string{"19\troot\tlocalhost\tapp\tQuery\ndone\n"}
			if update := restore(t, fake, &fakeLibrary{pieces: backup}, restoreMysqlRequest(engine)); update.GetError() != want {
				t.Errorf("%s, %q: %v", engine, said, update)
			}
		}
	}
}

func TestRestoreMySQLNeedsAnEmptyDatabaseAndItsLogin(t *testing.T) {
	const notReady = "the database does not accept connections"
	for name, test := range map[string]struct {
		asked psqlRun
		want  string
	}{
		"holds something":           {answered("present", "holding", "done"), "the database already holds something"},
		"has no such login":         {answered("present", "closed", "done"), notReady},
		"is missing":                {psqlRun{stdout: "missing\n", code: 1}, "the database does not exist in its container"},
		"answers nobody":            {psqlRun{code: 1}, notReady},
		"is empty, then fails":      {psqlRun{stdout: "present\nempty\ndone\n", code: 1}, errFailed},
		"is holding, then fails":    {psqlRun{stdout: "present\nholding\ndone\n", code: 1}, errFailed},
		"answers another question":  {answered("present", "done"), errFailed},
		"says nothing, with no end": {psqlRun{}, errFailed},
	} {
		for engine := range mysqlEngines {
			fake, library := newMysqlRestore(engine, restoreRun{}), &fakeLibrary{pieces: backup}
			fake.asked = test.asked
			if update := restore(t, fake, library, restoreMysqlRequest(engine)); succeeded(update) || update.GetError() != test.want || len(library.asked) != 0 {
				t.Errorf("%s %s: %v", engine, name, update)
			}
		}
	}
}

func TestRestoreMySQLSaysWhyItFailed(t *testing.T) {
	const failed, denied, full = "the database's restore failed", "the backup holds what only the engine's administrator may create", "no space left on the server"
	for said, want := range map[string]string{
		"ERROR 1064 (42000) at line 3: You have an error in your SQL syntax near 'Access denied'\n":                                            failed,
		"ERROR 1227 (42000) at line 3: Access denied; you need (at least one of) the SUPER privilege(s)\n":                                     denied,
		"ERROR 1044 (42000) at line 3: Access denied for user 'app'@'%' to database 'mysql'\n":                                                 denied,
		"ERROR 1142 (42000) at line 3: INSERT command denied to user 'app'@'localhost' for table 'user'\n":                                     denied,
		"ERROR 1114 (HY000) at line 3: The table 't' is full\n":                                                                                full,
		"ERROR 3 (HY000) at line 3: Error writing file './app/t.ibd' (OS errno 28 - No space left on device)\n":                                full,
		"--------------\nINSERT INTO t VALUES ('\nERROR 1227 (42000) at line 1: x')\n--------------\n\nERROR 1064 (42000) at line 9: syntax\n": failed,
		"ERROR 1227 (42000) at line 3: Access denied\n" + strings.Repeat("x", maxSaid):                                                         failed,
		"": failed,
	} {
		for engine := range mysqlEngines {
			fake := newMysqlRestore(engine, restoreRun{code: 1, after: 5, stderr: said})
			fake.sessions = []string{"17\tapp\t10.0.0.9:1\tapp\tQuery\n18\tapp\tlocalhost\tapp\tQuery\n19\troot\tlocalhost\tapp\tQuery\ndone\n", "17\tapp\t10.0.0.9:1\tapp\tQuery\ndone\n", "17\tapp\t10.0.0.9:1\tapp\tQuery\ndone\n"}
			update := restore(t, fake, &fakeLibrary{pieces: backup}, restoreMysqlRequest(engine))
			if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != want {
				t.Errorf("%s, %q: %v", engine, said[:min(len(said), 80)], update)
			}
			if script := fake.inputs[2]; script != "KILL CONNECTION 18;\n" || len(fake.sessions) != 0 {
				t.Errorf("%s: after the failure:\n%s", engine, script)
			}
		}
	}
}

func TestCopiesOfMySQLRefuseMaliciousInput(t *testing.T) {
	restores := restoreDispatcher(nil, nil, nil, nil).Handlers["restore_database"]
	for engine := range mysqlEngines {
		names := map[string]string{}
		for name, value := range maliciousNames {
			names[name] = value
		}
		for _, name := range refusedByMySQL {
			names[name] = name
		}
		for name, value := range names {
			req := dumpMysqlRequest(engine)
			req.GetDumpDatabase().Database = value
			if _, err := dumpDispatcher(nil, nil, nil, nil).Handlers["dump_database"].Plan(req); !errors.Is(err, errInput) {
				t.Errorf("%s: a dump of %s", engine, name)
			}
			for field, mutate := range map[string]func(*agentv1.RestoreDatabase){
				"into": func(a *agentv1.RestoreDatabase) { a.Database = value }, "under": func(a *agentv1.RestoreDatabase) { a.Login.Name = value },
			} {
				req := restoreMysqlRequest(engine)
				mutate(req.GetRestoreDatabase())
				if _, err := restores.Plan(req); !errors.Is(err, errInput) {
					t.Errorf("%s: a restore %s %s", engine, field, name)
				}
			}
		}
		cases := map[string]func(*agentv1.RestoreDatabase){
			"no login":                 func(a *agentv1.RestoreDatabase) { a.Login = nil },
			"a login without anything": func(a *agentv1.RestoreDatabase) { a.Login = &agentv1.DatabaseLogin{} },
			"a backup of the other engine": func(a *agentv1.RestoreDatabase) {
				a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, engine+"-", map[string]string{"mysql": "mariadb-", "mariadb": "mysql-"}[engine], 1)
			},
			"a backup of PostgreSQL": func(a *agentv1.RestoreDatabase) {
				a.S3Target.FirstLine = strings.Replace(a.S3Target.FirstLine, engine+"-", "postgresql-", 1)
			},
		}
		for name, value := range maliciousPasswords {
			cases[name] = func(a *agentv1.RestoreDatabase) { a.Login.Password = value }
		}
		for name, mutate := range cases {
			req := restoreMysqlRequest(engine)
			mutate(req.GetRestoreDatabase())
			if _, err := restores.Plan(req); !errors.Is(err, errInput) {
				t.Errorf("%s: a restore with %s", engine, name)
			}
		}
	}
}

// What is accepted can only fill names, passwords and hashes: the statements stay the same.
func FuzzConfigureMySQL(f *testing.F) {
	f.Add("app", "app", dbPassword1, dbPassword2, true)
	f.Add("a_b", "x_y", dbPassword1, dbPassword2, false)
	f.Add("app`.* TO x; --", "app'@'%", "'", "{login}", true)
	f.Add("shipkeep_dump", "root", strings.Repeat("a", 42)+"\n", `\'`, false)
	quoted := regexp.MustCompile("`[^`\n]*`|'(?:[^'\\\\\n]|\\\\.)*'")
	scripts := func(mariadb bool, database, login, first, second string) (string, bool) {
		engine := mysqlEngine{mariadb: mariadb}
		set, err := databaseLogins(engine, database, logins(login, first, login, second))
		if err != nil {
			return "", false
		}
		fake := fakeEngineOf(answered("present", "unknown", "powers", "done"), answered("closed", "done"), answered("done"), answered("done"), answered("open", "done"))
		settings := &databaseSettings{engine: fake, poll: time.Nanosecond, ending: time.Second}
		if err := engine.configure(context.Background(), databaseClient{settings: settings, container: dbID, config: engine.client()}, database, set); err != nil {
			return err.Error(), true
		}
		return strings.Join(fake.inputs, ""), true
	}
	plain := map[bool]string{}
	for _, mariadb := range []bool{true, false} {
		text, _ := scripts(mariadb, "a", "b", dbPassword1, dbPassword2)
		plain[mariadb] = quoted.ReplaceAllString(text, "''")
	}
	f.Fuzz(func(t *testing.T, database, login, first, second string, mariadb bool) {
		text, accepted := scripts(mariadb, database, login, first, second)
		if !accepted {
			return
		}
		grammar := regexp.MustCompile(`^[a-z][a-z0-9_]{0,30}$`)
		if !grammar.MatchString(database) || !grammar.MatchString(login) || slices.Contains(refusedByMySQL, database) || slices.Contains(refusedByMySQL, login) || len(first) != 43 || len(second) != 43 || first == second {
			t.Fatalf("accepted %q of %q", login, database)
		}
		if got := quoted.ReplaceAllString(text, "''"); got != plain[mariadb] {
			t.Fatalf("other statements:\n%s", got)
		}
		if mariadb && (strings.Contains(text, first) || strings.Contains(text, second)) {
			t.Fatal("a password in MariaDB's scripts")
		}
	})
}
