package actions

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
)

// How Redis is dumped and restored (ADR 0038, sections 6 and 7).

const (
	// redisDump is where Redis reads a dump, and the only place: the name is one of the settings it
	// refuses to change while it runs. It has no such file of its own, since it keeps its data in its
	// append-only file alone (`--save ''`).
	redisDump = "/data/dump.rdb"
	// redisMargin is the room a restore leaves beside the two copies it writes.
	redisMargin = 64 << 20
	// maxRedisRewrites is how often Redis is asked to write the backup down.
	maxRedisRewrites = 3
)

// tables counts the keys that never expire. The others go on their own, between a dump and its
// restore too, where Redis drops those whose time has passed.
func (redisEngine) tables(ctx context.Context, client databaseClient, _ string) (uint32, error) {
	output, err := redisRead(ctx, client, maxRedisAnswer, "INFO keyspace")
	if err != nil {
		return 0, err
	}
	_, lasting, err := redisKeys(output)
	if err != nil || lasting > math.MaxUint32 {
		return 0, errRedisAnswer
	}
	return uint32(lasting), nil
}

// dump has Redis send its data as to a replica: one snapshot, of every database, with the functions
// and the indexes. Redis makes it in a process of its own, and nothing of it goes on the disk.
func (e redisEngine) dump(string, string) docker.ExecConfig { return e.redisTool("--rdb", "-") }

func (redisEngine) dumpCause(string) string { return causeDumpFailed }

// endDump ends the connections of dumps: Redis has no replica, so each one that asks for its data, or
// is about to from inside the container, is one. Redis ends the process that reads for them.
func (redisEngine) endDump(ctx context.Context, client databaseClient, _ string) error {
	for range maxRedisPasses {
		output, err := redisRead(ctx, client, maxRedisClients, "CLIENT LIST")
		if err != nil {
			return err
		}
		kills, err := redisDumps(output)
		if err != nil {
			return err
		}
		if len(kills) == 0 {
			return nil
		}
		if _, err := redisAsk(ctx, client, kills...); err != nil {
			return err
		}
		if err := client.pause(ctx); err != nil {
			return err
		}
	}
	return errors.New("dumps of the database do not end")
}

// redisDumps reads a list of clients, and returns the commands that end those that dump. An
// application can give its connection a name, which has no space.
func redisDumps(output string) ([]string, error) {
	var kills []string
	for line := range strings.Lines(output) {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		client := map[string]string{}
		for _, word := range strings.Fields(line) {
			name, value, _ := strings.Cut(word, "=")
			if _, twice := client[name]; !twice {
				client[name] = value
			}
		}
		id, err := strconv.ParseUint(client["id"], 10, 64)
		if err != nil || client["cmd"] == "" {
			return nil, errRedisAnswer
		}
		inside := strings.HasPrefix(client["addr"], "127.0.0.1:")
		switch command, _, _ := strings.Cut(client["cmd"], "|"); {
		case strings.Contains(client["flags"], "S"), command == "sync", command == "psync", command == "replconf",
			inside && (command == "NULL" || command == "auth" || command == "hello"):
			// CLIENT KILL by a filter answers how many there were: one that ended by itself is no error.
			kills = append(kills, "CLIENT KILL ID "+strconv.FormatUint(id, 10))
		}
	}
	return kills, nil
}

// restoresUnder refuses a login: only the administrator can have Redis load a file.
func (redisEngine) restoresUnder(login *databaseLogin) bool { return login == nil }

// restore writes the backup where Redis reads one. Redis cannot load it from anywhere else, so it is
// on the database's own volume, beside the same data, until load has run or endRestore has.
func (e redisEngine) restore(ctx context.Context, client databaseClient, backup databaseRestore) (docker.ExecConfig, error) {
	answers, err := redisAsk(ctx, client, "ACL LIST")
	if err != nil {
		return docker.ExecConfig{}, err
	}
	logins, err := redisLogins(answers[0])
	if err != nil {
		return docker.ExecConfig{}, err
	}
	for _, login := range logins {
		if login.name == "default" && login.on {
			// Its login was not made yet: it accepts nobody's connections.
			return docker.ExecConfig{}, causeError{cause: causeDatabaseNotReady}
		}
	}
	if err := redisHoldsNothing(ctx, client); err != nil {
		return docker.ExecConfig{}, err
	}
	// The backup, then what Redis writes of it in its append-only file, in the same format.
	free, err := client.free(ctx, "/data")
	if err != nil {
		return docker.ExecConfig{}, err
	}
	if free < 2*backup.size+redisMargin {
		return docker.ExecConfig{}, causeError{cause: causeRestoreNoRoom}
	}
	// The file is made anew, for its owner alone.
	return docker.ExecConfig{User: "redis", Argv: []string{"install", "-m", "600", "/dev/stdin", redisDump}}, nil
}

// redisHoldsNothing looks for a key in any database, a function and an index.
func redisHoldsNothing(ctx context.Context, client databaseClient) error {
	answers, err := redisAsk(ctx, client, "FUNCTION LIST", "FT._LIST")
	if err != nil {
		return err
	}
	output, err := redisRead(ctx, client, maxRedisAnswer, "INFO keyspace")
	if err != nil {
		return err
	}
	keys, _, err := redisKeys(output)
	switch {
	case err != nil:
		return err
	case keys > 0 || answers[0] != "[]" || answers[1] != "[]":
		return causeError{cause: causeDatabaseNotEmpty}
	}
	return nil
}

func (redisEngine) restoreCause(said string) string {
	if strings.Contains(said, "No space left on device") {
		return docker.CauseDiskFull
	}
	return causeRestoreFailed
}

// load has Redis read the backup, which was verified to its end, then write it in its append-only
// file. Until that is done, the next start finds an append-only file that holds nothing, and no
// error: a restore that stopped in between has failed.
func (e redisEngine) load(ctx context.Context, client databaseClient, _ databaseRestore) error {
	failed := causeError{cause: causeRestoreFailed}
	before, err := redisSettled(ctx, client)
	if err != nil {
		return fmt.Errorf("prepare to load the backup: %w", errors.Join(failed, err))
	}
	if err := redisHoldsNothing(ctx, client); err != nil {
		return err
	}
	// It empties the memory, then reads the file, and answers once it has: an error when it is damaged.
	if answers, err := redisAsk(ctx, client, "DEBUG RELOAD NOSAVE"); err != nil || answers[0] != `"OK"` {
		return fmt.Errorf("load the backup: %w", errors.Join(failed, err))
	}
	for range maxRedisRewrites {
		if _, err := redisAsk(ctx, client, "BGREWRITEAOF"); err != nil {
			return fmt.Errorf("write the backup down: %w", errors.Join(failed, err))
		}
		after, err := redisSettled(ctx, client)
		switch {
		case err != nil:
			return fmt.Errorf("write the backup down: %w", errors.Join(failed, err))
		case after["run_id"] != before["run_id"]:
			return fmt.Errorf("the database restarted while it was restored: %w", failed)
		case after["aof_rewrites"] != before["aof_rewrites"] && after["aof_last_bgrewrite_status"] == "ok" && after["aof_last_write_status"] == "ok":
			_, err := client.tool(ctx, nil, "rm", "-f", redisDump)
			return err
		}
	}
	return fmt.Errorf("write the backup down: %w", failed)
}

// redisSettled waits until Redis neither reads a file nor writes one, and returns what it says of them.
func redisSettled(ctx context.Context, client databaseClient) (map[string]string, error) {
	for {
		output, err := redisRead(ctx, client, maxRedisAnswer, "INFO server persistence")
		if err != nil {
			return nil, err
		}
		said := map[string]string{}
		for line := range strings.Lines(output) {
			if name, value, found := strings.Cut(strings.TrimSpace(line), ":"); found {
				said[name] = value
			}
		}
		if said["run_id"] == "" || said["aof_enabled"] != "1" {
			return nil, errRedisAnswer
		}
		if said["loading"] == "0" && said["rdb_bgsave_in_progress"] == "0" && said["aof_rewrite_in_progress"] == "0" && said["aof_rewrite_scheduled"] == "0" {
			return said, nil
		}
		if err := client.pause(ctx); err != nil {
			return nil, err
		}
	}
}

// leaves is the backup, in clear.
func (redisEngine) leaves() string { return redisDump }

// endRestore removes the backup, and fails until Redis answers: it may still be reading it. What it
// had read stays, as in the engines that have no transaction: the next restore finds it.
func (redisEngine) endRestore(ctx context.Context, client databaseClient, _ databaseRestore) error {
	// The tool that writes the file may be about to make it when its agent stops. It has no input any
	// more, and ends at once.
	for range 2 {
		if _, err := client.tool(ctx, nil, "rm", "-f", redisDump); err != nil {
			return err
		}
		if err := client.pause(ctx); err != nil {
			return err
		}
	}
	_, err := redisSettled(ctx, client)
	return err
}
