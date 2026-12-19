package actions

import (
	"context"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// How MySQL and MariaDB are dumped and restored (ADR 0038, sections 6 and 7).

const (
	// mysqlReads makes the account of the dumps. {routines} lets it read the routines' texts.
	mysqlReads = `CREATE USER IF NOT EXISTS '` + mysqlReader + `'@'localhost';
GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON ` + "`{pattern}`" + `.* TO '` + mysqlReader + `'@'localhost';
GRANT {routines} TO '` + mysqlReader + `'@'localhost';
`
	// MariaDB lists a table that keeps its history as another kind, and a sequence as one more.
	mysqlTables = `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '{database}' AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED');
`
	// mysqlHolds looks for every kind of thing these engines keep in a database. A trigger belongs to
	// a table, and a sequence or a view is listed with them. MySQL has libraries since 9.2.
	mysqlHolds = `SELECT CASE WHEN {powers} OR NOT EXISTS (SELECT 1 FROM {accounts} WHERE user = '{login}' AND host = '%' AND {open}) THEN 'closed'
  WHEN EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = '{database}')
    OR EXISTS (SELECT 1 FROM information_schema.routines WHERE routine_schema = '{database}')
    OR EXISTS (SELECT 1 FROM information_schema.events WHERE event_schema = '{database}'){libraries} THEN 'holding'
  ELSE 'empty' END;
`
	mysqlLibraries = ` /*!90200 OR EXISTS (SELECT 1 FROM information_schema.libraries WHERE library_schema = '{database}') */`
)

// tables also makes the account a dump reads with, whatever made this database.
func (e mysqlEngine) tables(ctx context.Context, client databaseClient, database string) (uint32, error) {
	pattern := strings.ReplaceAll(database, "_", `\_`)
	output, code, err := client.run(ctx, []byte(e.fill(mysqlPresence+mysqlReads+mysqlTables+mysqlDone, "{database}", database, "{pattern}", pattern,
		"{routines}", e.pick("SHOW_ROUTINE ON *.*", "SHOW CREATE ROUTINE ON `"+pattern+"`.*"))))
	if err != nil {
		return 0, err
	}
	return mysqlTablesAnswer(output, code)
}

// mysqlTablesAnswer reads that count.
func mysqlTablesAnswer(output string, code int) (uint32, error) {
	text, found := strings.CutPrefix(output, "present\n")
	text, done := strings.CutSuffix(text, "\ndone\n")
	if count, err := strconv.ParseUint(text, 10, 32); code == 0 && found && done && err == nil {
		return uint32(count), nil
	}
	return 0, mysqlRefusal(output, code)
}

// dump is the engine's own tool, under an account that reads that database and writes nothing. A
// snapshot of the InnoDB tables, with the triggers, the routines and the events. No comment: the
// tool writes the names an application chose in them.
func (e mysqlEngine) dump(database, _ string) docker.ExecConfig {
	argv := []string{
		e.pick("mysqldump", "mariadb-dump"), "--no-defaults", "--user=" + mysqlReader, "--protocol=socket", "--socket=" + mysqlSocket,
		"--single-transaction", "--quick", "--routines", "--triggers", "--events", "--no-tablespaces", "--skip-comments",
		"--default-character-set=utf8mb4", "--max-allowed-packet=1G",
	}
	if !e.mariadb {
		// The server's place in a replication, which another server must not take.
		argv = append(argv, "--set-gtid-purged=OFF")
	}
	return docker.ExecConfig{User: "mysql", Argv: append(argv, database)}
}

// mysqlToolError is how these tools end what they say of an error of the server: its number. What
// comes before quotes statements, and can say anything.
var mysqlToolError = regexp.MustCompile(`\(([0-9]{1,5})\)\s*$`)

// dumpCause knows one failure by its number: a view whose table or whose definer is gone. The tool
// stops there, and the engine keeps such a view without a word until someone asks for it.
func (mysqlEngine) dumpCause(said string) string {
	if number := mysqlToolError.FindStringSubmatch(said); number != nil && (number[1] == "1356" || number[1] == "1449") {
		return causeDumpViewBroken
	}
	return causeDumpFailed
}

// endDump ends the sessions of the dumps' account. A database has one dump at a time.
func (mysqlEngine) endDump(ctx context.Context, client databaseClient, _ string) error {
	return mysqlEnd(ctx, client, func(session mysqlSessionOf) bool { return session.user == mysqlReader }, false, true)
}

// restoresUnder takes the application's login and nothing else.
func (mysqlEngine) restoresUnder(login *databaseLogin) bool { return login != nil }

// restore is the engine's client under the application's login, which is nobody's administrator:
// what the backup holds can do no more than the application could. `--binary-mode` turns off every
// command of the client itself, so a backup runs no program in the container and reads no file of
// it. A session that was ended does not come back, and goes on with nothing.
func (e mysqlEngine) restore(ctx context.Context, client databaseClient, backup databaseRestore) (docker.ExecConfig, error) {
	database, login := backup.database, backup.login
	script := strings.ReplaceAll(mysqlPresence+mysqlHolds+mysqlDone, "{libraries}", e.pick(mysqlLibraries, ""))
	output, code, err := client.run(ctx, []byte(e.fill(script, "{database}", database, "{login}", login.name)))
	switch {
	case err != nil:
		return docker.ExecConfig{}, err
	case code == 0 && output == "present\nholding\ndone\n":
		return docker.ExecConfig{}, causeError{cause: causeDatabaseNotEmpty}
	case code == 0 && output == "present\nclosed\ndone\n":
		// Its login was not made yet, or not to the end: it accepts nobody's connections.
		return docker.ExecConfig{}, causeError{cause: causeDatabaseNotReady}
	case code != 0 || output != "present\nempty\ndone\n":
		return docker.ExecConfig{}, mysqlRefusal(output, code)
	}
	return docker.ExecConfig{
		User: "mysql",
		Argv: []string{
			e.name(), "--no-defaults", "--user=" + login.name, "--protocol=socket", "--socket=" + mysqlSocket,
			"--batch", "--binary-mode", "--skip-reconnect", "--local-infile=0", "--default-character-set=utf8mb4", "--max-allowed-packet=1G",
			"--connect-timeout=5", "--database=" + database,
		},
		Env: []secret.String{secret.NewString("MYSQL_PWD=" + login.password.Expose())},
	}, nil
}

// mysqlClientError is how the client says an error of the server. It may quote the statement before
// it, so the last one counts.
var mysqlClientError = regexp.MustCompile(`(?m)^ERROR ([0-9]{1,5}) .*$`)

func (mysqlEngine) restoreCause(said string) string {
	found := mysqlClientError.FindAllStringSubmatch(said, -1)
	if len(found) == 0 {
		return causeRestoreFailed
	}
	last := found[len(found)-1]
	switch {
	// A table or a disk that is full.
	case last[1] == "1114", last[1] == "1021", strings.Contains(last[0], "No space left on device"):
		return docker.CauseDiskFull
	// Another database, table, privilege, definer or routine than the application's.
	case slices.Contains([]string{"1044", "1142", "1143", "1227", "1370", "1419"}, last[1]):
		return causeRestoreDenied
	default:
		return causeRestoreFailed
	}
}

// endRestore ends the sessions of the application's login from inside the container, which is where a
// restore runs and no application does. A backup cannot hide its session from that.
func (e mysqlEngine) endRestore(ctx context.Context, client databaseClient, backup databaseRestore) error {
	return mysqlEnd(ctx, client, func(session mysqlSessionOf) bool { return session.user == backup.login.name && session.inside() }, false, true)
}

func (mysqlEngine) load(context.Context, databaseClient, databaseRestore) error { return nil }
func (mysqlEngine) leaves() string                                              { return "" }
