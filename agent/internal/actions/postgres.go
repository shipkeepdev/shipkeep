package actions

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
)

// postgresEngine is PostgreSQL.
type postgresEngine struct{}

func (postgresEngine) name() string                    { return "postgresql" }
func (postgresEngine) keeps(name string) bool          { return postgresKeeps(name) }
func (postgresEngine) client() docker.ExecConfig       { return postgresClient() }
func (postgresEngine) dumpCause(string) string         { return causeDumpFailed }
func (postgresEngine) restoreCause(said string) string { return postgresRestoreCause(said) }
func (postgresEngine) leaves() string                  { return "" }

func (postgresEngine) load(context.Context, databaseClient, databaseRestore) error { return nil }

// accepts refuses one name twice: PostgreSQL's logins have one password each.
func (postgresEngine) accepts(database string, logins []databaseLogin) bool {
	for index, login := range logins {
		if login.name == postgresOwner(database) || slices.ContainsFunc(logins[:index], func(other databaseLogin) bool { return other.name == login.name }) {
			return false
		}
	}
	return true
}

func (postgresEngine) configure(ctx context.Context, client databaseClient, database string, logins []databaseLogin) error {
	script, err := postgresScript(database, logins)
	if err != nil {
		return err
	}
	return postgresAsk(ctx, client, script)
}

func (postgresEngine) tables(ctx context.Context, client databaseClient, database string) (uint32, error) {
	output, code, err := client.run(ctx, []byte(postgresTables(database)))
	if err != nil {
		return 0, err
	}
	return postgresTablesAnswer(output, code)
}

func (postgresEngine) dump(database, action string) docker.ExecConfig {
	return postgresDump(database, action)
}

func (postgresEngine) endDump(ctx context.Context, client databaseClient, action string) error {
	return postgresAsk(ctx, client, []byte(postgresEndDump(action)))
}

// restoresUnder refuses a login: the agent finds one, and needs no password of it.
func (postgresEngine) restoresUnder(login *databaseLogin) bool { return login == nil }

func (postgresEngine) restore(ctx context.Context, client databaseClient, backup databaseRestore) (docker.ExecConfig, error) {
	output, code, err := client.run(ctx, []byte(postgresEmpty(backup.database)))
	if err != nil {
		return docker.ExecConfig{}, err
	}
	login, err := postgresEmptyAnswer(backup.database, output, code)
	if err != nil {
		return docker.ExecConfig{}, err
	}
	return postgresRestore(backup.database, login, backup.action), nil
}

func (postgresEngine) endRestore(ctx context.Context, client databaseClient, backup databaseRestore) error {
	return postgresAsk(ctx, client, []byte(postgresEndRestore(backup.database, backup.action)))
}

// postgresAsk runs a script that ends with `done`, and nothing else.
func postgresAsk(ctx context.Context, client databaseClient, script []byte) error {
	output, code, err := client.run(ctx, script)
	if err != nil {
		return err
	}
	return postgresAnswer(output, code)
}

// postgresError is what pg_restore itself says of an error. The statement it was running comes after
// it, on lines of its own, and can say anything.
var postgresError = regexp.MustCompile(`(?m)^pg_restore: error: .*$`)

func postgresRestoreCause(said string) string {
	text := strings.Join(postgresError.FindAllString(said, -1), "\n")
	switch {
	case strings.Contains(text, "No space left on device"):
		return docker.CauseDiskFull
	case strings.Contains(text, "permission denied"), strings.Contains(text, "must be superuser"):
		return causeRestoreDenied
	default:
		return causeRestoreFailed
	}
}

// postgresClient is psql as the agent runs it, always with these arguments (ADR 0038). It runs as
// the image's `postgres` account and connects through the container's own socket, where the official
// image asks the administrator for no password. The options come before the settings an application
// can give its own database: the session stays the administrator's, and calls nothing the
// application created. They also keep the statements, and the verifiers they carry, out of the
// server's log, whatever that server logs.
func postgresClient() docker.ExecConfig {
	return docker.ExecConfig{User: "postgres", Argv: []string{
		"psql", "--no-psqlrc", "--no-password", "--quiet", "--no-align", "--tuples-only",
		"--set=ON_ERROR_STOP=1", "--set=VERBOSITY=sqlstate", "--file=-",
		"--dbname=host=/var/run/postgresql user=postgres dbname=postgres connect_timeout=5 application_name=shipkeep " +
			"options='-c role=none -c search_path=pg_catalog -c default_transaction_read_only=off -c client_min_messages=warning " +
			"-c lock_timeout=10s -c statement_timeout=30s " +
			"-c log_statement=none -c log_min_error_statement=panic -c log_min_duration_statement=-1'",
	}}
}

// The script, in five parts. {database}, {owner}, {login} and {logins} are names of databaseName's
// grammar, and {verifier} base64 and fixed characters: nothing in them needs escaping.
//
// A role that cannot log in owns the database, and every session of a login starts in that role
// (`ALTER ROLE … SET role`). Two logins thus own the same tables while a password is rotated, and a
// login leaves nothing behind when it goes.
const (
	// The image initializes a new volume with a temporary server, which listens on the socket alone
	// and lacks the database: it is not ready.
	postgresPresence = `SELECT current_setting('listen_addresses') = '' AS starting \gset
\if :starting
\echo starting
\quit
\endif
SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname = '{database}') AS missing \gset
\if :missing
\echo missing
\quit
\endif
`
	// A login can change its own password, and so lock its own row in an open transaction: with a
	// leaked one, that would hold up its removal forever. The sessions of the logins that go, and
	// any that holds such a lock, are told to end first. The locks that follow wait for them, ahead
	// of whoever comes after. They also make a client left by an agent that stopped and the one of
	// its next run take turns.
	postgresBegin = `BEGIN;
SELECT count(pg_terminate_backend(pid)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND (usename NOT IN ({logins}) OR pid IN (SELECT pid FROM pg_locks WHERE mode <> 'AccessShareLock' AND relation IN ('pg_authid'::regclass, 'pg_database'::regclass, 'pg_db_role_setting'::regclass))) \gset
LOCK TABLE pg_authid, pg_database, pg_db_role_setting IN SHARE ROW EXCLUSIVE MODE;
SELECT 'CREATE ROLE "{owner}"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{owner}') \gexec
ALTER ROLE "{owner}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
`
	postgresLogin = `SELECT 'CREATE ROLE "{login}"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{login}') \gexec
ALTER ROLE "{login}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD '{verifier}';
GRANT "{owner}" TO "{login}" WITH ADMIN FALSE, INHERIT TRUE, SET TRUE;
ALTER ROLE "{login}" SET role = '{owner}';
`
	// No login reaches another database, and any other login but the administrator is closed, its
	// sessions included: after a leak, they must not outlive their password. They are ended twice:
	// one that PostgreSQL let in just before the commit is not listed at once, and none gets in after.
	postgresCommit = `ALTER DATABASE "{database}" OWNER TO "{owner}";
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', datname) FROM pg_database WHERE datname <> '{database}' \gexec
SELECT count(*) > 0 AS closing FROM pg_roles WHERE rolcanlogin AND rolname <> session_user AND rolname NOT IN ({logins}) \gset
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL', rolname) FROM pg_roles WHERE rolcanlogin AND rolname <> session_user AND rolname NOT IN ({logins}) \gexec
COMMIT;
\if :closing
SELECT count(pg_terminate_backend(pid, 5000)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND usename NOT IN ({logins}) \gset
SELECT pg_sleep(1) AS waited \gset
SELECT count(pg_terminate_backend(pid, 5000)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND usename NOT IN ({logins}) \gset
\endif
SELECT count(*) > 0 AS closed FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE o.rolname = '{owner}' AND NOT r.rolcanlogin \gset
`
	// A login this action made earlier, a member of the owner, is then removed: the owner takes what
	// it owned itself, and it stays, closed, when something outside this database depends on it.
	// This is the only part that enters the application's database.
	postgresEnd = `\if :closed
\connect "{database}"
BEGIN;
CREATE TEMPORARY VIEW closed AS SELECT r.oid, r.rolname FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE o.rolname = '{owner}' AND NOT r.rolcanlogin;
SELECT format('REASSIGN OWNED BY %I TO %I', rolname, '{owner}') FROM closed \gexec
SELECT format('DROP OWNED BY %I', rolname) FROM closed \gexec
SELECT format('DROP ROLE %I', rolname) FROM closed WHERE NOT EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass AND refobjid = closed.oid) \gexec
COMMIT;
\endif
\echo done
`
)

// postgresTables asks whether the engine answers and has database, and counts the tables that a dump
// holds and a restore brings back: those of its schemas, partitions and those of its extensions
// included, and no temporary one.
func postgresTables(database string) string {
	return strings.ReplaceAll(postgresPresence+`\connect "{database}"
SELECT count(*) AS tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't' AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' \gset
\echo tables :tables
`, "{database}", database)
}

// postgresTablesAnswer reads that count.
func postgresTablesAnswer(output string, code int) (uint32, error) {
	text, found := strings.CutPrefix(strings.TrimSuffix(output, "\n"), "tables ")
	if count, err := strconv.ParseUint(text, 10, 32); code == 0 && found && err == nil {
		return uint32(count), nil
	}
	if code == 0 && output == "done\n" {
		return 0, errors.New("the database client answered another question")
	}
	return 0, postgresAnswer(output, code)
}

// postgresDump is pg_dump as the agent runs it, of one database, for the backup of action (ADR 0038).
// It connects as postgresClient does, as the administrator: every table is in it, whatever policies or
// owners the application gave them. Nothing of the application's is called, since pg_dump reads
// tables and catalogs only. It waits five minutes for a table that is locked, then fails.
func postgresDump(database, action string) docker.ExecConfig {
	return docker.ExecConfig{User: "postgres", Argv: []string{
		"pg_dump", "--format=custom", "--no-owner", "--no-privileges", "--no-password", "--lock-wait-timeout=300000",
		"--dbname=host=/var/run/postgresql user=postgres dbname=" + database + " connect_timeout=5 application_name=" + postgresDumpName(action) + " " +
			"options='-c role=none -c search_path=pg_catalog -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0 " +
			"-c log_statement=none -c log_min_error_statement=panic -c log_min_duration_statement=-1'",
	}}
}

// postgresDumpName names the sessions of one dump in the engine.
func postgresDumpName(action string) string { return "shipkeep-dump-" + action }

// postgresEndDump ends the sessions of one dump. An application can take that name for its own
// sessions, which are not the administrator's and stay. It says done once there is none left: one that
// is still there after five seconds makes it say waiting.
func postgresEndDump(action string) string {
	return "SELECT count(*) FILTER (WHERE NOT pg_terminate_backend(pid, 5000)) > 0 AS staying FROM pg_stat_activity WHERE usename = session_user AND application_name = '" +
		postgresDumpName(action) + "' \\gset\n" + postgresEnded
}

// postgresEnded is the last word of a script that ends the sessions of a copy.
const postgresEnded = "\\if :staying\n\\echo waiting\n\\else\n\\echo done\n\\endif\n"

// postgresHolds is whether the database the client is in holds anything. Every kind of object has its
// own catalog, and those PostgreSQL made itself have a lower number (FirstNormalObjectId). A session
// that once made a temporary table leaves an empty schema for the next one.
const postgresHolds = `SELECT EXISTS (SELECT FROM pg_namespace WHERE oid >= 16384 AND nspname !~ '^pg_(toast_)?temp_')
  OR EXISTS (SELECT FROM pg_largeobject_metadata)
  OR EXISTS (SELECT FROM (
    SELECT oid FROM pg_class UNION ALL SELECT oid FROM pg_proc UNION ALL SELECT oid FROM pg_type UNION ALL SELECT oid FROM pg_extension
    UNION ALL SELECT oid FROM pg_operator UNION ALL SELECT oid FROM pg_opclass UNION ALL SELECT oid FROM pg_opfamily UNION ALL SELECT oid FROM pg_am
    UNION ALL SELECT oid FROM pg_cast UNION ALL SELECT oid FROM pg_collation UNION ALL SELECT oid FROM pg_conversion UNION ALL SELECT oid FROM pg_language
    UNION ALL SELECT oid FROM pg_ts_config UNION ALL SELECT oid FROM pg_ts_dict UNION ALL SELECT oid FROM pg_ts_parser UNION ALL SELECT oid FROM pg_ts_template
    UNION ALL SELECT oid FROM pg_foreign_data_wrapper UNION ALL SELECT oid FROM pg_foreign_server UNION ALL SELECT oid FROM pg_event_trigger
    UNION ALL SELECT oid FROM pg_publication UNION ALL SELECT oid FROM pg_default_acl
  ) objects WHERE oid >= 16384) AS holding \gset
`

// postgresEmpty asks whether the engine answers, has database, and holds nothing in it, and which
// login a restore runs under: one that ConfigureDatabase made, which starts in the owner's role and
// is nobody's administrator. Of two, while a password is rotated, both own the same things.
func postgresEmpty(database string) string {
	return strings.NewReplacer("{database}", database, "{owner}", postgresOwner(database)).Replace(postgresPresence + `SELECT coalesce(min(r.rolname::text), '') AS login, count(*) = 0 AS closed FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
WHERE o.rolname = '{owner}' AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) AND r.rolname ~ '^[a-z][a-z0-9_]{0,30}$' \gset
\if :closed
\echo closed
\quit
\endif
\connect "{database}"
` + postgresHolds + `\if :holding
\echo holding
\quit
\endif
\echo login :login
`)
}

// postgresEmptyAnswer reads the login of a database that is ready for a restore.
func postgresEmptyAnswer(database, output string, code int) (string, error) {
	if login, found := strings.CutPrefix(strings.TrimSuffix(output, "\n"), "login "); code == 0 && found && databaseName.MatchString(login) && !postgresKeeps(login) && login != postgresOwner(database) {
		return login, nil
	}
	switch {
	case code == 0 && output == "holding\n":
		return "", causeError{cause: causeDatabaseNotEmpty}
	case code == 0 && output == "closed\n":
		// Its logins were not made yet: it accepts nobody's connections.
		return "", causeError{cause: causeDatabaseNotReady}
	case code == 0 && output == "done\n":
		return "", errors.New("the database client answered another question")
	}
	return "", postgresAnswer(output, code)
}

// postgresRestore is pg_restore as the agent runs it, of the backup it reads on its standard input
// (ADR 0038, section 7). It connects as the application's login, through the container's own socket,
// where the official image asks for no password, and works in the owner's role: what comes back is
// the application's, and nothing in it can do more than the application could. Everything is in one
// transaction, which the first error ends, and no timeout of the database's settings cuts it while a
// part is fetched.
func postgresRestore(database, login, action string) docker.ExecConfig {
	return docker.ExecConfig{User: "postgres", Argv: []string{
		"pg_restore", "--format=custom", "--no-owner", "--no-privileges", "--no-password", "--exit-on-error", "--single-transaction",
		"--dbname=host=/var/run/postgresql user=" + login + " dbname=" + database + " connect_timeout=5 application_name=" + postgresRestoreName(action) + " " +
			"options='-c role=" + postgresOwner(database) + " -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0'",
	}}
}

// postgresEndRestore ends the session of one restore. What a backup runs may have renamed it, so every
// session ends, but the administrator's, of a database that still holds nothing: what a transaction
// that did not end wrote is not seen. A database that holds something is at work, and nobody in it is
// disturbed by a restore that was refused. It ends with done or waiting, as postgresEndDump does.
func postgresEndRestore(database, action string) string {
	return strings.NewReplacer("{database}", database, "{session}", postgresRestoreName(action)).Replace(`SELECT count(*) FILTER (WHERE NOT pg_terminate_backend(pid, 5000)) > 0 AS staying FROM pg_stat_activity WHERE datname = '{database}' AND usename <> session_user AND application_name = '{session}' \gset
\connect "{database}"
` + postgresHolds + `\if :holding
\else
SELECT count(*) FILTER (WHERE NOT pg_terminate_backend(pid, 5000)) > 0 AS staying FROM pg_stat_activity WHERE datname = '{database}' AND usename <> session_user \gset
\endif
` + postgresEnded)
}

// postgresRestoreName names the session of one restore in the engine.
func postgresRestoreName(action string) string { return "shipkeep-restore-" + action }

// postgresOwner is the role that owns database.
func postgresOwner(database string) string { return database + "_owner" }

// postgresKeeps names the roles and databases that are PostgreSQL's own or Shipkeep's administrator.
func postgresKeeps(name string) bool {
	switch name {
	case "postgres", "template0", "template1", "public", "none":
		return true
	default:
		return strings.HasPrefix(name, "pg_")
	}
}

// postgresScript is what psql gets on its standard input, with a new verifier for each password.
func postgresScript(database string, logins []databaseLogin) ([]byte, error) {
	owner := postgresOwner(database)
	names := make([]string, 0, len(logins))
	for _, login := range logins {
		names = append(names, "'"+login.name+"'")
	}
	fill := strings.NewReplacer("{database}", database, "{owner}", owner, "{logins}", strings.Join(names, ", "))
	var script strings.Builder
	_, _ = fill.WriteString(&script, postgresPresence+postgresBegin)
	for _, login := range logins {
		salt := make([]byte, 16)
		_, _ = rand.Read(salt) // never fails (crypto/rand)
		verifier, err := scramVerifier(login.password.Expose(), salt)
		if err != nil {
			return nil, err
		}
		_, _ = strings.NewReplacer("{login}", login.name, "{owner}", owner, "{verifier}", verifier).WriteString(&script, postgresLogin)
	}
	_, _ = fill.WriteString(&script, postgresCommit+postgresEnd)
	return []byte(script.String()), nil
}

// postgresAnswer reads how psql ended. Only the script's last word with a clean exit is a success:
// psql also exits with 0 at the end of a script that was cut. It exits with 2 when it has no
// connection, and with 3 when a statement failed.
func postgresAnswer(output string, code int) error {
	switch {
	case code == 0 && output == "done\n":
		return nil
	case code == 0 && output == "missing\n":
		return causeError{cause: causeDatabaseMissing}
	case code == 2 || code == 0 && output == "starting\n":
		return errDatabaseStarting
	default:
		return fmt.Errorf("the database client ended with code %d", code)
	}
}

// scramIterations is PostgreSQL's own default (scram_iterations). More would only slow each new
// connection: nobody guesses 32 random bytes.
const scramIterations = 4096

// scramVerifier is what PostgreSQL stores of a password (RFC 5803, SCRAM-SHA-256): it checks the
// password and cannot be turned back into it. Letters and digits need no SASLprep.
func scramVerifier(password string, salt []byte) (string, error) {
	salted, err := pbkdf2.Key(sha256.New, password, salt, scramIterations, sha256.Size)
	if err != nil {
		return "", fmt.Errorf("derive the password's verifier: %w", err)
	}
	sign := func(label string) []byte {
		mac := hmac.New(sha256.New, salted)
		_, _ = mac.Write([]byte(label))
		return mac.Sum(nil)
	}
	stored := sha256.Sum256(sign("Client Key"))
	encode := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("SCRAM-SHA-256$%d:%s$%s:%s", scramIterations, encode(salt), encode(stored[:]), encode(sign("Server Key"))), nil
}
