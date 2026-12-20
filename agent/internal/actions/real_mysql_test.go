//go:build integration

package actions

// ConfigureDatabase against the official MySQL and MariaDB images (ADR 0038, #228), created, named
// and reached as a managed database is. Run with the other real Docker tests.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// mysqlImages are the majors of ADR 0038.
var mysqlImages = map[string]struct {
	engine agentv1.DatabaseEngine
	image  string
}{
	"mysql84":    {agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL, "mysql@sha256:2eefa37102820b382a2655dd5f0d3c237dc9e7101881cf8606f0552b134676ac"},
	"mysql97":    {agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL, "mysql@sha256:2649e23cc0ddb47550b1d4159662390e43a2326a190ae40365479ef94bded9c0"},
	"mariadb118": {agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB, "mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8"},
	"mariadb123": {agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB, "mariadb@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021"},
}

// createMysql creates, and does not start, a managed MySQL or MariaDB with the database `app`, as the
// control plane will: an administrator without a password, reached from inside alone. Its server logs
// every statement.
func (a *realAgent) createMysql(major, name, host string) string {
	a.t.Helper()
	return a.createMysqlOn(major, name, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{host}})
}

// createMysqlOn does it with what spec says of the network; a scratch one has none (ADR 0038, section 7).
func (a *realAgent) createMysqlOn(major, name string, spec *agentv1.ContainerSpec) string {
	a.t.Helper()
	version, volume := mysqlImages[major], name+"-data"
	a.forget([]string{name}, []string{volume})
	a.prepare()
	a.must("pull", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: version.image}}}, 5*time.Minute)
	a.must("ensure volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: volume, Scratch: spec.GetScratch()}}}, time.Minute)
	options := []string{"--local-infile=0", "--max-allowed-packet=1G", "--general-log=1", "--general-log-file=/var/lib/mysql/all.log"}
	env := []*agentv1.EnvVar{{Name: "MYSQL_ALLOW_EMPTY_PASSWORD", Value: "yes"}, {Name: "MYSQL_ROOT_HOST", Value: "localhost"}, {Name: "MYSQL_DATABASE", Value: "app"}}
	command := []string{"mysqld", "--skip-log-bin", "--mysqlx=OFF"}
	if version.engine == agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB {
		env = []*agentv1.EnvVar{{Name: "MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", Value: "1"}, {Name: "MARIADB_ROOT_HOST", Value: "localhost"}, {Name: "MARIADB_DATABASE", Value: "app"}}
		command = []string{"mariadbd"}
	}
	spec.Name, spec.ImageRef, spec.DatabaseEngine, spec.Env = name, version.image, version.engine, env
	spec.Command = slices.Concat(command, options)
	spec.Mounts = []*agentv1.Mount{{ContainerPath: "/var/lib/mysql", Source: &agentv1.Mount_VolumeName{VolumeName: volume}}}
	spec.Resources = &agentv1.Resources{CpuMillis: 2000, MemoryBytes: 1 << 30}
	return a.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
}

// inside runs a program in a container, as a person does from the terminal, and returns what it
// printed and its exit code.
func (a *realAgent) inside(ctx context.Context, container string, config docker.ExecConfig) (string, int) {
	a.t.Helper()
	instance, err := a.engine.CreateExec(ctx, container, config)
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
			break
		}
		if err != nil {
			a.t.Fatal(err)
		}
		out.Write(data)
	}
	for {
		state, err := a.engine.InspectExec(ctx, instance.ID)
		if err != nil {
			a.t.Fatal(err)
		}
		if state.Exited {
			return strings.TrimSpace(out.String()), state.ExitCode
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// asRoot runs statements as the administrator inside the container.
func (a *realAgent) asRoot(major, container string, statements ...string) string {
	a.t.Helper()
	out, code := a.inside(a.t.Context(), container, docker.ExecConfig{User: "mysql", Argv: []string{mysqlOf(major).name(), "-uroot", "-BN", "--execute=" + strings.Join(statements, "; ")}})
	if code != 0 {
		a.t.Fatalf("as the administrator: %d, %s", code, out)
	}
	return out
}

// sessionsOf are the sessions of user, as the administrator sees them: from anywhere, or from inside.
func (a *realAgent) sessionsOf(major, container, user string, inside bool) []string {
	a.t.Helper()
	sessions, read := mysqlSessionsIn(a.asRoot(major, container, "SHOW PROCESSLIST") + "\ndone\n")
	if !read {
		a.t.Fatal("the list of sessions is not read")
	}
	var ids []string
	for _, session := range sessions {
		if session.user == user && (session.inside() || !inside) {
			ids = append(ids, session.id)
		}
	}
	return ids
}

func mysqlOf(major string) mysqlEngine {
	return mysqlEngine{mariadb: mysqlImages[major].engine == agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB}
}

func TestRealMySQLAndMariaDBHaveExactlyTheLoginOfTheirSet(t *testing.T) {
	for major, version := range mysqlImages {
		t.Run(major, func(t *testing.T) {
			t.Parallel() // each has its own containers, and most of the time is their first start
			probe := newRealAgent(t, nil)
			handler := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)))["configure_database"]
			agent := newRealAgent(t, map[string]Handler{"configure_database": handler})
			name, client, host := "sk-it-"+major+"-r1-0", "sk-it-"+major+"-client", "it-"+major+".it.shop.internal"
			agent.forget([]string{client}, nil)
			id := agent.createMysql(major, name, host)
			program := mysqlOf(major).name()
			configure := func(database string, passwords ...string) *agentv1.ActionUpdate {
				pairs := make([]string, 0, 2*maxDatabaseLogins)
				for _, password := range passwords {
					pairs = append(pairs, "app", password)
				}
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
					Engine: version.engine, ContainerId: name, Database: database, Logins: logins(pairs...),
				}}}, 3*time.Minute)
			}
			arguments := func(login, database string, statements ...string) []string {
				command := []string{program, "--no-defaults", "--host=" + host, "--user=" + login, "-BN", "--local-infile=1", "--database=" + database, "--execute=" + strings.Join(statements, "; ")}
				if program == "mariadb" {
					command = append(command, "--skip-ssl") // its client wants a certificate it can check
				}
				return command
			}
			// elsewhere runs SQL as a login from another container; as does it over the network too, from
			// the database's own one, which takes no time.
			elsewhere := func(login, password string, statements ...string) (string, int) {
				t.Helper()
				update := agent.must("client", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Timeout: durationpb.New(time.Minute), Spec: &agentv1.ContainerSpec{
					Name: client, ImageRef: version.image, Command: arguments(login, "app", statements...), Network: itNetwork, User: "999:999", Resources: &agentv1.Resources{CpuMillis: 500, MemoryBytes: 128 << 20},
					Secrets: []*agentv1.SecretEnv{{Name: "MYSQL_PWD", Version: 1, Value: []byte(password)}},
					// In place of the anonymous volume the image declares.
					Mounts: []*agentv1.Mount{{ContainerPath: "/var/lib/mysql", Source: &agentv1.Mount_Tmpfs_{Tmpfs: &agentv1.Mount_Tmpfs{SizeBytes: 1 << 20}}}},
				}}}}, 2*time.Minute)
				return agent.printed(update), int(update.GetResult().GetReleaseTask().GetExitCode())
			}
			as := func(login, password, database string, statements ...string) (string, int) {
				t.Helper()
				return agent.inside(t.Context(), id, docker.ExecConfig{User: "mysql", Argv: arguments(login, database, statements...), Env: []secret.String{secret.NewString("MYSQL_PWD=" + password)}})
			}
			refusal := regexp.MustCompile(`(?i)ERROR [0-9]+ .*(denied|disabled|is locked|not allowed|doesn't have)`)
			refused := func(what, out string, code int) {
				t.Helper()
				if code == 0 || !refusal.MatchString(out) {
					t.Errorf("%s: exit %d, %q", what, code, out)
				}
			}
			// hold opens a session of the login that stays in one statement, and says when it ended.
			hold := func(password, statement string) <-chan string {
				t.Helper()
				before := len(agent.sessionsOf(major, id, "app", false))
				ended := make(chan string, 1)
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
				t.Cleanup(cancel)
				instance, err := agent.engine.CreateExec(ctx, id, docker.ExecConfig{User: "mysql", Argv: []string{program, "-uapp", "-p" + password, "-BN", "--binary-mode", "--default-character-set=utf8mb4"}})
				if err != nil {
					t.Fatal(err)
				}
				attached, err := agent.engine.StartExec(ctx, instance)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := attached.Write([]byte(statement)); err != nil {
					t.Fatal(err)
				}
				if err := attached.CloseStdin(); err != nil {
					t.Fatal(err)
				}
				go func() {
					var said strings.Builder
					for {
						_, data, err := attached.Next(4096)
						if err != nil {
							ended <- said.String()
							return
						}
						said.Write(data)
					}
				}()
				for len(agent.sessionsOf(major, id, "app", false)) == before {
					time.Sleep(50 * time.Millisecond)
				}
				return ended
			}
			lives := func(what string, session <-chan string) {
				t.Helper()
				select {
				case said := <-session:
					t.Errorf("%s: the session ended: %q", what, said)
				case <-time.After(1500 * time.Millisecond):
				}
			}

			// Sent before the engine ever started: refused at once, in words the control plane knows.
			if update := configure("app", dbPassword1); update.GetError() != "the database does not accept connections" {
				t.Fatalf("a container that never started: %v", update)
			}
			// Sent as soon as it starts: the action waits for the end of the image's first start.
			agent.must("start", itStart(id), time.Minute)
			if update := configure("app", dbPassword1); !succeeded(update) {
				t.Fatalf("first set: %v", update)
			}
			if update := configure("absent", dbPassword1); update.GetError() != "the database does not exist in its container" {
				t.Fatalf("an absent database: %v", update)
			}

			// The login owns its database and nothing else.
			if out, code := as("app", dbPassword1, "app", "CREATE TABLE t(id int)", "INSERT INTO t VALUES (1)", "CREATE VIEW v AS SELECT * FROM t", "CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.id = NEW.id",
				"CREATE FUNCTION f() RETURNS int DETERMINISTIC RETURN 7", "CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO DO 1", "SELECT f(), COUNT(*), CURRENT_USER() FROM v", "DROP EVENT e"); code != 0 || !strings.HasSuffix(out, "7\t1\tapp@%") {
				t.Fatalf("the login does not own its database: %d, %q", code, out)
			}
			for _, statement := range []string{
				"SELECT 1 INTO OUTFILE '/tmp/x'", "SELECT LENGTH(LOAD_FILE('/etc/passwd')) + (SELECT 1 FROM mysql.user)",
				"LOAD DATA INFILE '/etc/passwd' INTO TABLE t", "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t",
				"CREATE USER other", "CREATE DATABASE other", "GRANT ALL ON app.* TO root@localhost", "SET GLOBAL general_log = 0", "SET SESSION sql_log_off = 1",
				"SELECT * FROM mysql.user", "INSTALL PLUGIN x SONAME 'x.so'", "CREATE FUNCTION sys_exec RETURNS int SONAME 'x.so'",
				"CREATE DEFINER = root@localhost VIEW w AS SELECT 1", "CREATE DEFINER = root@localhost FUNCTION g() RETURNS int RETURN 1",
				"SHUTDOWN", "SHOW CREATE USER root@localhost", "ALTER USER app@'%' ACCOUNT LOCK", "FLUSH TABLES WITH READ LOCK",
			} {
				out, code := as("app", dbPassword1, "app", statement)
				refused(statement, out, code)
			}
			out, code := as("app", dbPassword1, "mysql", "SELECT 1")
			refused("another database", out, code)
			out, code = as("app", dbPassword2, "app", "SELECT 1")
			refused("another password", out, code)
			// Those without a password are let in from inside the container alone.
			if out, code := elsewhere("app", dbPassword1, "SELECT COUNT(*) FROM t"); code != 0 || out != "1" {
				t.Fatalf("the login from another container: %d, %q", code, out)
			}
			for _, login := range []string{"root", mysqlReader} {
				out, code = elsewhere(login, "", "SELECT 1")
				refused(login+" from another container", out, code)
			}

			// A rotation: both passwords open the login, and nobody at work in it notices, twice.
			session := hold(dbPassword1, "SELECT SLEEP(100);")
			for range 2 {
				if update := configure("app", dbPassword2, dbPassword1); !succeeded(update) {
					t.Fatalf("two passwords: %v", update)
				}
				for _, password := range []string{dbPassword1, dbPassword2} {
					if out, code := as("app", password, "app", "INSERT INTO t VALUES (2)"); code != 0 {
						t.Fatalf("a password of the two: %d, %q", code, out)
					}
				}
			}
			lives("a rotation", session)
			// Its end: the old password opens nothing more.
			if update := configure("app", dbPassword2); !succeeded(update) {
				t.Fatalf("one password left: %v", update)
			}
			lives("the end of a rotation", session)
			out, code = as("app", dbPassword1, "app", "SELECT 1")
			refused("the old password", out, code)

			// Someone made accounts in the terminal, one with a name that is SQL, and gave the login the
			// whole server. The password leaked, and is replaced by one the engine never had.
			agent.asRoot(major, id, "CREATE USER intruder IDENTIFIED BY 'x'", "CREATE USER 'o\\'dd`; DROP DATABASE app; --'@'10.0.0.%' IDENTIFIED BY 'x'", "CREATE ROLE helper", "GRANT ALL ON *.* TO app WITH GRANT OPTION", "GRANT ALL ON *.* TO intruder")
			intruder := make(chan string, 1)
			go func() {
				said, _ := agent.inside(context.Background(), id, docker.ExecConfig{User: "mysql", Argv: []string{program, "-uintruder", "-px", "-BN", "--execute=SELECT SLEEP(100)"}})
				intruder <- said
			}()
			for len(agent.sessionsOf(major, id, "intruder", false)) != 1 {
				time.Sleep(50 * time.Millisecond)
			}
			// This one runs a statement that MySQL 9.7 cannot show in its own tables of sessions.
			second := hold(dbPassword2, "SELECT LENGTH(_binary '\xffO\x13\x94\xe8"+strings.Repeat("\xff\xfe", 100_000)+"'), SLEEP(100);")
			const leaked = "FakePasswordNew3333333333333333333333333333"
			processes := make(chan string, 1)
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
			defer cancel()
			go func() {
				var seen string
				for ctx.Err() == nil && !strings.Contains(seen, "--skip-column-names") {
					var top struct{ Processes [][]string }
					_ = agent.dockerCall(ctx, http.MethodGet, "/containers/"+id+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top)
					for _, process := range top.Processes {
						seen += strings.Join(process, " ") + "\n"
					}
				}
				processes <- seen
			}()
			if update := configure("app", leaked); !succeeded(update) {
				t.Fatalf("another password: %v", update)
			}
			for what, ended := range map[string]<-chan string{"a session from before the rotation": session, "a session of the leaked password": second, "another account's session": intruder} {
				select {
				case <-ended:
				case <-time.After(5 * time.Second):
					t.Errorf("%s lives on", what)
				}
			}
			out, code = as("app", dbPassword2, "app", "SELECT 1")
			refused("the leaked password", out, code)
			out, code = as("intruder", "x", "app", "SELECT 1")
			refused("the other account", out, code)
			if out, code := as("app", leaked, "app", "SELECT COUNT(*) FROM v"); code != 0 || out != "5" {
				t.Fatalf("the new password: %d, %q", code, out)
			}
			out, code = as("app", leaked, "app", "SET GLOBAL general_log = 1")
			refused("what the terminal gave the login", out, code)
			if grants := agent.asRoot(major, id, "SHOW GRANTS FOR app"); strings.Count(grants, "\n") != 1 || !strings.Contains(grants, "GRANT ALL PRIVILEGES ON `app`.* TO") || !strings.Contains(grants, "GRANT USAGE ON *.* TO") {
				t.Errorf("grants:\n%s", grants)
			}

			// The volume holds the login: the container starts again without being given anything.
			agent.must("stop", itStop(id), time.Minute)
			agent.must("start again", itStart(id), time.Minute)
			if update := configure("app", leaked); !succeeded(update) {
				t.Fatalf("after a restart: %v", update)
			}

			// No password in what Docker shows or the server logged, whatever it logs.
			shown := map[string]string{"arguments": <-processes}
			var inspected json.RawMessage
			if err := agent.dockerCall(ctx, http.MethodGet, "/containers/"+id+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shown["inspect"] = string(inspected)
			shown["log"], _ = agent.inside(ctx, id, docker.ExecConfig{User: "mysql", Argv: []string{"cat", "/var/lib/mysql/all.log"}})
			if !strings.Contains(shown["log"], "CREATE VIEW v AS") || !strings.Contains(shown["arguments"], "--skip-column-names") || !strings.Contains(shown["inspect"], "_DATABASE=app") {
				t.Fatalf("nothing was read: %d bytes of log, arguments %q", len(shown["log"]), shown["arguments"])
			}
			for where, text := range shown {
				// Nor the statements that set it, with what the engine stores of it.
				for _, secret := range []string{dbPassword1, dbPassword2, leaked, "ALTER USER 'app'"} {
					if strings.Contains(text, secret) {
						t.Errorf("the %s shows %q", where, secret[:13])
					}
				}
			}
		})
	}
}
