package actions

import (
	"context"
	"errors"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// databaseEngine is what the agent knows of one engine: its own programs, always with the same
// arguments, what they read on their standard input, and what their ends mean (ADR 0038). A name it
// is given matches databaseName, and is none it keeps.
type databaseEngine interface {
	// name marks the engine's containers, and starts the subject of its backups.
	name() string
	// keeps says whether a database or a login of that name is the engine's own, or the agent's.
	keeps(name string) bool
	// accepts says whether logins, each valid by itself, can be the whole set of database.
	accepts(database string, logins []databaseLogin) bool
	// client is the engine's client, as its administrator, which reads a script.
	client() docker.ExecConfig

	// configure makes the logins of database exactly a set. errDatabaseStarting asks to try again.
	configure(ctx context.Context, client databaseClient, database string, logins []databaseLogin) error

	// tables counts what a dump holds and a restore brings back: the tables of database, and neither a
	// view nor a temporary one. Asked before a dump, it also says whether one can be made now:
	// errDatabaseStarting asks to try again.
	tables(ctx context.Context, client databaseClient, database string) (uint32, error)
	// dump is the tool that prints database, for the backup of action.
	dump(database, action string) docker.ExecConfig
	// dumpCause is the fixed cause for what dump's tool said when it failed.
	dumpCause(said string) string
	// endDump ends in the engine what a dump that failed left there, and fails until nothing is left.
	endDump(ctx context.Context, client databaseClient, action string) error

	// restoresUnder says whether a restore runs under login, which is nil when the action has none.
	restoresUnder(login *databaseLogin) bool
	// restore is the tool that reads a backup into database, once it found the database ready and
	// empty; errDatabaseStarting asks to try again.
	restore(ctx context.Context, client databaseClient, database string, login *databaseLogin, action string) (docker.ExecConfig, error)
	// restoreCause is the fixed cause for what restore's tool said when it failed.
	restoreCause(said string) string
	// endRestore ends in the engine what a restore that failed left there, and fails until nothing is left.
	endRestore(ctx context.Context, client databaseClient, database string, login *databaseLogin, action string) error
}

// databaseEngines are the engines this agent knows.
var databaseEngines = map[agentv1.DatabaseEngine]databaseEngine{
	agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL: postgresEngine{},
	agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL:      mysqlEngine{},
	agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB:    mysqlEngine{mariadb: true},
}

// errEngine: an engine of the contract, or of a later one, that this agent cannot handle yet.
var errEngine = errors.New("database engine not supported by this agent")

// knownEngine is an engine this agent handles.
func knownEngine(engine agentv1.DatabaseEngine) (databaseEngine, error) {
	if engine == agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED {
		return nil, errInput
	}
	known, found := databaseEngines[engine]
	if !found {
		return nil, errEngine
	}
	return known, nil
}

// databaseClient runs an engine's client in the container of one database.
type databaseClient struct {
	settings  *databaseSettings
	container string
	config    docker.ExecConfig
}

// run gives script to the client, and returns what it printed and its exit code.
func (c databaseClient) run(ctx context.Context, script []byte) (string, int, error) {
	return c.read(ctx, script, maxDatabaseOutput)
}

// read is run for a script that may print more, up to limit.
func (c databaseClient) read(ctx context.Context, script []byte, limit int) (string, int, error) {
	return c.settings.run(ctx, c.container, c.config, script, limit)
}

// pause waits a moment before a script looks again.
func (c databaseClient) pause(ctx context.Context) error {
	select {
	case <-time.After(c.settings.poll):
		return nil
	case <-ctx.Done():
		return ctx.Err() //nolint:wrapcheck // the action's own end
	}
}
