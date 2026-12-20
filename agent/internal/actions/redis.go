package actions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// redisEngine is Redis. It lets nobody in by where they come from, so its administrator has a
// password, which the control plane keeps and no application gets.
type redisEngine struct{ administrator secret.String }

const (
	redisAdministrator = "shipkeep"
	// redisUsers is the file of the logins, on the database's volume. The container's command includes
	// it as `/data/shipkeep.con[f]`: Redis starts without it when the pattern matches nothing, which is
	// how a new volume starts. It then refuses every client that is not inside the container
	// (`protected-mode`), until the first ConfigureDatabase.
	redisUsers = "/data/shipkeep.conf"
	// maxRedisClients is what a list of clients may print: one line of about 500 characters each, and
	// Redis takes 10,000 of them.
	maxRedisClients = 8 << 20
	// maxRedisAnswer is what the rest may print: the functions of a database that holds some.
	maxRedisAnswer = 1 << 20
	// maxRedisPasses is how often the clients to end are looked for.
	maxRedisPasses = 20

	// redisRights is what the application's login may do: everything with its data, scripts and indexes
	// included, and nothing with the server. The two categories hold what changes, stops, copies or
	// watches it, and a few commands on the data that are only slow or thorough, which come back by name.
	redisRights = "sanitize-payload ~* &* +@all -@admin -@dangerous +info +role +config|get +client|list " +
		"+keys +sort +sort_ro +flushdb +flushall +swapdb +ft._list +ft.tagvals +ft.dropindex"
)

func (redisEngine) name() string { return "redis" }

// as is the engine with its administrator's password.
func (redisEngine) as(administrator secret.String) databaseEngine {
	return redisEngine{administrator: administrator}
}

// keeps names the two logins that are not an application's.
func (redisEngine) keeps(name string) bool {
	return name == "default" || name == redisAdministrator || strings.HasPrefix(name, redisAdministrator+"_")
}

// accepts takes one login, with one password or two.
func (redisEngine) accepts(_ string, logins []databaseLogin) bool {
	return len(logins) == 1 || logins[0].name == logins[1].name && logins[0].password.Expose() != logins[1].password.Expose()
}

// redisTool is one of the engine's programs, under the image's own account. The password is in the
// environment of that one exec, which Docker shows in no description and `ps` does not show.
func (e redisEngine) redisTool(options ...string) docker.ExecConfig {
	argv := slices.Concat([]string{"redis-cli", "-h", "127.0.0.1", "-p", "6379", "-t", "5", "--user", redisAdministrator, "--no-auth-warning"}, options)
	return docker.ExecConfig{User: "redis", Argv: argv, Env: []secret.String{secret.NewString("REDISCLI_AUTH=" + e.administrator.Expose())}}
}

// client reads commands on its standard input, and answers each with one line of JSON. Before the
// first ConfigureDatabase the password is refused and the client goes on without one, as anybody
// inside the container may.
func (e redisEngine) client() docker.ExecConfig { return e.redisTool("--json") }

// redisHash is what Redis stores of a password, and what it accepts in place of one: of 32 random
// bytes, it lets nobody guess.
func redisHash(password secret.String) string {
	sum := sha256.Sum256([]byte(password.Expose()))
	return hex.EncodeToString(sum[:])
}

// redisLogin is a login as Redis lists it.
type redisLogin struct {
	name   string
	on     bool
	hashes []string
}

// redisLogins reads the answer to ACL LIST. A name has no space.
func redisLogins(answer string) ([]redisLogin, error) {
	var lines []string
	if err := json.Unmarshal([]byte(answer), &lines); err != nil || len(lines) == 0 {
		return nil, errRedisAnswer
	}
	logins := make([]redisLogin, 0, len(lines))
	for _, line := range lines {
		words := strings.Fields(line)
		if len(words) < 3 || words[0] != "user" {
			return nil, errRedisAnswer
		}
		login := redisLogin{name: words[1]}
		for _, word := range words[2:] {
			if hash, found := strings.CutPrefix(word, "#"); found {
				login.hashes = append(login.hashes, hash)
			}
			login.on = login.on || word == "on"
		}
		logins = append(logins, login)
	}
	return logins, nil
}

// configure makes one login the only one beside the administrator, with one password or two, and
// closes the one without a password that Redis starts with.
//
// The file comes first, for the next start, then the same logins in the server that runs, in one
// transaction. An agent that stops in between repeats both.
func (e redisEngine) configure(ctx context.Context, client databaseClient, _ string, logins []databaseLogin) error {
	answers, err := redisAsk(ctx, client, "ACL LIST")
	if err != nil {
		return err
	}
	present, err := redisLogins(answers[0])
	if err != nil {
		return err
	}
	var hashes []string
	for _, login := range logins {
		hashes = append(hashes, redisHash(login.password))
	}
	name := logins[0].name
	// A login none of whose new passwords was accepted before is being cut: its sessions end.
	cut := false
	var others []string
	for _, login := range present {
		switch login.name {
		case "default", redisAdministrator:
		case name:
			cut = !slices.ContainsFunc(login.hashes, func(hash string) bool { return slices.Contains(hashes, hash) })
		default:
			others = append(others, login.name)
		}
	}

	administrator := redisAdministrator + " reset on #" + redisHash(e.administrator) + " ~* &* +@all"
	application := name + " reset on #" + strings.Join(hashes, " #") + " " + redisRights
	const closed = "default reset"
	if err := client.keep(ctx, redisUsers, []byte("user "+administrator+"\nuser "+application+"\nuser "+closed+"\n")); err != nil {
		return err
	}
	commands := []string{"ACL SETUSER " + administrator, "ACL SETUSER " + application}
	for _, other := range others {
		// Whoever had the administrator's password could make a login of any name. Its sessions go with it.
		commands = append(commands, "ACL DELUSER "+redisQuote(other))
	}
	if cut {
		commands = append(commands, "CLIENT KILL USER "+name)
	}
	// Last: before the first ConfigureDatabase, this very client is in as that login.
	commands = append(commands, "ACL SETUSER "+closed)
	return redisAtOnce(ctx, client, commands)
}

// redisQuote writes a word that can hold anything as redis-cli reads it.
func redisQuote(word string) string {
	var quoted strings.Builder
	for index := range len(word) {
		fmt.Fprintf(&quoted, `\x%02x`, word[index])
	}
	return `"` + quoted.String() + `"`
}

var (
	// errRedisAnswer: the client did not answer as it does when all went well. Its words are dropped.
	errRedisAnswer = errors.New("the database client answered something else")
	redisDatabase  = regexp.MustCompile(`^db[0-9]{1,10}:keys=([0-9]{1,20}),expires=([0-9]{1,20}),`)
)

// redisAsk runs commands and returns the answer to each, when Redis refused none. Two of them, INFO
// and CLIENT LIST, answer with lines of their own: they are asked alone.
func redisAsk(ctx context.Context, client databaseClient, commands ...string) ([]string, error) {
	output, err := redisRead(ctx, client, maxRedisAnswer, commands...)
	if err != nil {
		return nil, err
	}
	answers := strings.Split(strings.TrimSuffix(output, "\n"), "\n")
	if len(answers) != len(commands) {
		return nil, errRedisAnswer
	}
	return answers, nil
}

// redisRead runs commands behind a PING, which a server that still loads its data refuses, and
// returns what the client printed of them.
func redisRead(ctx context.Context, client databaseClient, limit int, commands ...string) (string, error) {
	output, code, err := client.read(ctx, []byte("PING\n"+strings.Join(commands, "\n")+"\n"), limit)
	if err != nil {
		return "", err
	}
	rest, answers := strings.CutPrefix(output, "\"PONG\"\n")
	switch refusal, _, _ := strings.Cut(strings.TrimPrefix(output, `error:"`), " "); {
	case code == 0 && answers && !redisRefused.MatchString(rest):
		return rest, nil
	case code == 1 && output == "", refusal == "LOADING", refusal == "BUSY":
		// No connection yet, or it reads its data, or runs an application's script.
		return "", errDatabaseStarting
	case refusal == "NOAUTH", refusal == "NOPERM":
		return "", causeError{cause: causeDatabaseDenied}
	default:
		return "", fmt.Errorf("%w with code %d", errRedisAnswer, code)
	}
}

// redisRefused is how the client says that Redis refused a command. Nothing an application wrote is
// in what the agent asks for but the names in a list of clients, which have no space.
var redisRefused = regexp.MustCompile(`(?m)^error:`)

// redisAtOnce runs commands in one transaction. Each answers OK, or how many it found.
func redisAtOnce(ctx context.Context, client databaseClient, commands []string) error {
	answers, err := redisAsk(ctx, client, slices.Concat([]string{"MULTI"}, commands, []string{"EXEC"})...)
	if err != nil {
		return err
	}
	// The client says an error inside a transaction as no JSON.
	var results []any
	if err := json.Unmarshal([]byte(answers[len(answers)-1]), &results); err != nil || len(results) != len(commands) {
		return errRedisAnswer
	}
	for _, result := range results {
		if _, number := result.(float64); !number && result != "OK" {
			return errRedisAnswer
		}
	}
	return nil
}

// redisKeys reads INFO keyspace: how many keys there are, and how many of them never expire.
func redisKeys(output string) (all, lasting uint64, err error) {
	for index, line := range strings.Split(strings.TrimRight(output, "\r\n"), "\n") {
		found := redisDatabase.FindStringSubmatch(line)
		switch {
		case index == 0 && strings.TrimSpace(line) == "# Keyspace":
			continue
		case index == 0 || found == nil:
			return 0, 0, errRedisAnswer
		}
		keys, keysErr := strconv.ParseUint(found[1], 10, 64)
		expires, expiresErr := strconv.ParseUint(found[2], 10, 64)
		if keysErr != nil || expiresErr != nil || expires > keys {
			return 0, 0, errRedisAnswer
		}
		all, lasting = all+keys, lasting+keys-expires
	}
	return all, lasting, nil
}
