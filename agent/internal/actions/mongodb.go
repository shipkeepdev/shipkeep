package actions

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// mongoEngine is MongoDB, run as a replica set of one member: only that has an oplog, and only the
// oplog makes a dump of one instant. Its administrator is let in from inside the container alone, with a
// password that the container drew and that only the database's volume holds.
type mongoEngine struct{}

const (
	// mongoReader and mongoWriter are the logins of one dump and of one restore: made for it, dropped
	// after it, and let in from inside the container alone.
	mongoReader = "shipkeep_dump"
	mongoWriter = "shipkeep_restore"
	// mongoKey is the key of the set, which MongoDB wants before it starts.
	mongoKey = "/data/db/shipkeep.key"
	// mongoSettings is the shell's configuration for everybody in the container, a person's terminal
	// included. It tells MongoDB who runs it, and writes each command in a log, unless told not to.
	mongoSettings = "/etc/mongosh.conf"
	mongoQuiet    = "mongosh:\n  enableTelemetry: false\n  disableLogging: true\n"
	// mongoLent is where a copy's tool reads its password: in the container's memory.
	mongoLent = "/dev/shm/shipkeep.yaml"
	// mongoAccount is the number of the image's own account, its user and its group.
	mongoAccount = 999
	// mongoStarting and mongoClosed are how a script ends when the engine is not ready for it.
	mongoStarting, mongoClosed = 3, 4
)

func (mongoEngine) name() string { return "mongodb" }

// keeps names the databases of MongoDB, and the logins of the agent.
func (mongoEngine) keeps(name string) bool {
	return name == "admin" || name == "config" || name == "local" || name == "test" || strings.HasPrefix(name, "shipkeep")
}

// accepts takes one login, or two that each have a name: a new password on the same login would cut
// nobody who is connected with the old one.
func (mongoEngine) accepts(_ string, logins []databaseLogin) bool {
	return len(logins) == 1 || logins[0].name != logins[1].name
}

// configuresAlone: a login that changes during a dump is written in the oplog that the dump ends with,
// and no restore may write it back.
func (mongoEngine) configuresAlone() bool { return true }

// mongoTool is one of the image's programs, under its own account. They keep their own logs at home,
// which is the database's volume in this image.
func mongoTool(argv ...string) docker.ExecConfig {
	return docker.ExecConfig{User: "mongodb", Argv: argv, Env: []secret.String{secret.NewString("HOME=/tmp")}}
}

// client reads a script on its standard input, always with these arguments. It connects to nothing by
// itself: the script does, and says when it could not.
func (mongoEngine) client() docker.ExecConfig {
	return mongoTool("mongosh", "--quiet", "--norc", "--nodb", "--file", "/dev/stdin")
}

// seed is the key of the set, which each volume has of its own and which leaves it for nobody, and the
// settings of the shell.
func (mongoEngine) seed() ([]seedFile, error) {
	key := make([]byte, 756)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("draw the key of the set: %w", err)
	}
	return []seedFile{
		{path: mongoKey, mode: 0o400, owner: mongoAccount, data: []byte(base64.StdEncoding.EncodeToString(key))},
		{path: mongoSettings, mode: 0o644, data: []byte(mongoQuiet)},
	}, nil
}

// The scripts. {database} and {login} are names of databaseName's grammar, passwords have letters,
// digits, - and _ alone, and the rest is fixed text: nothing in them needs escaping.
const (
	// Each script ends with one of the two codes above when the engine starts, goes away, or has no
	// administrator yet, and with 1 for anything else.
	mongoBegin = `const fs = require('fs');
const over = (word, code) => { print(word); process.exit(code); };
const away = (e) => /^MongoNetwork|^MongoServerSelection/.test(e.name) || [91, 189, 10107, 11600, 11602, 13435, 13436].includes(e.code);
try {
const address = 'mongodb://127.0.0.1:27017/?directConnection=true&serverSelectionTimeoutMS=5000';
const conn = new Mongo(address), admin = conn.getDB('admin'), app = conn.getDB('{database}');
const held = '/data/db/shipkeep.password', inside = [{ clientSource: ['127.0.0.1', '::1'] }];
const state = () => admin.runCommand({ hello: 1 });
const primary = () => { for (let n = 0; !state().isWritablePrimary; n++) { if (n > 200) over('starting', 3); sleep(100); } };
const enter = () => {
  if (!fs.existsSync(held)) return false;
  try { return admin.auth('shipkeep', fs.readFileSync(held, 'utf8')).ok === 1; } catch (e) { if (e.codeName === 'AuthenticationFailed') return false; throw e; }
};
`
	mongoEnd = `
print('done');
} catch (e) { if (away(e)) over('starting', 3); throw e; }
`
	mongoEnter = `if (state().setName) primary();
if (!enter()) over('closed', 4);
`
	// The password is drawn and kept before the administrator that it opens is made, and the
	// administrator is made before it is restricted, since MongoDB does not take both at once for its
	// first user. Stopped anywhere, the next run goes on from there.
	mongoAdminister = `if (!fs.existsSync(held)) {
  const file = fs.openSync(held + '.new', 'w', 0o600);
  fs.writeSync(file, require('crypto').randomBytes(32).toString('base64url'));
  fs.fsyncSync(file);
  fs.closeSync(file);
  fs.renameSync(held + '.new', held);
}
if (!state().setName) try {
  admin.runCommand({ replSetInitiate: { _id: 'shipkeep', members: [{ _id: 0, host: '127.0.0.1:27017' }] } });
} catch (e) { if (e.codeName !== 'AlreadyInitialized') throw e; }
primary();
if (!enter()) {
  admin.runCommand({ createUser: 'shipkeep', pwd: fs.readFileSync(held, 'utf8'), roles: ['root'], mechanisms: ['SCRAM-SHA-256'] });
  if (!enter()) throw new Error('the administrator is refused');
}
const [me] = admin.runCommand({ usersInfo: 'shipkeep', showAuthenticationRestrictions: true }).users;
if (JSON.stringify(me.authenticationRestrictions) !== JSON.stringify(inside)) admin.runCommand({ updateUser: 'shipkeep', authenticationRestrictions: inside });
`
	// A login that is dropped is refused at its next command; killAllSessions ends the one it runs.
	mongoConfigure = `const roles = [{ role: 'readWrite', db: '{database}' }, { role: 'dbAdmin', db: '{database}' }];
const logins = [{logins}];
for (const { user, pwd } of logins) {
  const set = { pwd, roles, mechanisms: ['SCRAM-SHA-256'], authenticationRestrictions: [] };
  const known = app.runCommand({ usersInfo: user }).users.length > 0;
  app.runCommand(known ? { updateUser: user, ...set } : { createUser: user, ...set });
}
const kept = ['admin.shipkeep', ...logins.map(({ user }) => '{database}.' + user)];
const others = admin.getCollection('system.users').find({}, { user: 1, db: 1 }).toArray().filter(({ _id }) => !kept.includes(_id));
for (const { user, db } of others) conn.getDB(db).runCommand({ dropUser: user });
if (others.length) admin.runCommand({ killAllSessions: others.map(({ user, db }) => ({ user, db })) });
`
	// A collection of measures over time is one, and what MongoDB keeps for it is none.
	mongoTables = `print(app.getCollectionInfos({}, { nameOnly: true }).filter(({ name, type }) => type !== 'view' && !name.startsWith('system.')).length);
`
	// A view and a stored function are listed with the collections.
	mongoHolds = `print(app.getCollectionInfos({}, { nameOnly: true }).length ? 'holding' : 'empty');
`
	// mongoRetire drops the login of a copy with what it runs.
	mongoRetire = `const copier = '{login}', named = (db, command) => { try { db.runCommand(command); } catch (e) { if (!['UserNotFound', 'RoleNotFound'].includes(e.codeName)) throw e; } };
named(admin, { dropUser: copier });
named(admin, { dropRole: copier });
admin.runCommand({ killAllSessions: [{ user: copier, db: 'admin' }] });
`
	mongoRetired = `const running = () => admin.aggregate([{ $currentOp: { allUsers: true } }]).toArray().some(({ effectiveUsers }) => (effectiveUsers || []).some(({ user }) => user === copier));
for (let n = 0; running(); n++) { if (n > 50) over('running', 1); sleep(100); }
`
	// From 9.0 on, the tools read what MongoDB stores as it is stored, which is a right of its own.
	mongoLend = `const raw = admin.runCommand({ buildInfo: 1 }).versionArray[0] >= 9 ? ['performRawDataOperations'] : [];
const on = (collection, actions) => ({ resource: { db: '{database}', collection }, actions });
const buckets = (actions) => ({ resource: { db: '{database}', system_buckets: '' }, actions: [...actions, ...raw] });
admin.runCommand({ createRole: copier, privileges: [{privileges}, ...(raw.length ? [on('', raw)] : [])], roles: [{roles}] });
admin.runCommand({ createUser: copier, pwd: '{password}', roles: [copier], mechanisms: ['SCRAM-SHA-256'], authenticationRestrictions: inside });
admin.runCommand({ appendOplogNote: 1, data: { shipkeep: copier } });
`
	// A dump reads the application's database, and the oplog with what it needs to find where to start.
	mongoReads = `buckets(['find', 'listIndexes', 'collStats']), { resource: { db: 'local', collection: 'oplog.rs' }, actions: ['find', ...raw] }, { resource: { db: 'config', collection: 'transactions' }, actions: ['find'] }, { resource: { db: 'config', collection: '' }, actions: ['listCollections'] }`
	// A restore writes in the application's database alone. The engine checks each operation of the
	// oplog against these rights too, so one on any other database is refused.
	mongoWrites = `...[['system.views'], ['system.js']].map(([name]) => on(name, write)), buckets(write), { resource: { cluster: true }, actions: ['applyOps'] }`
	mongoWrite  = `const write = ['find', 'insert', 'update', 'remove', 'createCollection', 'createIndex', 'collMod', 'collStats', 'listIndexes', 'bypassDocumentValidation', 'dropCollection', 'dropIndex', 'convertToCapped'];
`
)

// mongoScript joins parts of a script, with the names they hold.
func mongoScript(database string, pairs []string, parts ...string) []byte {
	script := mongoBegin + strings.Join(parts, "") + mongoEnd
	script = strings.NewReplacer(pairs...).Replace(script)
	return []byte(strings.ReplaceAll(script, "{database}", database))
}

// errMongoEnded: the client did not run a script to its end.
var errMongoEnded = errors.New("the database client ended")

// mongoAsk runs a script, and returns what it printed before its last word.
func mongoAsk(ctx context.Context, client databaseClient, script []byte) (string, error) {
	output, code, err := client.run(ctx, script)
	if err != nil {
		return "", err
	}
	answer, done := strings.CutSuffix(output, "done\n")
	switch {
	case code == 0 && done:
		return answer, nil
	case code == mongoStarting && strings.HasSuffix(output, "starting\n"):
		return "", errDatabaseStarting
	case code == mongoClosed && strings.HasSuffix(output, "closed\n"):
		// Its administrator was not made yet, or not to the end: nobody but that one can help.
		return "", causeError{cause: causeDatabaseNotReady}
	default:
		return "", fmt.Errorf("%w with code %d", errMongoEnded, code)
	}
}

// configure makes the logins of database exactly a set, after the administrator that does it.
func (mongoEngine) configure(ctx context.Context, client databaseClient, database string, logins []databaseLogin) error {
	set := make([]string, 0, len(logins))
	for _, login := range logins {
		set = append(set, "{ user: '"+login.name+"', pwd: '"+login.password.Expose()+"' }")
	}
	_, err := mongoAsk(ctx, client, mongoScript(database, []string{"{logins}", strings.Join(set, ", ")}, mongoAdminister, mongoConfigure))
	return err
}

func (mongoEngine) tables(ctx context.Context, client databaseClient, database string) (uint32, error) {
	answer, err := mongoAsk(ctx, client, mongoScript(database, nil, mongoEnter, mongoTables))
	if err != nil {
		return 0, err
	}
	count, err := strconv.ParseUint(strings.TrimSuffix(answer, "\n"), 10, 32)
	if err != nil {
		return 0, errors.New("the database client printed no number")
	}
	return uint32(count), nil
}

// mongoCopies are the arguments that both tools have. `--archive` alone is the standard output of one
// and the standard input of the other.
func mongoCopies(tool, login string, more ...string) docker.ExecConfig {
	return mongoTool(slices.Concat([]string{tool, "--config=" + mongoLent, "--host=127.0.0.1", "--port=27017", "--username=" + login, "--authenticationDatabase=admin", "--archive"}, more)...)
}

// dump prints all that its login may read, which is one database, then what the oplog recorded
// meanwhile: a restore that replays it brings back the instant at which the dump ended.
func (mongoEngine) dump(string, string) docker.ExecConfig {
	return mongoCopies("mongodump", mongoReader, "--oplog")
}

// mongoFailed is what the tools say last when they fail. What comes before names collections.
var mongoFailed = regexp.MustCompile(`(?m)^\S+\tFailed: (.*)$`)

func mongoFailure(said string) string {
	found := mongoFailed.FindAllStringSubmatch(said, -1)
	if len(found) == 0 {
		return ""
	}
	return found[len(found)-1][1]
}

func (mongoEngine) dumpCause(said string) string {
	switch why := mongoFailure(said); {
	case strings.HasSuffix(why, "cannot dump with oplog while renames occur"):
		return causeDumpRenamed
	case strings.HasPrefix(why, "oplog overflow"):
		return causeDumpTooLong
	default:
		return causeDumpFailed
	}
}

// lend makes the login of one copy and gives its tool the password.
func (mongoEngine) lend(ctx context.Context, client databaseClient, database string, restoring bool) error {
	drawn := make([]byte, 32)
	if _, err := rand.Read(drawn); err != nil {
		return fmt.Errorf("draw the password of a copy: %w", err)
	}
	password := secret.NewString(base64.RawURLEncoding.EncodeToString(drawn))
	login, before, privileges, roles := mongoReader, "", mongoReads, "{ role: 'read', db: '{database}' }"
	if restoring {
		login, before, privileges, roles = mongoWriter, mongoWrite, mongoWrites, "{ role: 'readWrite', db: '{database}' }, { role: 'dbAdmin', db: '{database}' }"
	}
	lend := strings.NewReplacer("{privileges}", privileges, "{roles}", roles).Replace(mongoLend)
	if _, err := mongoAsk(ctx, client, mongoScript(database, []string{"{login}", login, "{password}", password.Expose()}, mongoEnter, mongoRetire, before, lend)); err != nil {
		return err
	}
	_, err := client.tool(ctx, []byte("password: \""+password.Expose()+"\"\n"), "install", "-m", "600", "/dev/stdin", mongoLent)
	return err
}

// takeBack drops the login of a copy, whatever it still runs, and forgets its password.
func (mongoEngine) takeBack(ctx context.Context, client databaseClient, restoring bool) error {
	login := mongoReader
	if restoring {
		login = mongoWriter
	}
	if _, err := mongoAsk(ctx, client, mongoScript("admin", []string{"{login}", login}, mongoEnter, mongoRetire, mongoRetired)); err != nil {
		return err
	}
	_, err := client.tool(ctx, nil, "rm", "-f", mongoLent)
	return err
}

func (e mongoEngine) endDump(ctx context.Context, client databaseClient, _ string) error {
	return e.takeBack(ctx, client, false)
}

// restoresUnder refuses a login: a restore has its own.
func (mongoEngine) restoresUnder(login *databaseLogin) bool { return login == nil }

// restore writes a backup into an empty database, then replays the oplog that ends it. It stops at the
// first error: MongoDB has no transaction around it, so what came before stays. The documents that a
// database took before it had a rule against them come back too.
func (mongoEngine) restore(ctx context.Context, client databaseClient, backup databaseRestore) (docker.ExecConfig, error) {
	answer, err := mongoAsk(ctx, client, mongoScript(backup.database, nil, mongoEnter, mongoHolds))
	switch {
	case err != nil:
		return docker.ExecConfig{}, err
	case answer == "holding\n":
		return docker.ExecConfig{}, causeError{cause: causeDatabaseNotEmpty}
	case answer != "empty\n":
		return docker.ExecConfig{}, errMongoEnded
	}
	return mongoCopies("mongorestore", mongoWriter, "--oplogReplay", "--stopOnError", "--bypassDocumentValidation"), nil
}

func (mongoEngine) restoreCause(said string) string {
	switch why := mongoFailure(said); {
	case strings.Contains(why, "(Unauthorized)"):
		return causeRestoreDenied
	case strings.Contains(why, "No space left on device"), strings.Contains(why, "OutOfDiskSpace"):
		return docker.CauseDiskFull
	default:
		return causeRestoreFailed
	}
}

// load has nothing left to do: the tool is the engine's client.
func (mongoEngine) load(context.Context, databaseClient, databaseRestore) error { return nil }

func (e mongoEngine) endRestore(ctx context.Context, client databaseClient, _ databaseRestore) error {
	return e.takeBack(ctx, client, true)
}

// leaves: a restore keeps nothing of the backup in a file.
func (mongoEngine) leaves() string { return "" }
