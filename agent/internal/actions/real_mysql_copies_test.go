//go:build integration

package actions

// DumpDatabase and RestoreDatabase against the official MySQL and MariaDB images and a real
// S3-compatible storage (ADR 0038, #229, #230). Run with the other real Docker tests; s3test says what
// names the storage.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// mysqlData is what an application may have, made under its login: rows of every byte that hardly
// compress, types that a text could change, a view, routines, a trigger and an event that carry their
// definer, and names that are SQL or a command of the client.
var mysqlData = []string{
	"CREATE TABLE numbers(id int PRIMARY KEY) ENGINE=InnoDB",
	"INSERT INTO numbers WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 40000) SELECT id FROM n",
	"CREATE TABLE filled(id int PRIMARY KEY, body blob, bits bit(13), words varchar(80), j json, at timestamp(6) NULL, price decimal(30,10), twice int GENERATED ALWAYS AS (id * 2) STORED, FOREIGN KEY (id) REFERENCES numbers(id))",
	"INSERT INTO filled(id, body, bits, words, j, at, price) SELECT id, CONCAT(RANDOM_BYTES(600), CHAR(0), CHAR(13), CHAR(10), CHAR(26), CHAR(39), CHAR(92)), id % 8000, 'caf\u00e9 \u65e5\u672c \U0001F600', '{\"a\": [1, \"\u00e9\"]}', '2026-12-19 10:11:12.123456', 12345678901234567890.0123456789 FROM numbers",
	"CREATE TABLE `b\n\\! touch /tmp/pwned\nsystem touch /tmp/pwned;\nx`(x int) COMMENT='c\n\\! touch /tmp/pwned\n*/ DROP TABLE filled; --'",
	"CREATE TABLE audit(n int)", "CREATE TABLE parted(x int) PARTITION BY HASH(x) PARTITIONS 4",
	"CREATE VIEW sums AS SELECT COUNT(*) AS n, SUM(LENGTH(body)) AS size FROM filled",
	"CREATE TRIGGER noted AFTER INSERT ON audit FOR EACH ROW SET @noted = NEW.n",
	"CREATE FUNCTION seven() RETURNS int DETERMINISTIC RETURN 7",
	"CREATE PROCEDURE said() SELECT 'touch /tmp/pwned' AS a",
	"CREATE EVENT hourly ON SCHEDULE EVERY 1 HOUR DO INSERT INTO audit VALUES (0)",
}

// mysqlFacts is what must be the same after a restore, the definers included.
var mysqlFacts = []string{
	"CHECKSUM TABLE filled, numbers", "SELECT * FROM sums", "SELECT SHA2(GROUP_CONCAT(SHA2(CONCAT_WS('|', body, bits + 0, words, j, at, price, twice), 256) ORDER BY id), 256) FROM filled WHERE id % 100 = 0",
	"SELECT table_type, COUNT(*), MAX(LENGTH(table_comment)) FROM information_schema.tables WHERE table_schema = 'app' GROUP BY table_type ORDER BY table_type",
	"SELECT routine_type, routine_name, definer, security_type FROM information_schema.routines WHERE routine_schema = 'app' ORDER BY routine_name",
	"SELECT trigger_name, definer FROM information_schema.triggers WHERE trigger_schema = 'app'", "SELECT event_name, definer, status FROM information_schema.events WHERE event_schema = 'app'",
	"SELECT table_name, definer, security_type FROM information_schema.views WHERE table_schema = 'app'", "SELECT seven()",
}

// breaking is a storage that breaks midway, once during returned, while the tool has more to print.
type breaking struct {
	*copier
	during func()
}

func (b *breaking) Upload(ctx context.Context, job transfer.Job, source transfer.Source) (transfer.Result, error) {
	return b.Client.Upload(ctx, job, func(ctx context.Context, archive io.Writer) error {
		return source(ctx, &breakingArchive{archive: archive, during: b.during})
	})
}

type breakingArchive struct {
	archive io.Writer
	size    int
	during  func()
}

func (b *breakingArchive) Write(data []byte) (int, error) {
	if b.size += len(data); b.size > 2<<20 {
		b.during()
		return 0, errors.New("the storage broke")
	}
	return b.archive.Write(data)
}

func TestRealMySQLAndMariaDBRestoreWhatWasDumpedAndNothingElse(t *testing.T) {
	for major, version := range mysqlImages {
		t.Run(major, func(t *testing.T) {
			t.Parallel() // each has its own containers, and most of the time is their first start
			control := s3test.New(t, "shipkeep/it-restore-"+major+".age")
			identity, err := age.GenerateHybridIdentity()
			if err != nil {
				t.Fatal(err)
			}
			probe, locks, logs := newRealAgent(t, nil), &intentlock.Locks{}, &bytes.Buffer{}
			said := io.MultiWriter(logs, os.Stderr)
			archiver := &copier{control: control, logs: said, midway: &midway{Client: transfer.New(control, slog.New(slog.NewTextHandler(said, nil)), netip.MustParsePrefix("127.0.0.0/8"))}}
			handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)), WithBackups(archiver), WithIntentLocks(locks))
			agent := newRealAgent(t, map[string]Handler{"configure_database": handlers["configure_database"], "dump_database": handlers["dump_database"], "restore_database": handlers["restore_database"]})
			engine := mysqlOf(major)
			source, target := "sk-it-from-"+major+"-r1-0", "sk-it-into-"+major+"-r1-0"
			ids := map[string]string{}
			configure := func(name string) {
				t.Helper()
				agent.must("configure", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
					Engine: version.engine, ContainerId: name, Database: "app", Logins: logins("app", dbPassword1),
				}}}, 3*time.Minute)
			}
			ids[source] = agent.createMysql(major, source, strings.TrimPrefix(source, "sk-")+".it.shop.internal")
			// As for a restore test: no network at all.
			ids[target] = agent.createMysqlOn(major, target, &agentv1.ContainerSpec{Scratch: true, RestartPolicy: &agentv1.RestartPolicy{Mode: agentv1.RestartPolicy_MODE_NEVER}})
			for _, name := range []string{source, target} {
				agent.must("start", itStart(ids[name]), time.Minute)
			}
			configure(source)
			asApp := func(name string, statements ...string) string {
				t.Helper()
				out, code := agent.inside(t.Context(), ids[name], docker.ExecConfig{User: "mysql", Argv: []string{engine.name(), "-uapp", "-p" + dbPassword1, "-BN", "--binary-mode", "--default-character-set=utf8mb4", "--database=app", "--execute=" + strings.Join(statements, ";\n")}})
				out = strings.TrimPrefix(out, "mysql: [Warning] Using a password on the command line interface can be insecure.\n")
				if code != 0 {
					t.Fatalf("as the application in %s: %d, %s", name, code, out)
				}
				return out
			}
			data := append([]string{engine.pick("SET SESSION cte_max_recursion_depth = 100000", "SET SESSION max_recursive_iterations = 100000")}, mysqlData...)
			switch {
			case engine.mariadb:
				data = append(data, "CREATE SEQUENCE tickets START WITH 5", "SELECT NEXTVAL(tickets) INTO @x", "CREATE TABLE history(x int) WITH SYSTEM VERSIONING")
			case major == "mysql97":
				data = append(data, "CREATE LIBRARY lib LANGUAGE JAVASCRIPT AS 'export function f() { return 1 }'")
			}
			asApp(source, data...)

			const backup = "019d0000-0000-7000-8000-0000000000b1"
			line := "shipkeep-backup 1 " + backup + " " + engine.name() + "-11.8 " + dumpNonce
			dump := func() *agentv1.ActionUpdate {
				t.Helper()
				control.Start()
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
					Engine: version.engine, ContainerId: source, Database: "app",
					S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), PartSizeBytes: 16 << 20, FirstLine: line},
				}}}, 5*time.Minute)
			}
			restoreAs := func(size uint64, sum string) *agentv1.ActionUpdate {
				archiver.size = int64(size) //nolint:gosec // an archive's size
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreDatabase{RestoreDatabase: &agentv1.RestoreDatabase{
					Engine: version.engine, ContainerId: target, Database: "app", ExpectedSizeBytes: size, ExpectedSha256: sum, Login: logins("app", dbPassword1)[0],
					S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Identity: identity.String(), PartSizeBytes: 16 << 20, FirstLine: line},
				}}}, 5*time.Minute)
			}
			stored := func() *agentv1.ActionUpdate {
				archive := control.Get()
				sum := sha256.Sum256(archive)
				return restoreAs(uint64(len(archive)), hex.EncodeToString(sum[:]))
			}
			sessions := func(name string) []string {
				return append(agent.sessionsOf(major, ids[name], "app", true), agent.sessionsOf(major, ids[name], mysqlReader, true)...)
			}
			accounts := func() string {
				return agent.asRoot(major, ids[target], "SELECT GROUP_CONCAT(user, '@', host ORDER BY user, host) FROM mysql.user", "SHOW GRANTS FOR app")
			}
			empty := func() {
				t.Helper()
				agent.asRoot(major, ids[target], "DROP DATABASE app", "CREATE DATABASE app")
			}
			// ended fails the test when a copy that failed left a session, a mark, or ran anything.
			ended := func(after string, name string) {
				t.Helper()
				if left := sessions(name); len(left) != 0 || locks.Copying(name) {
					t.Errorf("%s: sessions left: %v", after, left)
				}
				for _, name := range []string{source, target} {
					if files, _ := agent.inside(t.Context(), ids[name], docker.ExecConfig{User: "mysql", Argv: []string{"ls", "/tmp"}}); strings.Contains(files, "pwned") {
						t.Errorf("%s: a program ran in %s: %s", after, name, files)
					}
				}
			}
			compensated := func(what, says string, update *agentv1.ActionUpdate, name string) {
				t.Helper()
				if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != says {
					t.Errorf("%s: %v", what, update)
				}
				ended(what, name)
			}
			const dumpFailed, restoreFailed, denied = "the database's dump failed", "the database's restore failed", "the backup holds what only the engine's administrator may create"

			// A view of a table that is gone, which the engine keeps without a word, has its own reason.
			asApp(source, "CREATE TABLE gone(id int)", "CREATE VIEW broken AS SELECT * FROM gone", "DROP TABLE gone")
			compensated("a broken view", "a view of the database refers to something that no longer exists", dump(), source)
			asApp(source, "DROP VIEW broken")
			// Midway, the engine ends the session: no archive, and nothing left.
			archiver.midway.during = func() {
				agent.asRoot(major, ids[source], "KILL "+agent.sessionsOf(major, ids[source], mysqlReader, true)[0])
			}
			compensated("the engine ends the dump", dumpFailed, dump(), source)
			if control.Stored() {
				t.Fatal("a dump that failed left an archive")
			}

			// The storage breaks while the tool still runs, and the engine then refuses everyone, its
			// administrator included. The copy is over only once the engine answers and the session is gone.
			var refusing time.Time
			broken := &breaking{copier: archiver, during: func() {
				if len(agent.sessionsOf(major, ids[source], mysqlReader, true)) != 1 {
					t.Error("no dump is running")
				}
				// More sessions than the limit that is set then: the dump's own end makes no room either.
				var opening sync.WaitGroup
				for range 14 {
					opening.Go(func() {
						instance, err := agent.engine.CreateExec(t.Context(), ids[source], docker.ExecConfig{User: "mysql", Argv: []string{engine.name(), "-uroot", "--execute=SELECT SLEEP(20)"}})
						if err == nil {
							_, err = agent.engine.StartExec(t.Context(), instance)
						}
						if err != nil {
							t.Error(err)
						}
					})
				}
				opening.Wait()
				for since := time.Now(); len(agent.sessionsOf(major, ids[source], "root", true)) < 14; time.Sleep(50 * time.Millisecond) {
					if time.Since(since) > 10*time.Second {
						t.Error("the administrator's sessions do not open")
						return
					}
				}
				agent.asRoot(major, ids[source], "SET GLOBAL max_connections = 10")
				if said, code := agent.inside(t.Context(), ids[source], docker.ExecConfig{User: "mysql", Argv: []string{engine.name(), "-uroot", "--execute=SELECT 1"}}); code == 0 || !strings.Contains(said, "1040") {
					t.Errorf("the engine refuses nobody: %d, %s", code, said)
				}
				refusing = time.Now()
			}}
			agent.dispatcher.Handlers["dump_database"] = DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)), WithBackups(broken), WithIntentLocks(locks))["dump_database"]
			if update := dump(); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || time.Since(refusing) < 5*time.Second {
				t.Fatalf("an engine that refuses everyone: %v after %s", update, time.Since(refusing))
			}
			ended("an engine that refused everyone", source)
			agent.asRoot(major, ids[source], "SET GLOBAL max_connections = 151")
			agent.dispatcher.Handlers["dump_database"] = handlers["dump_database"]

			// The dump, while the application writes, and holds a transaction open.
			archiver.midway.during = func() { asApp(source, "INSERT INTO audit VALUES (1)", "CREATE TABLE later(id int)") }
			update := dump()
			archiver.midway.during = nil
			if !succeeded(update) {
				t.Fatalf("the dump: %v", update)
			}
			asApp(source, "DROP TABLE later", "DELETE FROM audit")
			result := update.GetResult().GetTransfer()
			// A table was made meanwhile: nobody can say whether the snapshot has it.
			if result.Tables != nil {
				t.Errorf("the dump counts %d tables", result.GetTables())
			}
			control.Complete(result.GetParts(), int64(result.GetSizeBytes())) //nolint:gosec // an archive's size
			good := control.Get()
			restore := func() *agentv1.ActionUpdate { return restoreAs(result.GetSizeBytes(), result.GetSha256()) }

			// Without its login, nothing can own what comes back.
			if update := restore(); update.GetError() != "the database does not accept connections" {
				t.Fatalf("a database nobody configured: %v", update)
			}
			configure(target)
			agent.holdsNothing(major, ids[target])
			configure(target)
			before := accounts()

			// The worst case, an archive made by someone who knows the backup's secret: what its SQL asks
			// for is refused as it is to the application. There is no transaction to undo what came before
			// it, so the database is not empty any more, and the next restore says so.
			plain := openArchive(t, identity, good)
			const holds = "the database already holds something"
			for number, hostile := range []struct{ statement, says string }{
				{"USE mysql; INSERT INTO user(user) VALUES ('evil');", denied},
				{"CREATE DEFINER=`root`@`localhost` TRIGGER evil BEFORE INSERT ON audit FOR EACH ROW SET @x = 1;", denied},
				{"SELECT 'x' INTO OUTFILE '/tmp/pwned';", restoreFailed},
				{"CREATE DEFINER=`root`@`localhost` PROCEDURE evil() SQL SECURITY DEFINER DROP DATABASE mysql;", denied},
				{"CREATE DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW evil AS SELECT 1;", denied},
				{"LOAD DATA INFILE '/etc/passwd' INTO TABLE audit;", restoreFailed},
				{"LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE audit;", restoreFailed},
				{"SET GLOBAL general_log_file = '/tmp/pwned';", denied},
				{"CREATE USER evil;", denied},
				{"GRANT ALL ON *.* TO CURRENT_USER;", restoreFailed},
				{"\\! touch /tmp/pwned\n;", restoreFailed},
				{"system touch /tmp/pwned\n;", restoreFailed},
				{"source /etc/passwd\n;", restoreFailed},
				{"tee /tmp/pwned\n;", restoreFailed},
				{"INSTALL PLUGIN evil SONAME 'evil.so';", denied},
			} {
				// The same refusals in each major: one of each engine goes through them all.
				if number > 1 && (major == "mysql84" || major == "mariadb118") {
					break
				}
				// The head of the dump alone, up to its first rows, then the statement, between two tables
				// that tell whether it was reached and whether anything came after it.
				head, _, _ := bytes.Cut(plain, []byte("INSERT INTO"))
				head = append(bytes.Clone(head), "\nUNLOCK TABLES;\nCREATE TABLE reached(n int);\n"+hostile.statement+"\nCREATE TABLE passed(n int);\n"...)
				control.Put(sealArchive(t, identity.Recipient(), head))
				update := stored()
				if hostile.says == restoreFailed && update.GetError() == denied {
					hostile.says = denied // each engine has its number for it
				}
				compensated(hostile.statement, hostile.says, update, target)
				if now := accounts(); now != before {
					t.Errorf("%s: accounts\n%s\nwere\n%s", hostile.statement, now, before)
				}
				if tables := agent.asRoot(major, ids[target], "SELECT GROUP_CONCAT(table_name) FROM information_schema.tables WHERE table_schema = 'app' AND table_name IN ('reached', 'passed')"); tables != "reached" {
					t.Errorf("%s: tables %s", hostile.statement, tables)
				}
				if number == 0 {
					compensated("after it", holds, stored(), target)
				}
				empty()
			}

			// Cut or killed midway, it leaves a part, and says it failed.
			control.Put(good[:len(good)/2])
			compensated("half an archive", "the archive is cut short, or was changed", stored(), target)
			empty()
			control.Put(good)
			archiver.during = func() {
				agent.asRoot(major, ids[target], "KILL "+agent.sessionsOf(major, ids[target], "app", true)[0])
			}
			compensated("the engine ends the restore", restoreFailed, restore(), target)
			empty()

			// The backup itself. Midway, what can be seen is read.
			shown := map[string]string{}
			archiver.during = func() {
				var top struct{ Processes [][]string }
				if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[target]+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top); err != nil {
					t.Error(err)
				}
				shown["arguments"] = fmt.Sprint(top.Processes)
				var inspected struct{ ExecIDs []string }
				if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[target]+"/json", &inspected); err != nil {
					t.Error(err)
				}
				for _, id := range inspected.ExecIDs {
					var exec json.RawMessage
					if err := agent.dockerCall(t.Context(), http.MethodGet, "/exec/"+id+"/json", &exec); err != nil {
						t.Error(err)
					}
					shown["exec"] += string(exec)
				}
			}
			update = restore()
			archiver.during = nil
			if got := update.GetResult().GetTransfer(); !succeeded(update) || got.GetSizeBytes() != result.GetSizeBytes() || got.GetSha256() != result.GetSha256() || got.GetParts() < 2 {
				t.Fatalf("update = %v", update)
			}
			ended("the restore", target)
			// What the application made: numbers, filled, the one with the hostile name, audit and parted.
			tables := uint32(5)
			if engine.mariadb {
				tables++ // history, and no sequence
			}
			if counted := update.GetResult().GetTransfer(); counted.Tables == nil || counted.GetTables() != tables {
				t.Errorf("%d tables came back, want %d", counted.GetTables(), tables)
			}
			had, has := asApp(source, mysqlFacts...), asApp(target, mysqlFacts...)
			if had != has || !strings.Contains(has, "40000\t") || strings.Count(has, "app@%") != 5 || !strings.Contains(has, "hourly\tapp@%\tENABLED") || !strings.HasSuffix(has, "\n7") {
				t.Fatalf("restored\n%s\nfrom\n%s", has, had)
			}
			if major == "mysql97" && agent.asRoot(major, ids[target], "SELECT library_name FROM information_schema.libraries WHERE library_schema = 'app'") != "lib" {
				t.Error("the library did not come back")
			}
			// The application works with it, under its login.
			if said := asApp(target, "INSERT INTO audit VALUES (4)", "ALTER TABLE audit ADD COLUMN more int", "SELECT @noted", "CALL said()"); said != "4\ntouch /tmp/pwned" {
				t.Fatalf("the application in its restored database: %s", said)
			}
			compensated("the same backup twice", holds, restore(), target)

			// Nothing secret in the process list, in what Docker shows, in the server's log or the agent's.
			var inspected json.RawMessage
			if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[target]+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shown["inspect"], shown["agent's log"] = string(inspected), logs.String()
			if !strings.Contains(shown["arguments"], "--skip-reconnect") || !strings.Contains(shown["exec"], "--skip-reconnect") {
				t.Fatalf("nothing was read: %q", shown["arguments"])
			}
			for where, text := range shown {
				for _, secret := range []string{dumpNonce, identity.String(), "AGE-SECRET-KEY", "X-Amz-Signature", dbPassword1, "MYSQL_PWD"} {
					if strings.Contains(text, secret) {
						t.Errorf("a secret in the %s", where)
					}
				}
			}
		})
	}
}

// holdsNothing: each kind of thing an application or a person can leave in the database of a container
// makes it one that is never restored into, and no restore runs under a login that is closed, or that
// someone gave a privilege of the server.
func (a *realAgent) holdsNothing(major, id string) {
	a.t.Helper()
	engine, login := mysqlOf(major), &databaseLogin{name: "app"}
	client := databaseClient{settings: &databaseSettings{engine: DockerExec(a.engine), poll: 10 * time.Millisecond, ending: 10 * time.Second}, container: id, config: engine.client()}
	says := func(what, want string) {
		a.t.Helper()
		var caused causeError
		_, err := engine.restore(a.t.Context(), client, databaseRestore{database: "app", login: login})
		if want == "" && err != nil || want != "" && (!errors.As(err, &caused) || caused.cause != want) {
			a.t.Errorf("%s: %v, want %q", what, err, want)
		}
	}
	says("an empty database", "")
	things := map[string]string{
		"TABLE a": "CREATE TABLE a(x int)", "VIEW b": "CREATE VIEW b AS SELECT 1", "FUNCTION c": "CREATE FUNCTION c() RETURNS int RETURN 1",
		"PROCEDURE d": "CREATE PROCEDURE d() SELECT 1", "EVENT e": "CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO DO 1",
	}
	if engine.mariadb {
		things["SEQUENCE s"] = "CREATE SEQUENCE s"
	} else if major == "mysql97" {
		things["LIBRARY l"] = "CREATE LIBRARY l LANGUAGE JAVASCRIPT AS 'x'"
	}
	for thing, create := range things {
		a.asRoot(major, id, "USE app", create)
		says("with "+thing, causeDatabaseNotEmpty)
		a.asRoot(major, id, "USE app", "DROP "+thing)
	}
	says("emptied again", "")
	a.asRoot(major, id, "GRANT FILE ON *.* TO app")
	says("a login with a privilege of the server", causeDatabaseNotReady)
	a.asRoot(major, id, "ALTER USER app ACCOUNT LOCK")
	says("a closed login", causeDatabaseNotReady)
	login.name = "other"
	says("a login that does not exist", causeDatabaseNotReady)
}
