//go:build integration

package actions

// ConfigureDatabase, DumpDatabase and RestoreDatabase against the official MongoDB images and a real
// S3-compatible storage (ADR 0038, #228 to #230), in containers made as the control plane makes them.
// Run with the other real Docker tests; s3test says what names the storage.

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// mongoImages are those of the control plane's catalogue.
var mongoImages = map[string]string{
	"9.0": "mongo@sha256:7b9242c378cf0c09f74b7c99bc42bf516ed129fdb6837fe83650bd21c8596539",
	"8.0": "mongo@sha256:6fe1fa3359df93c70add59458a3b799dfb9bed3354909ce77d8026227986248e",
}

// createMongo creates and starts a managed MongoDB with the command the control plane gives it.
func (a *realAgent) createMongo(major, name string, spec *agentv1.ContainerSpec) string {
	a.t.Helper()
	volume := name + "-data"
	a.forget([]string{name}, []string{volume})
	a.prepare()
	a.must("pull", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: mongoImages[major]}}}, 10*time.Minute)
	a.must("ensure volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: volume, Scratch: spec.GetScratch()}}}, time.Minute)
	spec.Name, spec.ImageRef, spec.DatabaseEngine = name, mongoImages[major], agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB
	spec.Command = []string{"mongod", "--replSet", "shipkeep", "--keyFile", "/data/db/shipkeep.key", "--bind_ip_all", "--oplogSize", "990", "--quiet"}
	spec.Mounts = []*agentv1.Mount{
		{ContainerPath: "/data/db", Source: &agentv1.Mount_VolumeName{VolumeName: volume}},
		{ContainerPath: "/data/configdb", Source: &agentv1.Mount_Tmpfs_{Tmpfs: &agentv1.Mount_Tmpfs{SizeBytes: 1 << 20, Mode: 0o700}}},
	}
	spec.Resources = &agentv1.Resources{CpuMillis: 2000, MemoryBytes: 1 << 30}
	id := a.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
	a.must("start", itStart(id), time.Minute)
	a.awaitMongo(id)
	return id
}

// awaitMongo waits until the engine listens. Its images refuse some kernels (ADR 0038): CI has none of
// them, and a machine that does cannot run these tests.
func (a *realAgent) awaitMongo(id string) {
	a.t.Helper()
	for since := time.Now(); ; time.Sleep(200 * time.Millisecond) {
		if out, code := a.mongo(id, "print('up');"); code == 0 && out == "up\n" {
			return
		}
		if state, err := a.engine.Container(a.t.Context(), id); err == nil && !state.State.Running {
			log := a.logOf(id)
			if strings.Contains(log, "12257600") && os.Getenv("CI") == "" {
				a.t.Skip("MongoDB refuses the kernel of this machine")
			}
			a.t.Fatalf("MongoDB stopped with code %d: %s", state.State.ExitCode, log)
		}
		if time.Since(since) > time.Minute {
			a.t.Fatal("MongoDB does not listen")
		}
	}
}

func (a *realAgent) logOf(id string) string {
	var log strings.Builder
	read, stop := context.WithTimeout(a.t.Context(), 2*time.Second)
	defer stop()
	_ = a.engine.FollowLogs(read, id, time.Time{}, func(line docker.LogLine) error { log.WriteString(line.Text + "\n"); return nil })
	return log.String()
}

// shell runs a whole script in a container.
func (a *realAgent) shell(id string, script []byte) (string, int) {
	a.t.Helper()
	settings := databaseSettings{engine: DockerExec(a.engine), poll: 50 * time.Millisecond, ending: 30 * time.Second}
	out, code, err := settings.run(a.t.Context(), id, mongoEngine{}.client(), script, 1<<20)
	if err != nil {
		a.t.Fatal(err)
	}
	return out, code
}

// mongo runs a script with a connection to the container's own engine, as nobody: `db` is the
// application's database, and `tell` prints what a command answers, or why it is refused.
func (a *realAgent) mongo(id, script string) (string, int) {
	a.t.Helper()
	return a.mongoAt(id, "127.0.0.1", "", script)
}

func (a *realAgent) mongoAt(id, host, login, script string) (string, int) {
	a.t.Helper()
	return a.shell(id, []byte(`const conn = new Mongo('mongodb://`+login+host+`:27017/app?directConnection=true&serverSelectionTimeoutMS=3000'), db = conn.getDB('app'), admin = conn.getDB('admin');
const tell = (name, run) => { try { const answer = run(); print(name + ': ' + (answer === undefined || answer.ok === 1 ? 'done' : JSON.stringify(answer))); } catch (e) { print(name + ': ' + (e.codeName || e.name)); } };
`+script+"\n"))
}

// asMongo runs a script as the administrator, as the agent does.
func (a *realAgent) asMongo(id, script string) string {
	a.t.Helper()
	out, code := a.shell(id, mongoScript("app", nil, mongoEnter, "const db = app;\n"+script+"\n"))
	if code != 0 {
		a.t.Fatalf("as the administrator: code %d, %s", code, out)
	}
	return strings.TrimSuffix(strings.TrimSuffix(out, "done\n"), "\n")
}

func configureMongo(container string, set ...string) *agentv1.ActionRequest {
	req := configureMongoRequest(set...)
	req.GetConfigureDatabase().ContainerId = container
	return &agentv1.ActionRequest{Action: req.Action}
}

func TestRealMongoHasExactlyTheLoginsOfItsSet(t *testing.T) {
	for major := range mongoImages {
		t.Run(major, func(t *testing.T) {
			agent := newRealAgent(t, nil)
			short := strings.ReplaceAll(major, ".", "")
			name, other, host := "sk-it-mongo"+short+"-r1-0", "sk-it-mongoc"+short+"-r1-0", "mongo"+short+".it.shop.internal"
			id := agent.createMongo(major, name, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{host}})
			client := agent.createMongo(major, other, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{"c-" + host}})
			outside := func(login, script string) string {
				t.Helper()
				out, _ := agent.mongoAt(client, host, login, script)
				return out
			}
			one, two := "app:"+dbPassword1+"@", "app_2:"+dbPassword2+"@"

			// Never configured: the network gets nothing, and cannot make the first user.
			for what, said := range map[string]string{
				"a write":    outside("", "tell('x', () => db.x.insertOne({ a: 1 }));"),
				"a user":     outside("", "tell('x', () => admin.runCommand({ createUser: 'x', pwd: 'xxxxxxxx', roles: ['root'] }));"),
				"a shutdown": outside("", "tell('x', () => admin.runCommand({ shutdown: 1 }));"),
			} {
				if said != "x: Unauthorized\n" {
					t.Errorf("before its first configuration, %s: %q", what, said)
				}
			}

			// The first script is stopped after each of its steps. The next run goes on from there.
			first := string(mongoScript("app", []string{"{logins}", "{ user: 'app', pwd: '" + dbPassword1 + "' }"}, mongoAdminister, mongoConfigure))
			for _, after := range []string{"fs.closeSync(file);\n", "fs.renameSync(held + '.new', held);\n}\n", "catch (e) { if (e.codeName !== 'AlreadyInitialized') throw e; }\n", "primary();\nif (!enter()) {\n", "mechanisms: ['SCRAM-SHA-256'] });\n"} {
				if strings.Count(first, after) != 1 {
					t.Fatalf("%d places after %q", strings.Count(first, after), after)
				}
				if out, code := agent.shell(id, []byte(strings.Replace(first, after, after+"process.exit(9);\n", 1))); code != 9 {
					t.Fatalf("stopped after %q: code %d, %s", after, code, out)
				}
			}
			configure := func(set ...string) {
				t.Helper()
				agent.must("configure", configureMongo(name, set...), 2*time.Minute)
			}
			configure("app", dbPassword1)
			users := func() string {
				return agent.asMongo(id, "print(admin.getCollection('system.users').find({}, { roles: 1 }).sort({ _id: 1 }).toArray().map(({ _id, roles }) => _id + '=' + roles.map(({ role, db }) => role + '@' + db).sort()).join(' '));")
			}
			if got := users(); got != "admin.shipkeep=root@admin app.app=dbAdmin@app,readWrite@app" {
				t.Fatalf("its users: %s", got)
			}

			// The administrator exists for nobody on the network, even with the right password, and not
			// either by the container's address there.
			password, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"cat", "/data/db/shipkeep.password"}})
			if len(password) != 43 {
				t.Fatalf("a password of %d characters", len(password))
			}
			administrator := "shipkeep:" + password + "@"
			for what, from := range map[string]string{"another container": client, "its own container": id} {
				out, _ := agent.shell(from, []byte("try { new Mongo('mongodb://"+administrator+host+":27017/admin?directConnection=true'); print('in'); } catch (e) { print(e.codeName); }"))
				if out != "AuthenticationFailed\n" {
					t.Errorf("the administrator from %s: %q", what, out)
				}
			}
			if out, _ := agent.mongo(id, "tell('x', () => admin.runCommand({ createUser: 'x', pwd: 'xxxxxxxx', roles: ['root'] }));"); out != "x: Unauthorized\n" {
				t.Errorf("a second first user: %q", out)
			}

			// The application does what it wants with its data, and nothing with the server.
			allowed := outside(one, `tell('write', () => { db.orders.insertOne({ n: 1 }); });
tell('index', () => { db.orders.createIndex({ n: 1 }); });
tell('view', () => db.createView('seen', 'orders', []));
tell('measures', () => db.createCollection('weather', { timeseries: { timeField: 't' } }));
tell('transaction', () => { const s = conn.startSession(); s.startTransaction(); s.getDatabase('app').orders.insertOne({ n: 2 }); s.getDatabase('app').other.insertOne({ n: 2 }); s.commitTransaction(); });
tell('changes', () => { db.orders.watch().close(); });
tell('out', () => { db.orders.aggregate([{ $out: 'copied' }]).toArray(); });
tell('drop', () => db.dropDatabase());`)
			if strings.Count(allowed, ": done\n") != 8 {
				t.Errorf("the application is refused something:\n%s", allowed)
			}
			refused := outside(one, `for (const [name, run] of Object.entries({
  other: () => { conn.getDB('other').x.insertOne({}); }, users: () => admin.runCommand({ usersInfo: 1 }), user: () => db.runCommand({ createUser: 'x', pwd: 'xxxxxxxx', roles: [] }), password: () => db.runCommand({ updateUser: 'app', pwd: 'xxxxxxxx' }),
  oplog: () => { conn.getDB('local').oplog.rs.findOne(); }, accounts: () => { admin.getCollection('system.users').findOne(); }, shutdown: () => admin.runCommand({ shutdown: 1 }), parameter: () => admin.runCommand({ setParameter: 1, logLevel: 1 }),
  log: () => admin.runCommand({ getLog: 'global' }), set: () => admin.runCommand({ replSetGetConfig: 1 }), lock: () => admin.runCommand({ fsync: 1, lock: true }), replay: () => admin.runCommand({ applyOps: [] }), host: () => admin.runCommand({ hostInfo: 1 }),
})) tell(name, run);`)
			if strings.Count(refused, ": Unauthorized\n") != 13 {
				t.Errorf("the application may do something with the server:\n%s", refused)
			}

			// A connection that writes until it is told to stop, or until it is refused.
			held := func(login string) <-chan string {
				t.Helper()
				ended := make(chan string, 1)
				user, _, _ := strings.Cut(login, ":")
				go func() {
					ended <- outside(login, `let why = 'told'; try { for (let n = 0; n < 600 && !db.stop.findOne(); n++) { db.beat.updateOne({ _id: '`+user+`' }, { $inc: { n: 1 } }, { upsert: true }); sleep(50); } } catch (e) { why = e.codeName; } print(why);`)
				}()
				for since := time.Now(); agent.asMongo(id, "print(db.beat.countDocuments({ _id: '"+user+"' }));") != "1"; {
					if time.Since(since) > 30*time.Second {
						t.Fatal("nobody writes")
					}
				}
				return ended
			}
			before := held(one)
			configure("app_2", dbPassword2, "app", dbPassword1)
			during := held(two)
			if got := users(); !strings.HasSuffix(got, "app.app=dbAdmin@app,readWrite@app app.app_2=dbAdmin@app,readWrite@app") {
				t.Fatalf("during a rotation: %s", got)
			}
			configure("app_2", dbPassword2)
			if why := <-before; why != "Unauthorized\n" {
				t.Errorf("a connection with the old login: %q", why)
			}
			agent.asMongo(id, "db.stop.insertOne({});")
			if why := <-during; why != "told\n" {
				t.Errorf("a rotation cut the new login: %q", why)
			}

			// Somebody who was the administrator for a moment leaves nothing.
			agent.asMongo(id, "admin.runCommand({ createUser: 'intruder', pwd: 'xxxxxxxx', roles: ['root'] }); conn.getDB('other').runCommand({ createUser: 'intruder', pwd: 'xxxxxxxx', roles: [] }); app.runCommand({ grantRolesToUser: 'app_2', roles: [{ role: 'root', db: 'admin' }] });")
			configure("app_2", dbPassword2)
			const final = "admin.shipkeep=root@admin app.app_2=dbAdmin@app,readWrite@app"
			if got := users(); got != final {
				t.Fatalf("after an intruder: %s", got)
			}

			// The same after a kill, with the same files, and no password anywhere else.
			files := func() string {
				out, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"find", "/data/db", "-maxdepth", "1", "-name", "shipkeep*", "-printf", "%f %m %U:%G %s\n"}})
				lines := strings.Split(out, "\n")
				slices.Sort(lines)
				return strings.Join(lines, "\n")
			}
			const wanted = "shipkeep.key 400 999:999 1008\nshipkeep.password 600 999:999 43"
			if got := files(); got != wanted {
				t.Errorf("its files:\n%s", got)
			}
			if err := agent.dockerPost(t.Context(), "/containers/"+id+"/kill", ""); err != nil {
				t.Fatal(err)
			}
			agent.must("start", itStart(id), time.Minute)
			configure("app_2", dbPassword2)
			if got := users(); got != final || files() != wanted {
				t.Errorf("after a kill: %s\n%s", got, files())
			}
			var inspected json.RawMessage
			if err := agent.dockerCall(t.Context(), http.MethodGet, "/containers/"+id+"/json", &inspected); err != nil {
				t.Fatal(err)
			}
			shells, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"grep", "-rhoE", password + "|" + dbPassword1 + "|" + dbPassword2, "/tmp", "/dev/shm"}})
			// The shell ran many times by now: it wrote no log, and told nobody.
			told, _ := agent.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"find", "/tmp", "/data/db", "-name", "*_log", "-path", "*mongosh*"}})
			if told != "" {
				t.Errorf("the shell's own logs: %s", told)
			}
			for where, text := range map[string]string{"inspect": string(inspected), "engine's log": agent.logOf(id), "shell's own logs": shells} {
				for _, secret := range []string{dbPassword1, dbPassword2, password} {
					if strings.Contains(text, secret) {
						t.Errorf("a password in the %s", where)
					}
				}
			}
		})
	}
}

// What a database may hold: rules that some documents do not follow, measures over time, a view, a
// function, a size that is kept, names that are words of the tools, and enough to last.
const mongoData = `db.createCollection('strict', { validator: { n: { $type: 'int' } } });
db.runCommand({ insert: 'strict', documents: [{ _id: 1, n: 'text' }], bypassDocumentValidation: true });
db.createCollection('weather', { timeseries: { timeField: 't', metaField: 'm' } });
db.weather.insertMany(Array.from({ length: 300 }, (_, i) => ({ t: new Date(1.7e12 + i * 6e4), m: i % 3, v: i })));
db.createCollection('capped', { capped: true, size: 100000, max: 10 });
db.capped.insertMany(Array.from({ length: 20 }, (_, i) => ({ i })));
db.createView('seen', 'strict', [{ $match: {} }]);
db.getCollection('system.js').insertOne({ _id: 'f', value: Code('function () { return 1; }') });
db.getCollection('Failed: oplog overflow').insertOne({ _id: 'é 日本', d: NumberDecimal('1.10'), l: NumberLong('9007199254740993'), b: BinData(0, 'AAEC/w==') });
db.keyed.createIndex({ a: 1, b: -1 }, { unique: true, name: 'a name', partialFilterExpression: { a: { $gt: 1 } } });
db.keyed.insertMany(Array.from({ length: 500 }, (_, i) => ({ a: i, b: -i })));
for (const name of ['a_first', 'z_last']) db[name].insertMany(Array.from({ length: 10000 }, (_, i) => ({ _id: i, amount: 1000, pad: 'x'.repeat(200) })));
for (const name of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) for (let k = 0; k < 10; k++) db[name].insertMany(Array.from({ length: 500 }, (_, i) => ({ k, i, b: require('crypto').randomBytes(1400).toString('base64') })));`

// mongoFacts is all of it but the two collections that money moves between, and their total. From 9.0 on,
// a collection of measures also says `fixedBucketing`, which one of 8.0 gets when it comes back there.
const mongoFacts = `const all = ['strict', 'weather', 'capped', 'seen', 'Failed: oplog overflow', 'keyed', 'm1', 'm6'];
const infos = db.getCollectionInfos().filter(({ name }) => all.includes(name)).map(({ name, type, options }) => [name, type, JSON.stringify(options).replace(',"fixedBucketing":true', '')]).sort(([a], [b]) => a < b ? -1 : 1);
const indexes = ['strict', 'keyed', 'capped'].map((name) => db.getCollection(name).getIndexes().map(({ key, name, unique, partialFilterExpression }) => [key, name, unique, partialFilterExpression]));
const sums = all.map((name) => require('crypto').createHash('sha256').update(db.getCollection(name).find().toArray().map((d) => EJSON.stringify(d)).sort().join()).digest('hex'));
const total = ['a_first', 'z_last'].map((name) => db[name].aggregate([{ $group: { _id: null, s: { $sum: '$amount' } } }]).toArray()[0].s).reduce((a, b) => a + b);
print(JSON.stringify([infos, indexes, sums, db.getCollection('system.js').countDocuments()]), total);`

func TestRealMongoRestoresWhatWasDumpedAndNothingElse(t *testing.T) {
	// A backup of 8.0 also comes back in 9.0, which is how a database changes its version.
	for _, versions := range [][2]string{{"8.0", "9.0"}, {"9.0", "9.0"}} {
		t.Run(versions[0], func(t *testing.T) {
			short := strings.ReplaceAll(versions[0], ".", "")
			bench := newCopyBench(t, "", "shipkeep/it-restore-mongo"+short+".age")
			bench.kind, bench.line = agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB, "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 mongodb-"+versions[0]+" "+dumpNonce
			source, target := "sk-it-mongofrom"+short+"-r1-0", "sk-it-mongointo"+short+"-r1-0"
			from := bench.createMongo(versions[0], source, &agentv1.ContainerSpec{Network: itNetwork, NetworkAliases: []string{"from" + short + ".it.shop.internal"}})
			// As for a restore test: no network at all.
			into := bench.createMongo(versions[1], target, &agentv1.ContainerSpec{Scratch: true, RestartPolicy: &agentv1.RestartPolicy{Mode: agentv1.RestartPolicy_MODE_NEVER}})
			for _, name := range []string{source, target} {
				bench.must("configure", configureMongo(name, "app", dbPassword1), 2*time.Minute)
			}
			bench.asMongo(from, mongoData)
			app := "app:" + dbPassword1 + "@"

			// nothing is what a copy leaves behind it: no login, no password, no operation.
			nothing := func(after, id string) {
				t.Helper()
				users := bench.asMongo(id, "print(admin.getCollection('system.users').find().sort({ _id: 1 }).toArray().map(({ _id }) => _id).join(), admin.getCollection('system.roles').countDocuments());")
				files, _ := bench.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"ls", "/dev/shm"}})
				running, _ := bench.inside(t.Context(), id, docker.ExecConfig{User: "mongodb", Argv: []string{"pgrep", "-c", "mongodump|mongorestore"}})
				if users != "admin.shipkeep,app.app 0" || files != "" || running != "0" {
					t.Errorf("after %s: users %s, files %q, %s tools", after, users, files, running)
				}
			}
			compensated := func(what, says string, update *agentv1.ActionUpdate) {
				t.Helper()
				if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != says {
					t.Errorf("%s: %v", what, update)
				}
			}
			dumping := func() *agentv1.ActionUpdate {
				t.Helper()
				bench.control.Start()
				return bench.send(bench.dumpRequest(source), 5*time.Minute)
			}

			// A collection takes another name meanwhile: no archive, and nothing left.
			bench.archiver.midway.during = func() {
				if out, _ := bench.mongoAt(from, "127.0.0.1", app, "tell('x', () => { db.keyed.aggregate([{ $out: 'report' }]).toArray(); });"); out != "x: done\n" {
					t.Errorf("no rename: %s", out)
				}
			}
			compensated("a rename", "a collection of the database was renamed during the backup", dumping())
			nothing("a rename", from)
			bench.asMongo(from, "db.report.drop();")

			// The logins cannot change meanwhile: a restore could not write that back.
			bench.archiver.midway.during = func() {
				if update := bench.send(configureMongo(source, "app_2", dbPassword2), time.Minute); update.GetError() != "a backup or a restore of it is running" {
					t.Errorf("the logins changed during a dump: %v", update)
				}
				if out, _ := bench.mongoAt(into, "127.0.0.1", "", "print('alive');"); out != "alive\n" {
					t.Errorf("the other server: %s", out)
				}
			}
			bench.control.Start()
			if update := dumping(); !succeeded(update) {
				t.Fatalf("a dump: %v", update)
			}
			nothing("a dump", from)

			// The agent stops in the middle of one. When the action comes again, it ends what is left.
			ctx, crash := context.WithCancel(t.Context())
			bench.archiver.midway.during = crash
			bench.control.Start()
			req := bench.dumpRequest(source)
			req.ActionId, req.IdempotencyKey, req.LeaseEpoch, req.DeadlineUnixMs = testID[:34]+"91", "it:crash:mongo", 1, time.Now().Add(5*time.Minute).UnixMilli()
			bench.dispatcher.Handle(ctx, req, (&recorder{}).send)
			crash()
			bench.archiver.midway.during = nil
			if users := bench.asMongo(from, "print(admin.getCollection('system.users').countDocuments());"); users != "3" {
				t.Errorf("stopped in the middle: %s users", users)
			}
			again := &recorder{}
			bench.dispatcher.Handle(t.Context(), req, again.send)
			compensated("the agent stops", "the agent stopped during the backup or the restore", again.last(t))
			nothing("a stop of the agent", from)

			// Money moves between two collections, in transactions, while the dump reads one then the other.
			moving := make(chan string, 1)
			go func() {
				out, _ := bench.mongoAt(from, "127.0.0.1", app, `const s = conn.startSession(), a = s.getDatabase('app'), some = (n) => Math.floor(Math.random() * n); let moves = 0;
for (; moves < 50000 && !db.stop.findOne(); moves++) { const m = 1 + some(90), [p, q] = some(2) ? ['a_first', 'z_last'] : ['z_last', 'a_first'];
  s.startTransaction(); a[p].updateOne({ _id: some(10000) }, { $inc: { amount: -m } }); a[q].updateOne({ _id: some(10000) }, { $inc: { amount: m } }); s.commitTransaction(); }
print(moves);`)
				moving <- out
			}()
			for since := time.Now(); bench.asMongo(from, "print(db.a_first.countDocuments({ amount: { $ne: 1000 } }) > 0);") != "true"; {
				if time.Since(since) > 30*time.Second {
					t.Fatal("no money moves")
				}
			}
			dumped := bench.dump(source)
			if state := bench.asMongo(from, "print(db.stop.countDocuments()); db.stop.insertOne({});"); state != "0" {
				t.Fatalf("money stopped before the end of the dump: %s", state)
			}
			t.Logf("%s moves, %d bytes", strings.TrimSpace(<-moving), dumped.GetSizeBytes())
			bench.asMongo(from, "db.stop.drop();")
			want := bench.asMongo(from, mongoFacts)
			if dumped.Tables == nil || dumped.GetTables() != 13 || !strings.HasSuffix(want, " 20000000") {
				t.Fatalf("%d collections, %s", dumped.GetTables(), want)
			}

			// A backup that was cut brings an error and a part of it, which the next restore sees.
			good := bench.control.Get()
			bench.control.Put(good[:len(good)-1])
			if update := bench.restore(dumped, target); succeeded(update) {
				t.Fatalf("an archive that was cut: %v", update)
			}
			nothing("an archive that was cut", into)
			bench.control.Put(good)
			bench.asMongo(into, "db.dropDatabase();")

			restored := bench.restore(dumped, target)
			if !succeeded(restored) || restored.GetResult().GetTransfer().GetTables() != 13 {
				t.Fatalf("the restore: %v\n%s", restored, bench.explain())
			}
			nothing("a restore", into)
			if got := bench.asMongo(into, mongoFacts); got != want {
				t.Fatalf("restored:\n%s\nwant:\n%s", got, want)
			}
			if out, _ := bench.mongoAt(into, "127.0.0.1", app, "tell('x', () => { db.keyed.insertOne({ a: 9999, b: 1 }); });"); out != "x: done\n" {
				t.Errorf("the application in the restored database: %s", out)
			}
			if update := bench.restore(dumped, target); update.GetError() != "the database already holds something" {
				t.Errorf("the same backup twice: %v", update)
			}
			for what, make := range map[string]string{"an empty collection": "db.createCollection('x');", "a view": "db.createView('x', 'y', []);", "a function": "db.getCollection('system.js').insertOne({ _id: 'g', value: 1 });"} {
				bench.asMongo(into, "db.dropDatabase(); "+make)
				if update := bench.restore(dumped, target); update.GetError() != "the database already holds something" {
					t.Errorf("%s: %v", what, update)
				}
			}
			for _, secret := range []string{dumpNonce, bench.identity.String(), dbPassword1} {
				if strings.Contains(bench.logs.String(), secret) || strings.Contains(bench.logOf(from)+bench.logOf(into), secret) {
					t.Error("a secret in a log")
				}
			}
		})
	}
}
