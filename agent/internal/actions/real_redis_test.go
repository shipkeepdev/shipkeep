//go:build integration

package actions

// ConfigureDatabase, DumpDatabase and RestoreDatabase against the official Redis image and a real
// S3-compatible storage (ADR 0038, #228 to #230), in containers made as the control plane makes them.
// Run with the other real Docker tests; s3test says what names the storage.

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

const redisImage = "redis@sha256:af882a19a8c1a631440473ac3442aa399d0c3440a8f2634e74f3e8926d8038a8"

// createRedis creates and starts a managed Redis with the command the control plane gives it.
func (a *realAgent) createRedis(name string, spec *agentv1.ContainerSpec) string {
	a.t.Helper()
	volume := name + "-data"
	a.forget([]string{name}, []string{volume})
	a.prepare()
	a.must("pull", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: redisImage}}}, 5*time.Minute)
	a.must("ensure volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: volume, Scratch: spec.GetScratch()}}}, time.Minute)
	spec.Name, spec.ImageRef, spec.DatabaseEngine = name, redisImage, agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS
	spec.Command = []string{
		"redis-server", "--include", "/data/shipkeep.con[f]", "--protected-mode", "yes", "--save", "", "--appendonly", "yes",
		"--maxmemory", "268435456", "--maxmemory-policy", "noeviction", "--enable-debug-command", "local", "--oom-score-adj", "yes", "--repl-diskless-sync-delay", "0",
	}
	spec.Mounts = []*agentv1.Mount{{ContainerPath: "/data", Source: &agentv1.Mount_VolumeName{VolumeName: volume}}}
	spec.Resources = &agentv1.Resources{CpuMillis: 2000, MemoryBytes: 768 << 20}
	id := a.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
	a.must("start", itStart(id), time.Minute)
	return id
}

// redisIn runs redis-cli in a container as login, with the password if there is one, and returns what
// it printed, errors included.
func (a *realAgent) redisIn(container, login, password string, args ...string) string {
	a.t.Helper()
	config := docker.ExecConfig{User: "redis", Argv: append([]string{"redis-cli", "--no-auth-warning"}, args...)}
	if password != "" {
		config.Argv = append([]string{"redis-cli", "--no-auth-warning", "--user", login}, args...)
		config.Env = []secret.String{secret.NewString("REDISCLI_AUTH=" + password)}
	}
	out, _ := a.inside(a.t.Context(), container, config)
	return out
}

// awaitRedis waits until the engine answers the administrator, or anybody inside before it has one.
func (a *realAgent) awaitRedis(container string) {
	a.t.Helper()
	for since := time.Now(); !strings.HasSuffix(a.redisIn(container, redisAdministrator, dbAdministrator, "PING"), "PONG"); time.Sleep(50 * time.Millisecond) {
		if time.Since(since) > 30*time.Second {
			a.t.Fatal("Redis does not answer")
		}
	}
}

// crashRedis has the server die at once, as a kill would: nothing is written any more.
func (a *realAgent) crashRedis(container string) {
	a.t.Helper()
	before := a.redisFacts(container)["run_id"]
	_ = a.redisIn(container, redisAdministrator, dbAdministrator, "DEBUG", "SEGFAULT")
	for since := time.Now(); ; time.Sleep(100 * time.Millisecond) {
		if state, err := a.engine.Container(a.t.Context(), container); err == nil && state.State.Status == "exited" {
			a.must("start", itStart(container), time.Minute)
		} else if err == nil && state.State.Running {
			if run := a.redisFacts(container)["run_id"]; run != "" && run != before {
				a.awaitRedis(container)
				return
			}
		}
		if time.Since(since) > 30*time.Second {
			a.t.Fatal("Redis does not come back")
		}
	}
}

func (a *realAgent) redisFacts(container string) map[string]string {
	a.t.Helper()
	facts := map[string]string{}
	instance, err := a.engine.CreateExec(a.t.Context(), container, redisEngine{administrator: secret.NewString(dbAdministrator)}.redisTool("INFO", "server"))
	if err != nil {
		return facts
	}
	attached, err := a.engine.StartExec(a.t.Context(), instance)
	if err != nil {
		return facts
	}
	defer attached.Close() //nolint:errcheck // test session
	for {
		_, data, err := attached.Next(16 << 10)
		if err != nil {
			return facts
		}
		for line := range strings.Lines(string(data)) {
			if name, value, found := strings.Cut(strings.TrimSpace(line), ":"); found {
				facts[name] = value
			}
		}
	}
}

func configureRedis(container string, passwords ...string) *agentv1.ActionRequest {
	req := configureRedisRequest(passwords...)
	req.GetConfigureDatabase().ContainerId = container
	return &agentv1.ActionRequest{Action: req.Action}
}

func TestRealRedisHasExactlyTheLoginOfItsSet(t *testing.T) {
	probe := newRealAgent(t, nil)
	handler := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)))["configure_database"]
	agent := newRealAgent(t, map[string]Handler{"configure_database": handler})
	const name, other, host = "sk-it-redis-r1-0", "sk-it-redis-client-r1-0", "cache.it.shop.internal"
	id := agent.createRedis(name, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{host}})
	client := agent.createRedis(other, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{"client.it.shop.internal"}})
	outside := func(password string, args ...string) string {
		return agent.redisIn(client, "app", password, append([]string{"-h", host}, args...)...)
	}
	agent.awaitRedis(id)

	// Never configured: the network gets nothing.
	if said := outside("", "SET", "a", "b"); !strings.Contains(said, "protected mode") {
		t.Fatalf("before its first configuration it answers %q", said)
	}
	configure := func(passwords ...string) {
		t.Helper()
		agent.must("configure", configureRedis(name, passwords...), time.Minute)
	}
	configure(dbPassword1)
	refused := func(what, said, want string) {
		t.Helper()
		if !strings.Contains(said, want) {
			t.Errorf("%s: %q", what, said)
		}
	}
	refused("nobody, from outside", outside("", "GET", "a"), "NOAUTH")
	refused("nobody, from inside", agent.redisIn(id, "", "", "GET", "a"), "NOAUTH")
	refused("a wrong password", outside(dbPassword2, "GET", "a"), "WRONGPASS")

	// The application does what it wants with its data, and nothing with the server.
	for _, command := range []string{
		"SET a b", "MSET k1 1 k2 2", "EXPIRE k1 100", "HSET h f v", "LPUSH l 1", "SADD s 1", "ZADD z 1 m", "XADD x * f v", "SETBIT bits 7 1", "PFADD p 1", "GEOADD g 1 1 here", "JSON.SET j $ {\"a\":1}", "BF.ADD bloom 1", "TS.ADD series 1 1",
		"FT.CREATE i ON HASH SCHEMA t TEXT", "FT._LIST", "FT.DROPINDEX i", "EVAL return(1) 0", "FUNCTION LIST", "SCRIPT FLUSH", "PUBLISH c m", "PUBSUB CHANNELS", "INFO memory", "CONFIG GET maxmemory-policy", "CLIENT LIST", "CLIENT SETNAME me",
		"KEYS *", "SCAN 0", "SORT l", "OBJECT ENCODING a", "MEMORY USAGE a", "DUMP a", "SWAPDB 0 1", "SWAPDB 1 0", "SELECT 3", "FLUSHDB", "ROLE", "WAIT 0 0", "HELLO 3", "FLUSHALL",
	} {
		if said := outside(dbPassword1, strings.Split(command, " ")...); strings.Contains(said, "NOPERM") || strings.Contains(said, "ERR ") {
			t.Errorf("the application is refused %s: %s", command, said)
		}
	}
	for _, command := range []string{
		"ACL LIST", "ACL SETUSER app ~* +@all", "ACL GETUSER app", "CONFIG SET maxmemory 1", "CONFIG REWRITE", "MODULE LIST", "SHUTDOWN NOSAVE", "REPLICAOF 10.0.0.9 6379", "SLAVEOF 10.0.0.9 6379", "PSYNC ? -1", "SAVE", "BGSAVE", "BGREWRITEAOF",
		"MONITOR", "CLIENT KILL TYPE normal", "CLIENT PAUSE 1000", "SLOWLOG GET", "LATENCY LATEST", "RESTORE r 0 x", "MIGRATE 10.0.0.9 6379 a 0 1", "FAILOVER",
	} {
		refused("the application may "+command, outside(dbPassword1, strings.Split(command, " ")...), "NOPERM")
	}
	refused("the application debugs, from inside too", agent.redisIn(id, "app", dbPassword1, "DEBUG", "SLEEP", "0"), "NOPERM")
	refused("the administrator debugs from outside", agent.redisIn(client, redisAdministrator, dbAdministrator, "-h", host, "DEBUG", "SLEEP", "0"), "DEBUG command not allowed")
	// Not even the administrator runs a program of its own, or has Redis write a file elsewhere.
	for login, password := range map[string]string{"app": dbPassword1, redisAdministrator: dbAdministrator} {
		refused(login+" loads a module", agent.redisIn(id, login, password, "MODULE", "LOAD", "/tmp/x.so"), "MODULE command not allowed")
	}
	refused("the administrator moves the files", agent.redisIn(id, redisAdministrator, dbAdministrator, "CONFIG", "SET", "dir", "/tmp"), "protected config")

	// A connection that is open when a password changes: it waits for a list that the test fills.
	waiting := func(password, list string) <-chan string {
		t.Helper()
		answer := make(chan string, 1)
		go func() { answer <- outside(password, "BLPOP", list, "60") }()
		for since := time.Now(); !strings.Contains(agent.redisIn(id, redisAdministrator, dbAdministrator, "CLIENT", "LIST"), "cmd=blpop"); time.Sleep(20 * time.Millisecond) {
			if time.Since(since) > 10*time.Second {
				t.Fatal("nobody waits")
			}
		}
		return answer
	}
	both := waiting(dbPassword1, "jobs")
	configure(dbPassword2, dbPassword1)
	if first, second := outside(dbPassword1, "PING"), outside(dbPassword2, "PING"); first != "PONG" || second != "PONG" {
		t.Fatalf("during a rotation: %q and %q", first, second)
	}
	configure(dbPassword2)
	refused("the old password", outside(dbPassword1, "PING"), "WRONGPASS")
	outside(dbPassword2, "LPUSH", "jobs", "done")
	if said := <-both; !strings.Contains(said, "done") {
		t.Fatalf("a rotation cut a connection: %q", said)
	}

	// A password that leaked, after which somebody made a login of their own.
	agent.redisIn(id, redisAdministrator, dbAdministrator, "ACL", "SETUSER", `x"\`, "on", ">x", "~*", "+@all")
	cut := waiting(dbPassword2, "jobs")
	configure(dbPassword1)
	if said := <-cut; strings.Contains(said, "jobs") || !strings.Contains(said, "closed") {
		t.Fatalf("a connection of a leaked password goes on: %q", said)
	}
	if said := outside(dbPassword1, "PING"); said != "PONG" {
		t.Fatalf("after a leak: %q", said)
	}
	users := strings.Fields(agent.redisIn(id, redisAdministrator, dbAdministrator, "ACL", "USERS"))
	if !slices.Equal(users, []string{"app", "default", "shipkeep"}) {
		t.Fatalf("logins = %q", users)
	}

	// What it keeps is the same after a crash, and says no password.
	outside(dbPassword1, "SET", "kept", "yes")
	outside(dbPassword1, "FT.CREATE", "i", "ON", "HASH", "SCHEMA", "t", "TEXT")
	time.Sleep(1100 * time.Millisecond) // the append-only file is synced every second
	live := agent.redisIn(id, redisAdministrator, dbAdministrator, "ACL", "LIST")
	agent.crashRedis(id)
	if after := agent.redisIn(id, redisAdministrator, dbAdministrator, "ACL", "LIST"); after != live || outside(dbPassword1, "GET", "kept") != "yes" || outside(dbPassword1, "FT._LIST") != "i" {
		t.Fatalf("after a crash:\n%s\nbefore:\n%s", after, live)
	}
	refused("nobody, after a crash", agent.redisIn(id, "", "", "PING"), "NOAUTH")
	listed, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "redis", Argv: []string{"ls", "-ln", "/data"}})
	kept, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "redis", Argv: []string{"cat", redisUsers}})
	if !strings.Contains(listed, "-rw------- 1 999 999") || strings.Contains(listed, ".new") || strings.Count(kept, "\n") != 2 {
		t.Fatalf("its files:\n%s\n%s", listed, kept)
	}
	configure(dbPassword1)

	// Another administrator's password than its own changes nothing.
	wrong := configureRedis(name, dbPassword2)
	wrong.GetConfigureDatabase().AdministratorPassword = dbPassword2
	if update := agent.send(wrong, time.Minute); update.GetError() != "the database refuses its administrator's password" || outside(dbPassword1, "PING") != "PONG" {
		t.Fatalf("with another password: %v", update)
	}

	var inspected json.RawMessage
	if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+id+"/json", &inspected); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	read, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	_ = agent.engine.FollowLogs(read, id, time.Time{}, func(line docker.LogLine) error { log.WriteString(line.Text); return nil })
	if !strings.Contains(log.String(), "Ready to accept connections") {
		t.Fatal("the server's log was not read")
	}
	for where, text := range map[string]string{"inspect": string(inspected), "server's log": log.String(), "file": kept, "logins": live} {
		for _, password := range []string{dbPassword1, dbPassword2, dbAdministrator} {
			if strings.Contains(text, password) {
				t.Errorf("a password in the %s", where)
			}
		}
	}
}

// interrupted is a Docker where before runs just before a client is given the command it is named by.
type interrupted struct {
	DatabaseHost
	before map[string]func()
}

func (i *interrupted) StartExec(ctx context.Context, instance docker.ExecInstance) (AttachedExec, error) {
	attached, err := i.DatabaseHost.StartExec(ctx, instance)
	if err != nil {
		return nil, err
	}
	return &interruptedExec{AttachedExec: attached, host: i}, nil
}

type interruptedExec struct {
	AttachedExec
	host *interrupted
}

func (e *interruptedExec) Write(data []byte) (int, error) {
	for command, before := range e.host.before {
		if strings.Contains(string(data), command) {
			delete(e.host.before, command)
			before()
		}
	}
	return e.AttachedExec.Write(data)
}

func TestRealRedisRestoresWhatWasDumpedAndNothingElse(t *testing.T) {
	control := s3test.New(t, "shipkeep/it-restore-redis.age")
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	probe, locks, logs := newRealAgent(t, nil), &intentlock.Locks{}, &bytes.Buffer{}
	said := io.MultiWriter(logs, os.Stderr)
	archiver := &copier{control: control, logs: said, midway: &midway{Client: transfer.New(control, slog.New(slog.NewTextHandler(said, nil)), netip.MustParsePrefix("127.0.0.0/8"))}}
	host := &interrupted{DatabaseHost: DockerExec(probe.engine), before: map[string]func(){}}
	handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(host), WithBackups(archiver), WithIntentLocks(locks))
	agent := newRealAgent(t, map[string]Handler{"configure_database": handlers["configure_database"], "dump_database": handlers["dump_database"], "restore_database": handlers["restore_database"]})
	const source, target = "sk-it-redis-from-r1-0", "sk-it-redis-into-r1-0"
	from := agent.createRedis(source, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{"from.it.shop.internal"}})
	// As for a restore test: no network at all.
	into := agent.createRedis(target, &agentv1.ContainerSpec{Scratch: true, RestartPolicy: &agentv1.RestartPolicy{Mode: agentv1.RestartPolicy_MODE_NEVER}})
	for _, name := range []string{source, target} {
		agent.must("configure", configureRedis(name, dbPassword1), time.Minute)
	}
	app := func(container string, args ...string) string {
		return agent.redisIn(container, "app", dbPassword1, args...)
	}
	root := func(container string, args ...string) string {
		return agent.redisIn(container, redisAdministrator, dbAdministrator, args...)
	}

	// What an application may have: every type, keys that expire, several databases, a function, an
	// index, values of every byte that hardly compress, and names that are commands.
	for _, command := range [][]string{
		{"EVAL", "local x = 0 for i = 1, 40000 do local t = {} for j = 1, 150 do x = (x * 1103515245 + 12345) % 2147483648 t[j] = struct.pack('>I4', x) end redis.call('SET', 'k' .. i, table.concat(t)) end return 1", "0"},
		{"SET", "a\r\nFLUSHALL\r\n\"", "\x01\r\n' é 日本"}, {"HSET", "h", "f", "v"}, {"HPEXPIRE", "h", "900000", "FIELDS", "1", "f"}, {"RPUSH", "l", "1", "2"}, {"SADD", "s", "1"}, {"ZADD", "z", "1.5", "m"}, {"XADD", "x", "1-1", "f", "v"}, {"XGROUP", "CREATE", "x", "workers", "0"},
		{"JSON.SET", "j", "$", `{"a": [1, "é"]}`}, {"BF.ADD", "bloom", "1"}, {"TS.ADD", "series", "1", "2"}, {"FT.CREATE", "people", "ON", "HASH", "SCHEMA", "f", "TEXT"},
		{"SET", "soon", "x", "EX", "90000"}, {"-n", "3", "SET", "other", "1"}, {"-n", "15", "SET", "last", "1"},
		{"FUNCTION", "LOAD", "#!lua name=lib\nredis.register_function('seven', function() return 7 end)"},
	} {
		if out := app(from, command...); strings.Contains(out, "ERR") || strings.Contains(out, "NOPERM") {
			t.Fatalf("%.60q: %s", command, out)
		}
	}
	facts := func(container string) string {
		t.Helper()
		commands := [][]string{
			{"DBSIZE"}, {"-n", "3", "GET", "other"}, {"-n", "15", "GET", "last"}, {"FCALL", "seven", "0"}, {"FT._LIST"}, {"JSON.GET", "j"}, {"TS.GET", "series"}, {"BF.EXISTS", "bloom", "1"}, {"XINFO", "GROUPS", "x"}, {"LRANGE", "l", "0", "-1"},
			{"DEBUG", "DIGEST"}, {"OBJECT", "ENCODING", "h"}, {"EVAL", "return redis.sha1hex(redis.call('GET', 'a\\r\\nFLUSHALL\\r\\n\"'))", "0"},
		}
		all := make([]string, 0, len(commands))
		for _, command := range commands {
			all = append(all, root(container, command...))
		}
		return strings.Join(all, "\n")
	}

	const backup = "019d0000-0000-7000-8000-0000000000b1"
	line := "shipkeep-backup 1 " + backup + " redis-8.2 " + dumpNonce
	dump := func() *agentv1.ActionUpdate {
		t.Helper()
		control.Start()
		return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, ContainerId: source, Database: "app", AdministratorPassword: dbAdministrator,
			S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), PartSizeBytes: 16 << 20, FirstLine: line},
		}}}, 5*time.Minute)
	}
	restoring := func() *agentv1.ActionRequest {
		archive := control.Get()
		sum := sha256.Sum256(archive)
		archiver.size = int64(len(archive))
		return &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreDatabase{RestoreDatabase: &agentv1.RestoreDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS, ContainerId: target, Database: "app", AdministratorPassword: dbAdministrator, ExpectedSizeBytes: uint64(len(archive)), ExpectedSha256: hex.EncodeToString(sum[:]),
			S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Identity: identity.String(), PartSizeBytes: 16 << 20, FirstLine: line},
		}}}
	}
	restore := func() *agentv1.ActionUpdate { t.Helper(); return agent.send(restoring(), 5*time.Minute) }
	replicas := func() string {
		_, rest, _ := strings.Cut(root(from, "INFO", "replication"), "connected_slaves:")
		return strings.TrimSpace(rest[:1]) + strings.TrimSpace(root(from, "CLIENT", "LIST", "TYPE", "replica"))
	}
	compensated := func(what, says string, update *agentv1.ActionUpdate) {
		t.Helper()
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != says || locks.Copying(source) || locks.Copying(target) {
			t.Errorf("%s: %v", what, update)
		}
	}
	const dumpFailed, restoreFailed, notEmpty = "the database's dump failed", "the database's restore failed", "the database already holds something"

	// Midway, the engine ends the dump: no archive, and nothing left.
	archiver.midway.during = func() {
		if replicas() == "0" {
			t.Error("no dump is running")
		}
		root(from, "CLIENT", "KILL", "TYPE", "replica")
	}
	compensated("the engine ends the dump", dumpFailed, dump())
	archiver.midway.during = nil
	// The storage breaks while the tool still has more to print.
	broken := &breaking{copier: archiver, during: func() {
		if replicas() == "0" {
			t.Error("no dump is running")
		}
	}}
	whole := agent.dispatcher.Handlers["dump_database"]
	agent.dispatcher.Handlers["dump_database"] = DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(host), WithBackups(broken), WithIntentLocks(locks))["dump_database"]
	if update := dump(); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED {
		t.Errorf("the storage breaks: %v", update)
	}
	agent.dispatcher.Handlers["dump_database"] = whole
	if left := replicas(); left != "0" || control.Stored() || !strings.Contains(root(from, "INFO", "persistence"), "rdb_bgsave_in_progress:0") {
		t.Fatalf("left after dumps that failed: %s", left)
	}

	dumped := dump()
	if !succeeded(dumped) || dumped.GetResult().GetTransfer().GetTables() != 40000+11 {
		t.Fatalf("the dump: %v", dumped)
	}
	control.Complete(dumped.GetResult().GetTransfer().GetParts(), int64(dumped.GetResult().GetTransfer().GetSizeBytes())) //nolint:gosec // an archive's size
	want := facts(from)

	left := func() string {
		out, _ := agent.inside(t.Context(), into, docker.ExecConfig{User: "redis", Argv: []string{"ls", "/data"}})
		return out
	}
	// clean fails when the backup is still there in clear, or a key of it.
	clean := func(after string) {
		t.Helper()
		if files := left(); strings.Contains(files, "rdb") {
			t.Errorf("%s: files left: %s", after, files)
		}
		if keys := root(into, "DBSIZE"); keys != "0" {
			t.Errorf("%s: %s keys", after, keys)
		}
	}
	empty := func() {
		t.Helper()
		root(into, "FLUSHALL")
		root(into, "FUNCTION", "FLUSH")
		root(into, "FT.DROPINDEX", "people")
	}

	// The archive breaks off, or the engine dies as it is written: nothing was loaded.
	archiver.during = func() {
		if out, _ := agent.inside(t.Context(), into, docker.ExecConfig{User: "redis", Argv: []string{"ls", "-ln", redisDump}}); !strings.HasPrefix(out, "-rw------- 1 999 999") {
			t.Errorf("the backup is in %q", out)
		}
		agent.crashRedis(into)
	}
	compensated("the engine dies before it loads", "", func() *agentv1.ActionUpdate {
		update := restore()
		if succeeded(update) {
			t.Errorf("it succeeded: %v", update)
		}
		update.Error = ""
		return update
	}())
	archiver.during = nil
	agent.awaitRedis(into)
	clean("the engine dies before it loads")

	// The trap of the lab: killed once it read the backup, and before it wrote it down, it starts again
	// with nothing. The action must not have succeeded, and no login is given an empty database.
	host.before["BGREWRITEAOF"] = func() {
		if keys := root(into, "DBSIZE"); keys != "40010" {
			t.Errorf("it read %s keys", keys)
		}
		agent.crashRedis(into)
		if keys := root(into, "DBSIZE"); keys != "0" {
			t.Errorf("the trap is gone: %s keys", keys)
		}
	}
	compensated("the engine dies before it writes the backup down", restoreFailed, restore())
	clean("the engine dies before it writes the backup down")

	// The agent dies at each step. When the action comes again, it ends what is left.
	for index, command := range []string{"DEBUG RELOAD", "BGREWRITEAOF"} {
		ctx, crash := context.WithCancel(t.Context())
		host.before[command] = crash
		req := restoring()
		req.ActionId, req.IdempotencyKey, req.LeaseEpoch, req.DeadlineUnixMs = testID[:34]+"9"+itoa(uint32(index+1)), "it:crash:"+itoa(uint32(index+1)), 1, time.Now().Add(time.Minute).UnixMilli()
		first := &recorder{}
		agent.dispatcher.Handle(ctx, req, first.send)
		if files := left(); !strings.Contains(files, "dump.rdb") {
			t.Fatalf("stopped at %s: %s, %v", command, files, first.updates)
		}
		if index == 0 {
			// The next agent removes the backup as it starts, whether the action comes again or not.
			if err := RemoveLeftBackups(t.Context(), DockerExec(probe.engine), probe.engine.ManagedContainers); err != nil || strings.Contains(left(), "dump.rdb") {
				t.Errorf("an agent that starts: %v, %s", err, left())
			}
		}
		out := &recorder{}
		agent.dispatcher.Handle(t.Context(), req, out.send)
		compensated("the agent dies at "+command, "the agent stopped during the backup or the restore", out.last(t))
		if files := left(); strings.Contains(files, "dump.rdb") {
			t.Errorf("after %s: %s", command, files)
		}
		empty()
	}

	// The container stops with the backup in it: Docker empties it there.
	host.before["DEBUG RELOAD"] = func() { agent.must("stop", itStop(into), time.Minute) }
	compensated("the database stops", restoreFailed, restore())
	archive, err := agent.engine.ReadArchive(t.Context(), into, redisDump)
	if err != nil {
		t.Fatal(err)
	}
	file, err := tar.NewReader(archive).Next()
	if err != nil || file.Size != 0 || file.Mode&0o777 != 0o600 {
		t.Errorf("the backup left in a stopped database: %+v, %v", file, err)
	}
	_ = archive.Close()
	agent.must("start", itStart(into), time.Minute)
	agent.awaitRedis(into)

	good := control.Get()
	plain := openArchive(t, identity, good)
	control.Put(sealArchive(t, identity.Recipient(), plain[:len(plain)-3000]))
	compensated("a backup that was cut", restoreFailed, restore())
	// What Redis had read of it stays, and the next restore sees it.
	if files, keys := left(), root(into, "DBSIZE"); strings.Contains(files, "rdb") || keys == "0" {
		t.Errorf("a backup that was cut: %s keys, files %s", keys, files)
	}
	if update := restore(); update.GetError() != notEmpty {
		t.Errorf("after a backup that was cut: %v", update)
	}
	empty()
	control.Put(good[:len(good)-1])
	compensated("an archive that was cut", "the archive is cut short, or was changed", restore())
	clean("an archive that was cut")
	control.Put(good)

	// It comes back whole, for good, and only once.
	restored := restore()
	if !succeeded(restored) || restored.GetResult().GetTransfer().GetTables() != 40000+11 {
		t.Fatalf("the restore: %v", restored)
	}
	if files := left(); strings.Contains(files, "dump.rdb") {
		t.Errorf("after a restore: %s", files)
	}
	if got := facts(into); got != want {
		t.Fatalf("restored:\n%s\nwant:\n%s", got, want)
	}
	agent.crashRedis(into)
	if got := facts(into); got != want {
		t.Fatalf("after a crash:\n%s\nwant:\n%s", got, want)
	}
	if said := app(into, "GET", "l"); !strings.Contains(said, "WRONGTYPE") {
		t.Errorf("the application in the restored database: %s", said)
	}
	if update := restore(); update.GetError() != notEmpty || facts(into) != want {
		t.Fatalf("the same backup twice: %v", update)
	}
	for what, command := range map[string][]string{"a key that expires": {"SET", "x", "1", "EX", "900"}, "a function": {"FUNCTION", "LOAD", "#!lua name=other\nredis.register_function('f', function() return 1 end)"}, "an index": {"FT.CREATE", "people", "SCHEMA", "f", "TEXT"}} {
		empty()
		if out := app(into, command...); strings.Contains(out, "ERR") {
			t.Fatalf("%s: %s", what, out)
		}
		if update := restore(); update.GetError() != notEmpty {
			t.Errorf("%s: %v", what, update)
		}
	}

	var inspected json.RawMessage
	if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+into+"/json", &inspected); err != nil {
		t.Fatal(err)
	}
	var top json.RawMessage
	archiver.midway.during = func() {
		if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+from+"/top?"+url.Values{"ps_args": {"-eo pid,args"}}.Encode(), &top); err != nil {
			t.Error(err)
		}
	}
	if update := dump(); !succeeded(update) {
		t.Fatalf("a second dump: %v", update)
	}
	if !strings.Contains(string(top), "redis-cli") || !strings.Contains(string(top), "--rdb") {
		t.Fatalf("no client among %s", top)
	}
	for where, text := range map[string]string{"agent's log": logs.String(), "inspect": string(inspected), "arguments": string(top)} {
		for _, hidden := range []string{dbPassword1, dbAdministrator, dumpNonce, identity.String(), "X-Amz-Signature"} {
			if strings.Contains(text, hidden) {
				t.Errorf("a secret in the %s", where)
			}
		}
	}
}
