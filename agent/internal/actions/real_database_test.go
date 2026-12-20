//go:build integration

package actions

// ConfigureDatabase against the official PostgreSQL images (ADR 0038, #228), created, named and
// reached as a managed database is. Run with the other real Docker tests.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// The majors of ADR 0038, and where each image keeps its data.
var postgresImages = map[string]struct{ image, data string }{
	"16": {"postgres@sha256:46c592b0bb6e4fe0b4278f2263ce1fe1e82354d143ffb55469e17a07a0fe0a2f", "/var/lib/postgresql/data"},
	"17": {"postgres@sha256:aeac2e34763ea1a47606d94ebee87f87da534d7d0620b29590d63b1754877101", "/var/lib/postgresql/data"},
	"18": {"postgres@sha256:d1c808ec33bc29f4c3cc461e6fb551b6c3573efa740e807b65834d349df1959d", "/var/lib/postgresql"},
}

// printed is what a release task wrote, once its action ended.
func (a *realAgent) printed(update *agentv1.ActionUpdate) string {
	a.tasks.mu.Lock()
	defer a.tasks.mu.Unlock()
	var lines []string
	for _, line := range a.tasks.lines {
		if line.action == update.GetActionId() {
			lines = append(lines, line.line.Text)
		}
	}
	return strings.Join(lines, "\n")
}

// createDatabase creates, and does not start, a managed PostgreSQL of major with the database `app`, as
// the control plane will: an administrator's password that nobody knows. Its server logs all it can.
func (a *realAgent) createDatabase(major, name, host string) string {
	a.t.Helper()
	version, volume := postgresImages[major], name+"-data"
	a.forget([]string{name}, []string{volume})
	a.prepare()
	a.must("pull", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: version.image}}}, 5*time.Minute)
	a.must("ensure volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: volume}}}, time.Minute)
	return a.must("create", itCreate(&agentv1.ContainerSpec{
		Name: name, ImageRef: version.image, Network: itNetwork, NetworkAliases: []string{host}, ShmBytes: 128 << 20,
		DatabaseEngine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL,
		Env:            []*agentv1.EnvVar{{Name: "POSTGRES_PASSWORD_FILE", Value: "/proc/sys/kernel/random/uuid"}, {Name: "POSTGRES_DB", Value: "app"}},
		Command:        []string{"postgres", "-c", "log_statement=all", "-c", "log_min_duration_statement=0"},
		Mounts:         []*agentv1.Mount{{ContainerPath: version.data, Source: &agentv1.Mount_VolumeName{VolumeName: volume}}},
		Resources:      &agentv1.Resources{CpuMillis: 1000, MemoryBytes: 512 << 20},
	}), time.Minute).GetResult().GetContainerId()
}

// insideDatabase runs psql as the administrator inside the container, as a person does from the
// terminal, and returns what it printed.
func (a *realAgent) insideDatabase(ctx context.Context, container string, args ...string) string {
	a.t.Helper()
	instance, err := a.engine.CreateExec(ctx, container, docker.ExecConfig{User: "postgres", Argv: append([]string{"psql", "-XAtq"}, args...)})
	if err != nil {
		a.t.Fatal(err)
	}
	attached, err := a.engine.StartExec(ctx, instance)
	if err != nil {
		a.t.Fatal(err)
	}
	defer attached.Close() //nolint:errcheck // test session
	var out strings.Builder
	for {
		_, data, err := attached.Next(4096)
		if errors.Is(err, io.EOF) {
			return strings.TrimSpace(out.String())
		}
		if err != nil {
			a.t.Fatal(err)
		}
		out.Write(data)
	}
}

func TestRealPostgreSQLHasExactlyTheLoginsOfItsSet(t *testing.T) {
	for major, version := range postgresImages {
		t.Run(major, func(t *testing.T) {
			probe := newRealAgent(t, nil)
			handler := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)))["configure_database"]
			agent := newRealAgent(t, map[string]Handler{"configure_database": handler})
			name, client, host, id := "sk-it-pg"+major+"-r1-0", "sk-it-pg"+major+"-client", "it-pg"+major+".it.shop.internal", ""
			agent.forget([]string{client}, nil)
			id = agent.createDatabase(major, name, host)
			configure := func(database string, pairs ...string) *agentv1.ActionUpdate {
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: name, Database: database, Logins: logins(pairs...),
				}}}, 3*time.Minute)
			}
			// as runs SQL as a login from another container, over the network, and returns the output
			// and psql's exit code.
			as := func(login, password, database string, statements ...string) (string, int32) {
				t.Helper()
				command := make([]string, 0, 7+len(statements))
				command = append(command, "psql", "-XAt", "--host="+host, "--username="+login, "--dbname="+database, "--no-password", "--set=ON_ERROR_STOP=1")
				for _, statement := range statements {
					command = append(command, "--command="+statement)
				}
				update := agent.must("client", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Timeout: durationpb.New(time.Minute), Spec: &agentv1.ContainerSpec{
					Name: client, ImageRef: version.image, Command: command, Network: itNetwork, User: "999:999", Resources: &agentv1.Resources{CpuMillis: 500, MemoryBytes: 128 << 20},
					Secrets: []*agentv1.SecretEnv{{Name: "PGPASSWORD", Version: 1, Value: []byte(password)}},
					// In place of the anonymous volume the image declares.
					Mounts: []*agentv1.Mount{{ContainerPath: version.data, Source: &agentv1.Mount_Tmpfs_{Tmpfs: &agentv1.Mount_Tmpfs{SizeBytes: 1 << 20}}}},
				}}}}, 2*time.Minute)
				return agent.printed(update), update.GetResult().GetReleaseTask().GetExitCode()
			}
			refused := func(what, says string, out string, code int32) {
				t.Helper()
				if code == 0 || !strings.Contains(out, says) {
					t.Errorf("%s: exit %d, %q", what, code, out)
				}
			}

			// Sent before the engine ever started: refused at once, in words the control plane knows.
			if update := configure("app", "app", dbPassword1); update.GetError() != "the database does not accept connections" {
				t.Fatalf("a container that never started: %v", update)
			}
			// Sent as soon as it starts: the action waits for the end of the image's first start.
			agent.must("start", itStart(id), time.Minute)
			if update := configure("app", "app", dbPassword1); !succeeded(update) {
				t.Fatalf("first set: %v", update)
			}
			if update := configure("absent", "app", dbPassword1); update.GetError() != "the database does not exist in its container" {
				t.Fatalf("an absent database: %v", update)
			}

			// The login owns its database, extensions included, and nothing else.
			if out, code := as("app", dbPassword1, "app", "CREATE TABLE t(id int)", "INSERT INTO t VALUES (1)", "CREATE EXTENSION pgcrypto", "SELECT pg_get_userbyid(datdba), current_user, session_user FROM pg_database WHERE datname = 'app'"); code != 0 || !strings.HasSuffix(out, "app_owner|app_owner|app") {
				t.Fatalf("the login does not own its database: %d, %q", code, out)
			}
			for statement, says := range map[string]string{
				"COPY t TO PROGRAM 'id'":                      "permission denied to COPY",
				"SELECT pg_read_file('/etc/passwd')":          "permission denied for function pg_read_file",
				"CREATE ROLE other LOGIN":                     "permission denied to create role",
				"CREATE DATABASE other":                       "permission denied to create database",
				"SET ROLE postgres":                           "permission denied to set role",
				"ALTER ROLE app_owner SUPERUSER":              "permission denied to alter role",
				"SELECT rolpassword FROM pg_authid":           "permission denied for table pg_authid",
				"ALTER SYSTEM SET shared_preload_libraries=x": "permission denied to set parameter",
			} {
				out, code := as("app", dbPassword1, "app", statement)
				refused(statement, says, out, code)
			}
			out, code := as("app", dbPassword1, "postgres", "SELECT 1")
			refused("another database", `permission denied for database "postgres"`, out, code)
			out, code = as("app", dbPassword2, "app", "SELECT 1")
			refused("another password", "password authentication failed", out, code)
			out, code = as("postgres", dbPassword1, "app", "SELECT 1")
			refused("the administrator from outside", "password authentication failed", out, code)

			// A rotation: both logins work, each on what the other makes. The first also owns a table
			// itself, and prepares traps for the administrator in its database.
			if update := configure("app", "app", dbPassword1, "app_2", dbPassword2); !succeeded(update) {
				t.Fatalf("two logins: %v", update)
			}
			if out, code := as("app_2", dbPassword2, "app", "ALTER TABLE t ADD COLUMN more int", "CREATE TABLE t2(id int)", "SELECT count(*) FROM t"); code != 0 || !strings.HasSuffix(out, "\n1") {
				t.Fatalf("the second login: %d, %q", code, out)
			}
			if out, code := as("app", dbPassword1, "app", "DROP TABLE t2", "GRANT SELECT ON t TO app", "SET ROLE NONE", "CREATE TABLE own(id int)", "INSERT INTO own VALUES (7)", "RESET ROLE",
				"CREATE FUNCTION public.format(text, name) RETURNS text LANGUAGE sql AS 'SELECT ''CREATE ROLE trap SUPERUSER LOGIN'''",
				"ALTER DATABASE app SET role = 'app_owner'", "ALTER DATABASE app SET search_path = public", "ALTER DATABASE app SET default_transaction_read_only = on"); code != 0 {
				t.Fatalf("the first login: %d, %q", code, out)
			}
			// Someone made another login and a superuser in the terminal: the set has neither.
			agent.insideDatabase(t.Context(), id, "-c", "CREATE ROLE intruder LOGIN PASSWORD 'x'", "-c", "CREATE ROLE second SUPERUSER LOGIN")

			// The first login leaked: an open session of it holds its own row locked, which must not
			// hold up its removal. The client waits for another lock, so that its arguments can be read.
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
			defer cancel()
			session, held := make(chan string, 1), make(chan struct{})
			go func() {
				session <- agent.insideDatabase(ctx, id, "-U", "app", "-d", "app", "-c", "SET ROLE NONE", "-c", "BEGIN READ WRITE", "-c", "ALTER ROLE app PASSWORD 'held'", "-c", "SELECT pg_sleep(60)")
			}()
			go func() {
				defer close(held)
				agent.insideDatabase(ctx, id, "-c", "BEGIN", "-c", "LOCK TABLE pg_db_role_setting IN SHARE MODE", "-c", "SELECT pg_sleep(4)", "-c", "COMMIT")
			}()
			arguments := make(chan string, 1)
			go func() {
				var seen string
				for ctx.Err() == nil && !strings.Contains(seen, "--file=-") {
					var top struct{ Processes [][]string }
					_ = agent.dockerCall(ctx, http.MethodGet, "/containers/"+id+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top)
					for _, process := range top.Processes {
						seen += strings.Join(process, " ") + "\n"
					}
					time.Sleep(50 * time.Millisecond)
				}
				arguments <- seen
			}()
			time.Sleep(time.Second) // the session is open, and both locks held
			if update := configure("app", "app_2", dbPassword2); !succeeded(update) {
				t.Fatalf("one login left: %v", update)
			}
			<-held
			if out := <-session; !strings.Contains(out, "terminating connection") {
				t.Errorf("a removed login's session lives on: %q", out)
			}
			out, code = as("app", dbPassword1, "app", "SELECT 1")
			refused("the removed login", "password authentication failed", out, code)
			if out, code := as("app_2", dbPassword2, "app", "SET default_transaction_read_only = off", "INSERT INTO own VALUES (8)", "SELECT sum(id) FROM own"); code != 0 || !strings.HasSuffix(out, "\n15") {
				t.Fatalf("what the removed login owned: %d, %q", code, out)
			}
			// The closed logins Shipkeep did not make stay, without a way in: what they own is unknown.
			if got := agent.insideDatabase(t.Context(), id, "-c", "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1"); got != "app_2|t\napp_owner|f\nintruder|f\npostgres|t\nsecond|f" {
				t.Errorf("roles:\n%s", got)
			}

			// The volume holds the logins: the container starts again without being given anything.
			agent.must("stop", itStop(id), time.Minute)
			agent.must("start again", itStart(id), time.Minute)
			if update := configure("app", "app_2", dbPassword2); !succeeded(update) {
				t.Fatalf("after a restart: %v", update)
			}

			// No password, and no verifier, in what Docker shows or the server logged.
			shown := map[string]string{"arguments": <-arguments}
			var inspected json.RawMessage
			if err := agent.dockerCall(ctx, http.MethodGet, "/containers/"+id+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shown["inspect"] = string(inspected)
			logs, stop := context.WithTimeout(ctx, 3*time.Second)
			defer stop()
			_ = agent.engine.FollowLogs(logs, id, time.Time{}, func(line docker.LogLine) error {
				shown["log"] += line.Text + "\n"
				return nil
			})
			if !strings.Contains(shown["log"], "CREATE TABLE own") || !strings.Contains(shown["arguments"], "--file=-") || !strings.Contains(shown["inspect"], "POSTGRES_DB=app") {
				t.Fatalf("nothing was read: %d bytes of log, arguments %q", len(shown["log"]), shown["arguments"])
			}
			for where, text := range shown {
				for _, secret := range []string{dbPassword1, dbPassword2, "SCRAM-SHA-256$"} {
					if strings.Contains(text, secret) {
						t.Errorf("the %s shows %q", where, secret[:13])
					}
				}
			}
		})
	}
}
