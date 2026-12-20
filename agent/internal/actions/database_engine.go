package actions

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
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
	// restore is the tool that reads a backup into its database, once it found the database ready and
	// empty; errDatabaseStarting asks to try again.
	restore(ctx context.Context, client databaseClient, backup databaseRestore) (docker.ExecConfig, error)
	// restoreCause is the fixed cause for what restore's tool said when it failed.
	restoreCause(said string) string
	// load is what is left to do once the tool took the whole backup, and it was verified: nothing for
	// an engine whose tool is its client.
	load(ctx context.Context, client databaseClient, backup databaseRestore) error
	// endRestore ends in the engine what a restore that failed left there, and fails until nothing is left.
	endRestore(ctx context.Context, client databaseClient, backup databaseRestore) error
	// leaves is the file of the database's volume where a restore that failed may have left its backup,
	// when the database stopped before endRestore could ask it. None for an engine without one.
	leaves() string
}

// databaseRestore is one backup on its way back.
type databaseRestore struct {
	database string
	// login is the one the restore runs under, when the action has one.
	login *databaseLogin
	// action names its sessions.
	action string
	// size is the archive's.
	size uint64
}

// administeredEngine is an engine that lets its administrator in with a password alone.
type administeredEngine interface {
	databaseEngine
	// as is the engine with that password.
	as(administrator secret.String) databaseEngine
}

// lendingEngine is an engine whose dumps and restores run under a login made for each of them, rather
// than under one that is always there.
type lendingEngine interface {
	databaseEngine
	// configuresAlone says whether the logins of a database stay as they are while a copy of it runs.
	configuresAlone() bool
	// lend makes the login, just before the tool runs.
	lend(ctx context.Context, client databaseClient, database string, restoring bool) error
	// takeBack drops it. After a failure, endDump and endRestore do.
	takeBack(ctx context.Context, client databaseClient, restoring bool) error
}

// seededEngine is an engine that wants files of its own in its container before it starts.
type seededEngine interface {
	databaseEngine
	seed() ([]seedFile, error)
}

// seedFile is one of them, for one account.
type seedFile struct {
	path        string
	mode, owner int
	data        []byte
}

// databaseEngines are the engines this agent knows.
var databaseEngines = map[agentv1.DatabaseEngine]databaseEngine{
	agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL: postgresEngine{},
	agentv1.DatabaseEngine_DATABASE_ENGINE_MYSQL:      mysqlEngine{},
	agentv1.DatabaseEngine_DATABASE_ENGINE_MARIADB:    mysqlEngine{mariadb: true},
	agentv1.DatabaseEngine_DATABASE_ENGINE_REDIS:      redisEngine{},
	agentv1.DatabaseEngine_DATABASE_ENGINE_MONGODB:    mongoEngine{},
}

// errEngine: an engine of the contract, or of a later one, that this agent cannot handle yet.
var errEngine = errors.New("database engine not supported by this agent")

// knownEngine is an engine this agent handles, with its administrator's password when it needs one:
// an action that has none then, or has one for another engine, is refused.
func knownEngine(engine agentv1.DatabaseEngine, administrator string) (databaseEngine, error) {
	if engine == agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED {
		return nil, errInput
	}
	known, found := databaseEngines[engine]
	if !found {
		return nil, errEngine
	}
	administered, needs := known.(administeredEngine)
	switch {
	case needs && databasePassword.MatchString(administrator):
		return administered.as(secret.NewString(administrator)), nil
	case needs || administrator != "":
		return nil, errInput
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

// tool runs one of the image's own small programs, under the account of the engine's client, always
// with the same arguments, and returns what it printed. One that does not end with 0 has failed.
func (c databaseClient) tool(ctx context.Context, input []byte, argv ...string) (string, error) {
	output, code, err := c.settings.run(ctx, c.container, docker.ExecConfig{User: c.config.User, Argv: argv}, input, maxDatabaseOutput)
	if err == nil && code != 0 {
		err = fmt.Errorf("%s ended with code %d", argv[0], code)
	}
	return output, err
}

// keep replaces a file of the database's volume with data, for its owner alone. A server that stops at
// any moment has the former one or the new one, whole.
func (c databaseClient) keep(ctx context.Context, file string, data []byte) error {
	next := file + ".new"
	for _, step := range []struct {
		input []byte
		argv  []string
	}{
		{data, []string{"install", "-m", "600", "/dev/stdin", next}},
		{nil, []string{"sync", next}},
		{nil, []string{"mv", "-f", next, file}},
		{nil, []string{"sync", path.Dir(file)}},
	} {
		if _, err := c.tool(ctx, step.input, step.argv...); err != nil {
			return err
		}
	}
	return nil
}

// free is how many bytes the file system of directory has left.
func (c databaseClient) free(ctx context.Context, directory string) (uint64, error) {
	output, err := c.tool(ctx, nil, "df", "--block-size=1", "--output=avail", directory)
	if err != nil {
		return 0, err
	}
	words := strings.Fields(output)
	if len(words) != 2 {
		return 0, errors.New("df printed something else")
	}
	free, err := strconv.ParseUint(words[1], 10, 64)
	if err != nil {
		return 0, errors.New("df printed no number")
	}
	return free, nil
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
