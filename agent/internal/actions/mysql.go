package actions

import (
	"context"
	"crypto/sha1" //nolint:gosec // what MariaDB stores of a password, and nothing the agent protects with it
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// mysqlEngine is MySQL, and MariaDB, which speak the same SQL to the agent but for a few words: how
// an account holds two passwords, and where it says so.
type mysqlEngine struct{ mariadb bool }

const (
	mysqlSocket = "/var/run/mysqld/mysqld.sock"
	// mysqlReader is the account a dump reads with. Like the administrator's, it has no password and
	// is let in from inside the container alone; it can write nothing. Its name tells a dump's
	// sessions from any other.
	mysqlReader = "shipkeep_dump"
	// maxMysqlPasses is how often the sessions to end are looked for.
	maxMysqlPasses = 20
	// maxMysqlSessions is what a list of sessions may print: a line has at most a hundred characters
	// of a statement.
	maxMysqlSessions = 1 << 20
)

func (e mysqlEngine) pick(mysql, mariadb string) string {
	if e.mariadb {
		return mariadb
	}
	return mysql
}

func (e mysqlEngine) name() string { return e.pick("mysql", "mariadb") }

// keeps names the databases of these engines, their administrator, the accounts their images make,
// what they call a session of their own, and the words that are no name of an account.
func (mysqlEngine) keeps(name string) bool {
	switch name {
	case "mysql", "mariadb", "sys", "information_schema", "performance_schema",
		"root", "healthcheck", "event_scheduler", "public", "none", "current_user", "current_role":
		return true
	default:
		return strings.HasPrefix(name, "shipkeep_")
	}
}

// accepts takes one login, with one password or two. Two names would not own the same things: these
// engines have no owner, and a view or a routine keeps the account that made it.
func (mysqlEngine) accepts(_ string, logins []databaseLogin) bool {
	return len(logins) == 1 || logins[0].name == logins[1].name && logins[0].password.Expose() != logins[1].password.Expose()
}

// client is the engine's client as the agent runs it, always with these arguments. It runs as the
// image's `mysql` account and connects through the container's own socket, where the administrator
// has no password and no one outside the container is. `--binary-mode` turns off every command of the
// client itself, such as `system`.
func (e mysqlEngine) client() docker.ExecConfig {
	return docker.ExecConfig{User: "mysql", Argv: []string{
		e.name(), "--no-defaults", "--user=root", "--protocol=socket", "--socket=" + mysqlSocket,
		"--batch", "--skip-column-names", "--binary-mode", "--default-character-set=utf8mb4", "--connect-timeout=5",
	}}
}

// The scripts. {database} and {login} are names of databaseName's grammar, {pattern} is such a name
// with its underscores escaped, and the rest are hexadecimal digits, letters and digits, or fixed
// text: nothing in them needs escaping. None enters the application's database, so nothing the
// application put there runs as the administrator.
const (
	// The session keeps its statements out of the server's log, and reads strings the same way
	// whatever the server's settings.
	mysqlSession = `SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
`
	// The image initializes a new volume with a temporary server, which listens on the socket alone
	// and may lack the database: it is not ready. The client has no way to stop a script but an
	// error: preparing a word that is no statement is one.
	mysqlPresence = mysqlSession + `SET @state = (SELECT CASE WHEN @@skip_networking OR @@port = 0 THEN 'starting' WHEN EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = '{database}') THEN 'present' ELSE 'missing' END);
SELECT @state;
SET @step = IF(@state = 'present', 'DO 0', 'stop');
PREPARE step FROM @step;
`
	mysqlDone = `SELECT 'done';
`
	// {account} finds the login among {accounts}, {passwords} is what is known of its passwords, and
	// {powers} whether it has a privilege on the whole server, which no set gives.
	mysqlState = `SET @passwords = (SELECT {passwords} FROM {accounts} WHERE user = '{login}' AND host = '%');
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM {accounts} WHERE user = '{login}' AND host = '%') THEN 'absent'
  WHEN NOT EXISTS (SELECT 1 FROM {accounts} WHERE user = '{login}' AND host = '%' AND {open}) THEN 'closed'
  WHEN @passwords = '{new} {old}' THEN 'same'
  WHEN LOCATE('{new}', @passwords) OR LOCATE('{old}', @passwords) THEN 'known'
  ELSE 'unknown' END;
SELECT IF({powers}, 'powers', 'plain');
`
	// The agent's own marks, newest first. MySQL says by itself whether it retains a second password:
	// a run that stopped after it was discarded left the mark of it.
	mysqlMarks  = `COALESCE(SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(User_attributes, '$.metadata.shipkeep')), ' ', IF(JSON_CONTAINS_PATH(User_attributes, 'one', '$.additional_password'), 2, 1)), '')`
	mysqlPowers = `EXISTS (SELECT 1 FROM information_schema.user_privileges WHERE grantee = '\'{login}\'@\'%\'' AND (privilege_type <> 'USAGE' OR is_grantable = 'YES'))`
	// Any other account but the administrator and the dumps' is closed, and reaches no database.
	mysqlClose = `SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM {accounts} WHERE {open} AND NOT (user = '{login}' AND host = '%') AND NOT (user IN ('root', '` + mysqlReader + `') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
`
	// mysqlList is the one list of sessions that always works. MySQL 9.7 fails to select from its own
	// tables of them while any session runs a statement with binary data, and a person with a leaked
	// password could keep one running.
	mysqlList = `SHOW PROCESSLIST;
`
)

// fill puts names and this engine's own words in a script.
func (e mysqlEngine) fill(script string, pairs ...string) string {
	// What a script holds is filled before what that holds in turn.
	script = strings.NewReplacer("{powers}", mysqlPowers).Replace(script)
	return strings.NewReplacer(append(pairs,
		"{accounts}", e.pick("mysql.user", "mysql.global_priv"),
		"{open}", e.pick("account_locked = 'N'", "COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1'"),
		"{passwords}", e.pick(mysqlMarks, "Priv"),
	)...).Replace(script)
}

// mark is what the engine tells the agent of a password. MariaDB shows what it stores. MySQL salts
// it, so the agent writes a SHA-256 beside the account: of 32 random bytes, it lets nobody guess.
func (e mysqlEngine) mark(password secret.String) string {
	if e.mariadb {
		return mysqlNativeHash(password)
	}
	sum := sha256.Sum256([]byte(password.Expose()))
	return hex.EncodeToString(sum[:])
}

// mysqlNativeHash is what `mysql_native_password` stores of a password: it checks the password and
// cannot be turned back into it, since nobody guesses 32 random bytes.
func mysqlNativeHash(password secret.String) string {
	// nosemgrep: go.lang.security.audit.crypto.use_of_weak_crypto.use-of-sha1 -- the plugin's own format: 32 random bytes protect it
	once := sha1.Sum([]byte(password.Expose())) //nolint:gosec // as above
	// nosemgrep: go.lang.security.audit.crypto.use_of_weak_crypto.use-of-sha1 -- the plugin's own format
	twice := sha1.Sum(once[:]) //nolint:gosec // as above
	return "*" + strings.ToUpper(hex.EncodeToString(twice[:]))
}

// configure makes database the only thing one login reaches, with one password or two.
//
// These engines have no transaction around accounts, so each statement leaves a state that the next
// run finishes. A login none of whose new passwords was accepted before is being cut: it is closed
// first, and opens again last, once its sessions ended. An agent that stops in between leaves it
// closed, which is how the next run knows.
func (e mysqlEngine) configure(ctx context.Context, client databaseClient, database string, logins []databaseLogin) error {
	fill := func(script string) []byte {
		newest, oldest := e.mark(logins[0].password), e.mark(logins[len(logins)-1].password)
		return []byte(e.fill(script, "{database}", database, "{pattern}", strings.ReplaceAll(database, "_", `\_`), "{login}", logins[0].name, "{new}", newest, "{old}", oldest))
	}
	output, code, err := client.run(ctx, fill(mysqlPresence+mysqlState+mysqlDone))
	if err != nil {
		return err
	}
	state := mysqlStateAnswer.FindStringSubmatch(output)
	if code != 0 || state == nil {
		return mysqlRefusal(output, code)
	}
	cut := state[1] == "closed" || state[1] == "unknown"

	script := mysqlSession + `CREATE USER IF NOT EXISTS '{login}'@'%' ACCOUNT LOCK;
`
	if cut {
		script += `ALTER USER '{login}'@'%' ACCOUNT LOCK;
`
	}
	script += e.passwords(logins, state[1] == "same") + `ALTER USER '{login}'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
`
	if state[2] == "powers" {
		// MySQL takes the privileges on the database away with them: never without need, since an
		// application at work would lose them for a moment.
		script += `REVOKE ALL PRIVILEGES ON *.* FROM '{login}'@'%';
REVOKE GRANT OPTION ON *.* FROM '{login}'@'%';
`
	}
	script += "GRANT ALL PRIVILEGES ON `{pattern}`.* TO '{login}'@'%';\n" + mysqlClose + mysqlDone
	others, err := mysqlTell(ctx, client, fill(script), "none", "closed")
	if err != nil {
		return err
	}

	// The sessions of the engine's own threads stay, and the administrator's and the dumps' from inside.
	outside := func(session mysqlSessionOf) bool {
		switch session.user {
		case logins[0].name:
			return cut
		case "system user", "event_scheduler", "unauthenticated user":
			return false
		case "root", mysqlReader:
			return !session.inside()
		default:
			return true
		}
	}
	if err := mysqlEnd(ctx, client, outside, cut || others == "closed", false); err != nil {
		return err
	}
	_, err = mysqlTell(ctx, client, fill(mysqlSession+"ALTER USER '{login}'@'%' ACCOUNT UNLOCK"+e.pick(` ATTRIBUTE '{"shipkeep": "{new} {old}"}'`, "")+";\nSELECT 'open';\n"+mysqlDone), "open")
	return err
}

// passwords sets one password or two. MariaDB takes both at once. MySQL knows a current password and
// the one it retains: the older is made current, then the newer one retains it. Between the two the
// newer one is refused, which is no change unless it was accepted already: same says so.
func (e mysqlEngine) passwords(logins []databaseLogin, same bool) string {
	newest := logins[0].password.Expose()
	switch {
	case e.mariadb && len(logins) == 1:
		return "ALTER USER '{login}'@'%' IDENTIFIED VIA mysql_native_password USING '{new}';\n"
	case e.mariadb:
		return "ALTER USER '{login}'@'%' IDENTIFIED VIA mysql_native_password USING '{new}' OR mysql_native_password USING '{old}';\n"
	case len(logins) == 1:
		return "ALTER USER '{login}'@'%' IDENTIFIED BY '" + newest + "';\nALTER USER '{login}'@'%' DISCARD OLD PASSWORD;\n"
	case same:
		return "ALTER USER '{login}'@'%' IDENTIFIED BY '" + newest + "';\n"
	default:
		return "ALTER USER '{login}'@'%' IDENTIFIED BY '" + logins[1].password.Expose() + "';\n" +
			"ALTER USER '{login}'@'%' IDENTIFIED BY '" + newest + "' RETAIN CURRENT PASSWORD;\n"
	}
}

// errMysqlEnded: the client did not run a script to its end.
var errMysqlEnded = errors.New("the database client ended")

var (
	mysqlStateAnswer = regexp.MustCompile(`^present\n(absent|closed|same|known|unknown)\n(powers|plain)\ndone\n$`)
	// mysqlSessionLine starts a line of the list: id, user, host, database, command. The client escapes
	// a tab and a line break in what follows, the statement.
	mysqlSessionLine = regexp.MustCompile(`^([0-9]{1,20})\t([^\t]*)\t([^\t]*)\t[^\t]*\t([^\t]*)(?:\t|$)`)
)

// mysqlSessionOf is who a session is, and from where. One that is leaving was told to end: it runs
// nothing more, and may still undo what its last statement did.
type mysqlSessionOf struct {
	id, user, host string
	leaving        bool
}

// inside says whether the session comes from the container itself: through its socket, or its own
// loopback. Applications are in other containers.
func (s mysqlSessionOf) inside() bool {
	host, _, _ := strings.Cut(s.host, ":")
	return host == "localhost"
}

// mysqlSessionsIn reads the list.
func mysqlSessionsIn(output string) ([]mysqlSessionOf, bool) {
	list, done := strings.CutSuffix(output, "done\n")
	if !done {
		return nil, false
	}
	var sessions []mysqlSessionOf
	for line := range strings.Lines(list) {
		found := mysqlSessionLine.FindStringSubmatch(strings.TrimSuffix(line, "\n"))
		if found == nil {
			return nil, false
		}
		sessions = append(sessions, mysqlSessionOf{id: found[1], user: found[2], host: found[3], leaving: found[4] == "Killed"})
	}
	return sessions, true
}

// mysqlRefusal is why a script that starts with mysqlPresence did not answer. The client exits with 1
// when it has no connection, and when a statement failed: before anything was printed, it is the
// connection, or a server that is going away.
func mysqlRefusal(output string, code int) error {
	switch {
	case code == 1 && (output == "" || output == "starting\n"):
		return errDatabaseStarting
	case code == 1 && output == "missing\n":
		return causeError{cause: causeDatabaseMissing}
	default:
		return fmt.Errorf("%w with code %d", errMysqlEnded, code)
	}
}

// mysqlTell runs a script that prints one of answers, then `done`, and nothing else.
func mysqlTell(ctx context.Context, client databaseClient, script []byte, answers ...string) (string, error) {
	output, code, err := client.run(ctx, script)
	if err != nil {
		return "", err
	}
	answer, done := strings.CutSuffix(output, "\ndone\n")
	if code != 0 || !done || !slices.Contains(answers, answer) {
		return "", fmt.Errorf("%w with code %d", errMysqlEnded, code)
	}
	return answer, nil
}

// mysqlEnd ends the sessions that whose says, until none is left. One that the engine let in just
// before its account was closed is not listed at once: after something was closed, it looks again a
// moment later. gone waits for those that are leaving too.
func mysqlEnd(ctx context.Context, client databaseClient, whose func(mysqlSessionOf) bool, closed, gone bool) error {
	for range maxMysqlPasses {
		output, code, err := client.read(ctx, []byte(mysqlSession+mysqlList+mysqlDone), maxMysqlSessions)
		if err != nil {
			return err
		}
		sessions, read := mysqlSessionsIn(output)
		if code != 0 || !read {
			return fmt.Errorf("%w with code %d", errMysqlEnded, code)
		}
		kills, leaving := strings.Builder{}, false
		for _, session := range sessions {
			switch {
			case !whose(session):
			case session.leaving:
				leaving = gone
			default:
				kills.WriteString("KILL CONNECTION " + session.id + ";\n")
			}
		}
		if kills.Len() == 0 && !closed && !leaving {
			return nil
		}
		if kills.Len() > 0 {
			// One that ended by itself stops this script: the next pass lists what is left.
			if _, _, err := client.run(ctx, []byte(kills.String())); err != nil {
				return err
			}
		}
		closed = kills.Len() > 0
		if err := client.pause(ctx); err != nil {
			return err
		}
	}
	return errors.New("sessions of the database do not end")
}
