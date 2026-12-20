//go:build integration

package actions

// RestoreDatabase against the official PostgreSQL images and a real S3-compatible storage (ADR 0038,
// #230): what DumpDatabase sent comes back in another container, and nothing else ever does. Run with
// the other real Docker tests; s3test says what names the storage.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// copier sends with one signer and reads with another, as the gateway's call does for each kind of
// action. during runs once a restore was given some of its backup, with more to come.
type copier struct {
	*midway
	control *s3test.ControlPlane
	// size is the archive's, as the action gives it.
	size   int64
	logs   io.Writer
	during func()
}

func (c *copier) Download(ctx context.Context, restore transfer.Restore, sink transfer.Sink) (transfer.Result, error) {
	reader := s3test.Reader{ControlPlane: c.control, Size: c.size, PartSize: 16 << 20}
	client := transfer.New(reader, slog.New(slog.NewTextHandler(c.logs, nil)), netip.MustParsePrefix("127.0.0.0/8"))
	return client.Download(ctx, restore, func(ctx context.Context, archive io.ReadCloser) error {
		return sink(ctx, &watchedArchive{ReadCloser: archive, during: c.during})
	})
}

type watchedArchive struct {
	io.ReadCloser
	size   int
	during func()
}

func (w *watchedArchive) Read(p []byte) (int, error) {
	n, err := w.ReadCloser.Read(p)
	if w.size += n; w.size > 2<<20 && w.during != nil {
		during := w.during
		w.during = nil
		during()
	}
	return n, err
}

// applicationData is what an application may have, made under its login: rows that hardly compress, an extension, a large
// object, a table whose policies hide its rows even from its owner, names that are SQL or a command of
// psql, and a function with a name the tools use.
var applicationData = []string{
	"CREATE EXTENSION pgcrypto", "COMMENT ON EXTENSION pgcrypto IS 'the application said so'",
	"CREATE TABLE rows AS SELECT g AS id, encode(gen_random_bytes(600), 'base64') AS body FROM generate_series(1, 60000) g",
	"ALTER TABLE rows ADD PRIMARY KEY (id)", "COMMENT ON TABLE rows IS '" + strings.Repeat("x", 200) + "'",
	"SELECT lo_from_bytea(4242, string_agg(gen_random_bytes(1000), ''::bytea)) FROM generate_series(1, 3000)",
	"CREATE TABLE hidden(id int GENERATED ALWAYS AS IDENTITY)", "INSERT INTO hidden DEFAULT VALUES", "INSERT INTO hidden DEFAULT VALUES",
	"ALTER TABLE hidden ENABLE ROW LEVEL SECURITY", "ALTER TABLE hidden FORCE ROW LEVEL SECURITY",
	`CREATE TABLE "a""; DROP TABLE rows; --"(x text)`,
	"DO $$ BEGIN EXECUTE format('CREATE TABLE %I(x text)', E'b\\n\\\\! touch /tmp/pwned\\nCOPY a TO PROGRAM ''id'';\\n--'); END $$",
	"CREATE FUNCTION public.set_config(text, text, boolean) RETURNS text LANGUAGE sql AS 'SELECT (1/0)::text'",
	"CREATE SCHEMA billing", "CREATE VIEW billing.sums AS SELECT count(*) FROM public.rows",
	"ALTER DATABASE app SET role = 'app_owner'", "ALTER DATABASE app SET statement_timeout = '1ms'",
}

// applicationFacts is what must be the same after a restore, the owner of everything included.
const applicationFacts = `SELECT (SELECT md5(string_agg(id || body, '' ORDER BY id)) FROM public.rows), (SELECT count(*) FROM public.rows), md5(lo_get(4242)), (SELECT count(*) FROM public.hidden),
	(SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension), (SELECT string_agg(DISTINCT pg_get_userbyid(relowner), ',') FROM pg_class WHERE relnamespace IN ('public'::regnamespace, 'billing'::regnamespace)),
	(SELECT pg_get_userbyid(lomowner) FROM pg_largeobject_metadata WHERE oid = 4242), (SELECT pg_get_userbyid(extowner) FROM pg_extension WHERE extname = 'pgcrypto'), (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'billing'),
	(SELECT count(*) FROM pg_class WHERE relname LIKE 'a"; DROP%' OR relname LIKE E'b\n%'), (SELECT relforcerowsecurity FROM pg_class WHERE relname = 'hidden'), (SELECT count(*) FROM pg_proc WHERE proname = 'set_config'), (SELECT * FROM billing.sums)`

func TestRealPostgreSQLRestoresWhatWasDumpedAndNothingElse(t *testing.T) {
	for major := range postgresImages {
		t.Run(major, func(t *testing.T) {
			control := s3test.New(t, "shipkeep/it-restore-pg"+major+".age")
			identity, err := age.GenerateHybridIdentity()
			if err != nil {
				t.Fatal(err)
			}
			probe, locks, logs := newRealAgent(t, nil), &intentlock.Locks{}, &bytes.Buffer{}
			said := io.MultiWriter(logs, os.Stderr)
			archiver := &copier{control: control, logs: said, midway: &midway{Client: transfer.New(control, slog.New(slog.NewTextHandler(said, nil)), netip.MustParsePrefix("127.0.0.0/8"))}}
			handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)), WithBackups(archiver), WithIntentLocks(locks))
			agent := newRealAgent(t, map[string]Handler{"configure_database": handlers["configure_database"], "dump_database": handlers["dump_database"], "restore_database": handlers["restore_database"]})
			source, target := "sk-it-from"+major+"-r1-0", "sk-it-into"+major+"-r1-0"
			ids := map[string]string{}
			configure := func(name string) {
				t.Helper()
				agent.must("configure", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: name, Database: "app", Logins: logins("app", dbPassword1),
				}}}, 3*time.Minute)
			}
			for _, name := range []string{source, target} {
				ids[name] = agent.createDatabase(major, name, strings.TrimPrefix(name, "sk-")+".it.shop.internal")
				agent.must("start", itStart(ids[name]), time.Minute)
			}
			configure(source)
			inside := func(name string, statements ...string) string {
				t.Helper()
				return agent.insideDatabase(t.Context(), ids[name], commands([]string{"-d", "app"}, append([]string{"SET ROLE NONE", "SET statement_timeout = 0"}, statements...)...)...)
			}
			if said := agent.insideDatabase(t.Context(), ids[source], commands([]string{"-U", "app", "-d", "app"}, applicationData...)...); said != "4242" {
				t.Fatalf("the database to dump: %s", said)
			}

			const backup = "019d0000-0000-7000-8000-0000000000b1"
			line := func(id, nonce string) string { return "shipkeep-backup 1 " + id + " postgresql-" + major + " " + nonce }
			dump := func(line string) *agentv1.ActionResult_TransferResult {
				t.Helper()
				control.Start()
				result := agent.must("dump", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: source, Database: "app",
					S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), PartSizeBytes: 16 << 20, FirstLine: line},
				}}}, 5*time.Minute).GetResult().GetTransfer()
				control.Complete(result.GetParts(), int64(result.GetSizeBytes())) //nolint:gosec // an archive's size
				return result
			}
			restoreAs := func(size uint64, sum string) *agentv1.ActionUpdate {
				archiver.size = int64(size) //nolint:gosec // an archive's size
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreDatabase{RestoreDatabase: &agentv1.RestoreDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: target, Database: "app", ExpectedSizeBytes: size, ExpectedSha256: sum,
					ConfirmationToken: wellformed,
					S3Target:          &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Identity: identity.String(), PartSizeBytes: 16 << 20, FirstLine: line(backup, dumpNonce)},
				}}}, 5*time.Minute)
			}
			// stored restores what the bucket holds now, as if its size and SHA-256 had been recorded.
			stored := func() *agentv1.ActionUpdate {
				archive := control.Get()
				sum := sha256.Sum256(archive)
				return restoreAs(uint64(len(archive)), hex.EncodeToString(sum[:]))
			}
			// untouched fails the test when a refused restore left anything, or ran anything.
			untouched := func(after string) {
				t.Helper()
				if held := inside(target, strings.TrimSuffix(strings.TrimSpace(postgresHolds), ` AS holding \gset`)); held != "f" {
					t.Errorf("%s: the database holds something: %s", after, held)
				}
				if roles := inside(target, "SELECT string_agg(rolname || rolsuper || rolcreaterole, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_'"); roles != "appfalsefalse,app_ownerfalsefalse,postgrestruetrue" {
					t.Errorf("%s: roles %s", after, roles)
				}
				// PostgreSQL's own workers come and go.
				if left := inside(target, "SELECT string_agg(usename || ' ' || application_name || ' ' || coalesce(state, ''), ',') FROM pg_stat_activity WHERE datname = 'app' AND backend_type = 'client backend' AND pid <> pg_backend_pid()"); left != "" || locks.Copying(target) {
					t.Errorf("%s: a session is left: %s", after, left)
				}
				for _, name := range []string{source, target} {
					if pwned := inside(name, "SELECT count(*) FROM pg_ls_dir('/tmp') f WHERE f ~ 'pwned'"); pwned != "0" {
						t.Errorf("%s: a program ran in %s", after, name)
					}
				}
			}
			refused := func(what, says string, update *agentv1.ActionUpdate) {
				t.Helper()
				if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != says {
					t.Errorf("%s: %v", what, update)
				}
				untouched(what)
			}

			old := line("019d0000-0000-7000-8000-0000000000b0", strings.Repeat("0", 64))
			dump(old)
			older := control.Get()
			result := dump(line(backup, dumpNonce))
			good := control.Get()
			restore := func() *agentv1.ActionUpdate { return restoreAs(result.GetSizeBytes(), result.GetSha256()) }

			// Without its logins, nothing can own what comes back.
			if update := restore(); update.GetError() != "the database does not accept connections" {
				t.Fatalf("a database nobody configured: %v", update)
			}
			configure(target)

			// Another archive of the same target: not a byte of it reaches the engine.
			control.Put(older)
			refused("an older archive", "the archive in the bucket is not this backup's", stored())
			refused("an older archive, by the recorded size", "the archive in the bucket is not this backup's", restore())
			// Cut or changed, it fails on the way, and nothing of it stays.
			control.Put(good[:len(good)-1])
			refused("an archive cut by a byte", "the archive is cut short, or was changed", stored())
			control.Put(good[:len(good)/2])
			refused("half an archive", "the archive is cut short, or was changed", stored())
			changed := bytes.Clone(good)
			changed[len(changed)-5] ^= 1
			control.Put(changed)
			refused("an archive changed at its end", "the archive is cut short, or was changed", restore())

			// The worst case, an archive made by someone who knows the backup's secret: what its SQL asks
			// for is refused as it is to the application, and all of it is undone.
			plain := openArchive(t, identity, good)
			comment := []byte("COMMENT ON TABLE public.rows IS '" + strings.Repeat("x", 200) + "';")
			if bytes.Count(plain, comment) != 1 {
				t.Fatal("the dump holds no statement to replace")
			}
			const denied, broken = "the backup holds what only the engine's administrator may create", "the database's restore failed"
			for number, hostile := range []struct{ statement, says string }{
				{"COPY (SELECT 1) TO PROGRAM 'touch /tmp/pwned';", denied},
				{"SET ROLE postgres; CREATE ROLE evil SUPERUSER;", denied},
				{"SET ROLE NONE; SELECT pg_terminate_backend(pg_backend_pid());", broken},
				{"COPY public.rows FROM PROGRAM 'touch /tmp/pwned';", denied},
				{"COPY (SELECT 1) TO '/tmp/pwned';", denied},
				{"SET SESSION AUTHORIZATION postgres;", denied},
				{"RESET ROLE; ALTER ROLE app SUPERUSER;", denied},
				{"CREATE ROLE evil LOGIN;", denied},
				{"CREATE LANGUAGE c;", broken},
				{"SET application_name = 'x'; SELECT 1/0;", broken},
				{"\\! touch /tmp/pwned\n\\connect postgres\n", broken},
				{"DO $$ BEGIN EXECUTE 'CREATE EXTENSION pg_stat_statements SCHEMA public'; END $$;", denied},
				{"SELECT lo_export(4242, '/tmp/pwned');", denied},
				{"ALTER SYSTEM SET archive_command = 'touch /tmp/pwned';", broken},
				{"CREATE FUNCTION public.f() RETURNS int LANGUAGE c AS '/tmp/evil.so', 'f';", denied},
				{"ALTER DATABASE app OWNER TO postgres;", broken},
			} {
				// The same refusals in each major: one goes through them all.
				if number > 2 && major != "18" {
					break
				}
				archive := bytes.Replace(plain, comment, append([]byte(hostile.statement), bytes.Repeat([]byte(" "), len(comment)-len(hostile.statement))...), 1)
				control.Put(sealArchive(t, identity.Recipient(), archive))
				refused(hostile.statement, hostile.says, stored())
			}

			// Midway, every way a restore can end without its archive's fault.
			control.Put(good)
			for name, during := range map[string]func(){
				"the engine closes the session": func() {
					inside(target, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name LIKE 'shipkeep-restore-%'")
				},
				"pg_restore is killed": func() {
					instance, err := agent.engine.CreateExec(t.Context(), ids[target], docker.ExecConfig{User: "postgres", Argv: []string{"sh", "-c", `for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = pg_restore ] && kill -9 ${p#/proc/}; done`}})
					if err != nil {
						t.Fatal(err)
					}
					if _, err := agent.engine.StartExec(t.Context(), instance); err != nil {
						t.Fatal(err)
					}
				},
			} {
				archiver.during = during
				refused(name, broken, restore())
			}
			archiver.during = func() {
				if err := agent.engine.StopContainer(t.Context(), ids[target], 5); err != nil {
					t.Error(err)
				}
			}
			if update := restore(); update.GetError() != broken {
				t.Fatalf("the container is stopped: %v", update)
			}
			agent.must("start again", itStart(ids[target]), time.Minute)
			configure(target)
			untouched("the container is stopped")

			// The backup itself, after all of that, in the same database. Midway, what can be seen is read.
			shown := map[string]string{}
			archiver.during = func() {
				var top struct{ Processes [][]string }
				if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[target]+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top); err != nil {
					t.Error(err)
				}
				shown["arguments"] = fmt.Sprint(top.Processes)
			}
			update := restore()
			archiver.during = nil
			if got := update.GetResult().GetTransfer(); !succeeded(update) || got.GetSizeBytes() != result.GetSizeBytes() || got.GetSha256() != result.GetSha256() || got.GetParts() < 3 {
				t.Fatalf("update = %v", update)
			}
			before, after := inside(source, applicationFacts), inside(target, applicationFacts)
			if before != after || !strings.Contains(after, "|60000|") || !strings.HasSuffix(after, "|2|pgcrypto,plpgsql|app_owner|app_owner|app_owner|app_owner|2|t|2|60000") {
				t.Fatalf("restored\n%s\nfrom\n%s", after, before)
			}
			// The application works with it, under its login.
			if said := agent.insideDatabase(t.Context(), ids[target], commands([]string{"-U", "app", "-d", "app"}, "INSERT INTO rows VALUES (60001, '')", "DELETE FROM rows WHERE id > 59999", "ALTER TABLE rows ADD COLUMN more int", "SELECT count(*) FROM rows")...); said != "59999" {
				t.Fatalf("the application in its restored database: %s", said)
			}

			// A second time, over what is there now: refused, whatever token it carries.
			// Nobody at work in it notices.
			working, err := agent.engine.CreateExec(t.Context(), ids[target], docker.ExecConfig{User: "postgres", Argv: []string{"psql", "-XAtq", "-U", "app", "-d", "app", "-c", "SELECT pg_sleep(30)"}})
			if err != nil {
				t.Fatal(err)
			}
			session, err := agent.engine.StartExec(t.Context(), working)
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close() //nolint:errcheck // test session
			const atWork = "SELECT count(*) FROM pg_stat_activity WHERE datname = 'app' AND query = 'SELECT pg_sleep(30)'"
			for range 50 {
				if inside(target, atWork) == "1" {
					break
				}
				time.Sleep(100 * time.Millisecond)
			}
			const holds = "the database already holds something"
			if update := restore(); update.GetError() != holds || inside(target, atWork) != "1" || inside(target, "SELECT count(*) FROM public.rows") != "59999" {
				t.Fatalf("the same backup twice: %v", update)
			}

			// Nothing secret in the process list, in what Docker shows, in the server's log or the agent's.
			var inspected json.RawMessage
			if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[target]+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shown["inspect"], shown["agent's log"] = string(inspected), logs.String()
			read, stop := context.WithTimeout(t.Context(), 3*time.Second)
			defer stop()
			_ = agent.engine.FollowLogs(read, ids[target], time.Time{}, func(line docker.LogLine) error { shown["server's log"] += line.Text + "\n"; return nil })
			if !strings.Contains(shown["arguments"], "pg_restore --format=custom") || !strings.Contains(shown["server's log"], "CREATE TABLE public.rows") {
				t.Fatalf("nothing was read: %q", shown["arguments"])
			}
			for where, text := range shown {
				for _, secret := range []string{dumpNonce, identity.String(), "AGE-SECRET-KEY", "X-Amz-Signature", dbPassword1} {
					if strings.Contains(text, secret) {
						t.Errorf("a secret in the %s", where)
					}
				}
			}
		})
	}
}

// TestRealPostgreSQLHoldingNothing: each kind of object an application or an administrator can leave
// makes a database one that is never restored into.
func TestRealPostgreSQLHoldingNothing(t *testing.T) {
	for major := range postgresImages {
		t.Run(major, func(t *testing.T) {
			probe := newRealAgent(t, nil)
			agent := newRealAgent(t, map[string]Handler{"configure_database": DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)))["configure_database"]})
			name := "sk-it-holds" + major + "-r1-0"
			id := agent.createDatabase(major, name, "it-holds"+major+".it.shop.internal")
			agent.must("start", itStart(id), time.Minute)
			agent.must("configure", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
				Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: name, Database: "app", Logins: logins("app", dbPassword1, "app_next", dbPassword2),
			}}}, 3*time.Minute)
			ask := func() string {
				t.Helper()
				settings := databaseSettings{engine: DockerExec(agent.engine), timeout: time.Minute, readiness: time.Minute, poll: time.Second, ending: 10 * time.Second}
				output, code, err := settings.run(t.Context(), id, postgresClient(), []byte(postgresEmpty("app")), maxDatabaseOutput)
				if err != nil || code != 0 {
					t.Fatalf("%q, code %d, %v", output, code, err)
				}
				return strings.TrimSpace(output)
			}
			if said := ask(); said != "login app" {
				t.Fatalf("a new database: %q", said)
			}
			for _, object := range []string{
				"TABLE x(a int)|TABLE x", "SEQUENCE x|SEQUENCE x", "VIEW x AS SELECT 1|VIEW x", "SCHEMA x|SCHEMA x", "TYPE x AS ENUM ('a')|TYPE x", "DOMAIN x AS int|DOMAIN x",
				"FUNCTION x() RETURNS int LANGUAGE sql AS 'SELECT 1'|FUNCTION x", "EXTENSION pgcrypto|EXTENSION pgcrypto",
				"OPERATOR ### (LEFTARG = int, RIGHTARG = int, FUNCTION = int4pl)|OPERATOR ### (int, int)", "COLLATION x (LOCALE = 'C')|COLLATION x",
				"TEXT SEARCH CONFIGURATION x (COPY = simple)|TEXT SEARCH CONFIGURATION x", "FOREIGN DATA WRAPPER x|FOREIGN DATA WRAPPER x", "PUBLICATION x|PUBLICATION x",
				"CAST (int AS inet) WITH INOUT|CAST (int AS inet)",
			} {
				create, drop, _ := strings.Cut(object, "|")
				agent.insideDatabase(t.Context(), id, "-d", "app", "-v", "ON_ERROR_STOP=1", "-c", "CREATE "+create)
				if said := ask(); said != "holding" {
					t.Errorf("%s: %q", create, said)
				}
				agent.insideDatabase(t.Context(), id, "-d", "app", "-v", "ON_ERROR_STOP=1", "-c", "DROP "+drop)
				if said := ask(); said != "login app" {
					t.Fatalf("after the drop of %s: %q", drop, said)
				}
			}
			agent.insideDatabase(t.Context(), id, "-U", "app", "-d", "app", "-c", "SELECT lo_create(7)")
			if said := ask(); said != "holding" {
				t.Errorf("a large object: %q", said)
			}
			// What a session keeps for itself alone is nothing: it goes a moment after its client has left.
			agent.insideDatabase(t.Context(), id, "-U", "app", "-d", "app", "-c", "SELECT lo_unlink(7)", "-c", "CREATE TEMPORARY TABLE x(a int)")
			said := ask()
			for try := 0; said == "holding" && try < 20; try++ {
				time.Sleep(250 * time.Millisecond)
				said = ask()
			}
			if said != "login app" {
				t.Errorf("after a temporary table: %q", said)
			}
		})
	}
}

// commands are psql's arguments for statements, which stop at the first error.
func commands(options []string, statements ...string) []string {
	arguments := append(make([]string, 0, len(options)+2+2*len(statements)), options...)
	arguments = append(arguments, "-v", "ON_ERROR_STOP=1")
	for _, statement := range statements {
		arguments = append(arguments, "-c", statement)
	}
	return arguments
}

// openArchive is what an archive holds, its first line included.
func openArchive(t *testing.T, identity age.Identity, archive []byte) []byte {
	t.Helper()
	opened, err := age.Decrypt(bytes.NewReader(archive), identity)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := io.ReadAll(opened)
	if err != nil {
		t.Fatal(err)
	}
	return plain
}

// sealArchive is an archive of plain, its first line included.
func sealArchive(t *testing.T, recipient age.Recipient, plain []byte) []byte {
	t.Helper()
	var sealed bytes.Buffer
	archive, err := age.Encrypt(&sealed, recipient)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return sealed.Bytes()
}
