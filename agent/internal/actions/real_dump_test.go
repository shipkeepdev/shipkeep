//go:build integration

package actions

// DumpDatabase against the official PostgreSQL images and a real S3-compatible storage (ADR 0038,
// #229): the dump goes through the agent's own transfer, and is restored into another container. Run
// with the other real Docker tests; s3test says what names the storage.

import (
	"bytes"
	"context"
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
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// midway runs during once a dump has sent some of its output, with more to come.
type midway struct {
	*transfer.Client
	during func()
}

func (m *midway) Upload(ctx context.Context, job transfer.Job, source transfer.Source) (transfer.Result, error) {
	return m.Client.Upload(ctx, job, func(ctx context.Context, archive io.Writer) error {
		return source(ctx, &watched{archive: archive, during: m.during})
	})
}

type watched struct {
	archive io.Writer
	size    int
	during  func()
}

func (w *watched) Write(data []byte) (int, error) {
	if w.size += len(data); w.size > 2<<20 && w.during != nil {
		during := w.during
		w.during = nil
		during()
	}
	return w.archive.Write(data)
}

// restore gives a dump to pg_restore in a container, under a login, as a person does by hand.
func (a *realAgent) restore(container, login string, archive io.Reader) {
	a.t.Helper()
	instance, err := a.engine.CreateExec(a.t.Context(), container, docker.ExecConfig{User: "postgres", Argv: []string{"pg_restore", "--username=" + login, "--dbname=app", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction"}})
	if err != nil {
		a.t.Fatal(err)
	}
	attached, err := a.engine.StartExec(a.t.Context(), instance)
	if err != nil {
		a.t.Fatal(err)
	}
	defer attached.Close() //nolint:errcheck // test session
	written := make(chan error, 1)
	go func() {
		_, err := io.Copy(attached, archive)
		written <- errors.Join(err, attached.CloseStdin())
	}()
	said := strings.Builder{}
	for {
		_, data, err := attached.Next(4096)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			a.t.Fatal(err)
		}
		said.Write(data)
	}
	if err := <-written; err != nil {
		a.t.Fatalf("write the dump: %v, %s", err, said.String())
	}
	settings := databaseSettings{engine: DockerExec(a.engine), poll: 100 * time.Millisecond, ending: 10 * time.Second}
	if code, err := settings.exitCode(a.t.Context(), instance.ID); err != nil || code != 0 {
		a.t.Fatalf("pg_restore: %d, %v, %s", code, err, said.String())
	}
}

func TestRealPostgreSQLDumpRestoresElsewhere(t *testing.T) {
	for major := range postgresImages {
		t.Run(major, func(t *testing.T) {
			control := s3test.New(t, "shipkeep/it-pg"+major+".age")
			identity, err := age.GenerateHybridIdentity()
			if err != nil {
				t.Fatal(err)
			}
			probe, locks := newRealAgent(t, nil), &intentlock.Locks{}
			// The storage is on the loopback, which no configuration can open.
			logs := &bytes.Buffer{}
			archiver := &midway{Client: transfer.New(control, slog.New(slog.NewTextHandler(io.MultiWriter(logs, os.Stderr), nil)), netip.MustParsePrefix("127.0.0.0/8"))}
			handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)), WithBackups(archiver), WithIntentLocks(locks))
			agent := newRealAgent(t, map[string]Handler{"configure_database": handlers["configure_database"], "dump_database": handlers["dump_database"]})
			source, target := "sk-it-dump"+major+"-r1-0", "sk-it-restored"+major+"-r1-0"
			ids := map[string]string{}
			for _, name := range []string{source, target} {
				ids[name] = agent.createDatabase(major, name, strings.TrimPrefix(name, "sk-")+".it.shop.internal")
				agent.must("start", itStart(ids[name]), time.Minute)
				agent.must("configure", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: name, Database: "app", Logins: logins("app", dbPassword1),
				}}}, 3*time.Minute)
			}
			// What an application may have, made under its login: rows that hardly compress, an
			// extension, a large object, a table whose policies hide its rows even from its owner, a
			// name that is SQL, and a function of its own with a name pg_dump uses.
			if said := agent.insideDatabase(t.Context(), ids[source], "-U", "app", "-d", "app", "-v", "ON_ERROR_STOP=1",
				"-c", "CREATE EXTENSION pgcrypto",
				"-c", "CREATE TABLE rows AS SELECT g AS id, encode(gen_random_bytes(600), 'base64') AS body FROM generate_series(1, 60000) g",
				"-c", "ALTER TABLE rows ADD PRIMARY KEY (id)",
				"-c", "SELECT lo_from_bytea(4242, string_agg(gen_random_bytes(1000), ''::bytea)) FROM generate_series(1, 3000)",
				"-c", "CREATE TABLE hidden(id int)", "-c", "INSERT INTO hidden VALUES (1), (2)",
				"-c", "ALTER TABLE hidden ENABLE ROW LEVEL SECURITY", "-c", "ALTER TABLE hidden FORCE ROW LEVEL SECURITY",
				"-c", `CREATE TABLE "a""; DROP TABLE rows; --"(x text)`,
				"-c", "CREATE FUNCTION public.set_config(text, text, boolean) RETURNS text LANGUAGE sql AS 'SELECT (1/0)::text'",
				"-c", "ALTER DATABASE app SET role = 'app_owner'", "-c", "ALTER DATABASE app SET statement_timeout = '1ms'", "-c", "ALTER DATABASE app SET search_path = public"); said != "4242" {
				t.Fatalf("the database to dump: %s", said)
			}
			dump := func(container string) *agentv1.ActionUpdate {
				control.Start()
				return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
					Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: container, Database: "app",
					S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), PartSizeBytes: 16 << 20,
						FirstLine: "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-" + major + " " + dumpNonce},
				}}}, 5*time.Minute)
			}
			sessions := func() string {
				return agent.insideDatabase(t.Context(), ids[source], "-c", "SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE 'shipkeep-dump-%'")
			}

			// Midway, every way a dump can end: no archive, the same words, and nothing left running.
			for name, during := range map[string]func(){
				"the engine closes the session": func() {
					agent.insideDatabase(t.Context(), ids[source], "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name LIKE 'shipkeep-dump-%'")
				},
				"pg_dump is killed": func() {
					// Not waited for: Docker ends it once the dump's output is read on.
					instance, err := agent.engine.CreateExec(t.Context(), ids[source], docker.ExecConfig{User: "postgres", Argv: []string{"sh", "-c", `for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = pg_dump ] && kill -9 ${p#/proc/}; done`}})
					if err != nil {
						t.Fatal(err)
					}
					if _, err := agent.engine.StartExec(t.Context(), instance); err != nil {
						t.Fatal(err)
					}
				},
				"the container is stopped": func() {
					if err := agent.engine.StopContainer(t.Context(), ids[source], 5); err != nil {
						t.Fatal(err)
					}
				},
			} {
				archiver.during = during
				update := dump(source)
				if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the database's dump failed" || control.Stored() || locks.Copying(source) {
					t.Fatalf("%s: %v, stored %v", name, update, control.Stored())
				}
				if name == "the container is stopped" {
					agent.must("start again", itStart(ids[source]), time.Minute)
					agent.must("answers again", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
						Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: source, Database: "app", Logins: logins("app", dbPassword1),
					}}}, 3*time.Minute)
				}
				if left := sessions(); left != "0" {
					t.Fatalf("%s: %s sessions of the dump are left", name, left)
				}
			}
			// A storage that fails midway names itself, and pg_dump does not go on for nobody.
			archiver.during = func() {
				if err := control.Abort(); err != nil {
					t.Error(err)
				}
			}
			// This storage says it takes the part, then closes the connection on it: the agent does not
			// always get to read why.
			update := dump(source)
			if why := update.GetError(); why != "the storage refused the backup" && why != "the storage does not answer" || sessions() != "0" {
				t.Fatalf("an aborted upload: %v, %s sessions left", update, sessions())
			}

			// A dump that goes well. Midway, a stop of the database is refused, and what can be seen
			// of the dump is read.
			shown := map[string]string{}
			archiver.during = func() {
				if update := (func() *agentv1.ActionUpdate {
					plan, err := stopContainer(probe.engine, nil, locks, &agentv1.StopContainer{ContainerId: source})
					if err != nil {
						t.Fatal(err)
					}
					_, err = plan.Steps[0].Apply(t.Context())
					return &agentv1.ActionUpdate{Error: fmt.Sprint(err)}
				})(); update.GetError() != causeCopyRunning {
					t.Errorf("a stop during the dump: %v", update)
				}
				var top struct{ Processes [][]string }
				if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[source]+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top); err != nil {
					t.Error(err)
				}
				shown["arguments"] = fmt.Sprint(top.Processes)
			}
			update = dump(source)
			result := update.GetResult().GetTransfer()
			if !succeeded(update) || result.GetParts() < 3 || sessions() != "0" {
				t.Fatalf("update = %v", update)
			}
			control.Complete(result.GetParts(), int64(result.GetSizeBytes())) //nolint:gosec // an archive's size

			// The target's identity opens it: its first line, then a dump that the application's login
			// restores elsewhere.
			response := control.Do(http.MethodGet, nil, nil, "")
			defer response.Body.Close() //nolint:errcheck // read-only body
			opened, err := age.Decrypt(response.Body, identity)
			if err != nil {
				t.Fatal(err)
			}
			line := make([]byte, len("shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-18 ")+64+1)
			if _, err := io.ReadFull(opened, line); err != nil || !strings.HasSuffix(string(line), " postgresql-"+major+" "+dumpNonce+"\n") {
				t.Fatalf("first line %q: %v", line, err)
			}
			agent.restore(ids[target], "app", opened)
			const facts = `SELECT (SELECT md5(string_agg(id || body, '' ORDER BY id)) FROM rows), (SELECT count(*) FROM rows), md5(lo_get(4242)), (SELECT count(*) FROM hidden),
				(SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension), (SELECT string_agg(DISTINCT pg_get_userbyid(relowner), ',') FROM pg_class WHERE relnamespace = 'public'::regnamespace),
				(SELECT pg_get_userbyid(lomowner) FROM pg_largeobject_metadata WHERE oid = 4242), (SELECT count(*) FROM pg_class WHERE relname LIKE 'a"; DROP%'), (SELECT relforcerowsecurity FROM pg_class WHERE relname = 'hidden')`
			before, after := agent.insideDatabase(t.Context(), ids[source], "-d", "app", "-c", "SET ROLE NONE; SET statement_timeout = 0; "+facts), agent.insideDatabase(t.Context(), ids[target], "-d", "app", "-c", facts)
			if before != after || !strings.Contains(after, "|60000|") || !strings.Contains(after, "|2|pgcrypto,plpgsql|app_owner|app_owner|1|t") {
				t.Fatalf("restored\n%s\nfrom\n%s", after, before)
			}

			// Nothing of the backup's secret in the process list, in what Docker shows, in the server's
			// log or in the agent's.
			var inspected json.RawMessage
			if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+ids[source]+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shown["inspect"], shown["agent's log"] = string(inspected), logs.String()
			read, stop := context.WithTimeout(t.Context(), 3*time.Second)
			defer stop()
			_ = agent.engine.FollowLogs(read, ids[source], time.Time{}, func(line docker.LogLine) error { shown["server's log"] += line.Text + "\n"; return nil })
			if !strings.Contains(shown["arguments"], "pg_dump --format=custom") || !strings.Contains(shown["server's log"], "gen_random_bytes") {
				t.Fatalf("nothing was read: %q", shown["arguments"])
			}
			for where, text := range shown {
				for _, secret := range []string{dumpNonce, identity.String(), "X-Amz-Signature", dbPassword1} {
					if strings.Contains(text, secret) {
						t.Errorf("a secret in the %s", where)
					}
				}
			}
		})
	}
}
