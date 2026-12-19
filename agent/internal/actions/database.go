package actions

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// DatabaseLabel names the engine of a managed database's container (ADR 0038). Only the agent sets
// it, from ContainerSpec.database_engine, and it runs an engine's client in no container without it.
const DatabaseLabel = "sk.database"

// databaseEngines are the engines this agent knows, by the name their containers are marked with.
var databaseEngines = map[agentv1.DatabaseEngine]string{agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL: "postgresql"}

// errEngine: an engine of the contract, or of a later one, that this agent cannot handle yet.
var errEngine = errors.New("database engine not supported by this agent")

// engineName is the name of an engine this agent handles.
func engineName(engine agentv1.DatabaseEngine) (string, error) {
	if engine == agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED {
		return "", errInput
	}
	name, known := databaseEngines[engine]
	if !known {
		return "", errEngine
	}
	return name, nil
}

const (
	// maxDatabaseLogins: one, and a second while a password is rotated.
	maxDatabaseLogins = 2
	// maxDatabaseOutput is what a client may print: its script ends with one word.
	maxDatabaseOutput = 4 << 10
	// causeDatabaseNotReady: the container does not run, or its engine answers nobody yet.
	causeDatabaseNotReady = "database_not_ready"
	// causeDatabaseMissing: the engine answers, and has no database of that name.
	causeDatabaseMissing = "database_missing"
)

var (
	databaseName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,30}$`)
	// databasePassword holds 32 random bytes in base 62. Its one length keeps a weaker one out.
	databasePassword = regexp.MustCompile(`^[A-Za-z0-9]{43}$`)
	errNotDatabase   = errors.New("container is not a database of this engine")
	// errDatabaseStarting is a try that another one may follow.
	errDatabaseStarting = errors.New("the database does not answer yet")
)

// databaseLogin is one validated login.
type databaseLogin struct {
	name     string
	password secret.String
}

// WithDatabases handles the actions on managed databases (ADR 0038): the engine's own client, run
// through engine inside the database's container.
func WithDatabases(engine ExecEngine) Option {
	return func(o *handlerOptions) {
		o.databases = &databaseSettings{engine: engine, timeout: 2 * time.Minute, readiness: time.Minute, poll: time.Second, ending: 10 * time.Second, closing: 10 * time.Minute}
	}
}

type databaseSettings struct {
	engine ExecEngine
	// timeout bounds an action on a database, which holds up the server's other actions; readiness
	// is how long it waits for a database that starts, trying every poll.
	timeout, readiness, poll time.Duration
	// ending is how long a client may take to end once its output has.
	ending time.Duration
	// closing is how long the engine is asked again to end the sessions of a copy that failed.
	closing time.Duration
	// archiver sends dumps, when the agent can; locks mark the database one is made of.
	archiver Archiver
	locks    *intentlock.Locks
}

func (s *databaseSettings) handler() Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
		return configureDatabase(s, req.GetConfigureDatabase())
	}, Result: resourceResult}
}

// configureDatabase makes the logins of a database exactly a set. It runs in the default lane, so
// it never meets a stop or a removal of its container. The journal keeps a hash of the request
// alone: 32 random bytes in each password make it useless for guessing one.
func configureDatabase(settings *databaseSettings, action *agentv1.ConfigureDatabase) (journal.Plan, error) {
	ref, database := action.GetContainerId(), action.GetDatabase()
	engine, err := engineName(action.GetEngine())
	if err != nil {
		return journal.Plan{}, err
	}
	logins, err := databaseLogins(action)
	if err != nil || !containerRef.MatchString(ref) {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "configure-database-v1", Steps: []journal.Step{{
		Name: "configure",
		// The script sets a state, whatever it finds: an agent that stopped in the middle repeats it.
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			return settings.configure(ctx, ref, engine, func() ([]byte, error) { return postgresScript(database, logins) })
		},
		// The logins change in one transaction. What follows it only removes what it closed, and
		// the next run does it again: there is nothing to undo.
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// databaseLogins validates the database's name and its logins, against the names PostgreSQL keeps.
func databaseLogins(action *agentv1.ConfigureDatabase) ([]databaseLogin, error) {
	database, input := action.GetDatabase(), action.GetLogins()
	if !databaseName.MatchString(database) || postgresKeeps(database) || len(input) == 0 || len(input) > maxDatabaseLogins {
		return nil, errInput
	}
	logins := make([]databaseLogin, 0, len(input))
	for _, login := range input {
		name := login.GetName()
		if !databaseName.MatchString(name) || postgresKeeps(name) || name == postgresOwner(database) ||
			slices.ContainsFunc(logins, func(other databaseLogin) bool { return other.name == name }) ||
			!databasePassword.MatchString(login.GetPassword()) {
			return nil, errInput
		}
		logins = append(logins, databaseLogin{name: name, password: secret.NewString(login.GetPassword())})
	}
	return logins, nil
}

// configure runs a script that ends with `done`, and nothing else.
func (s *databaseSettings) configure(ctx context.Context, ref, engine string, script func() ([]byte, error)) (journal.Outcome, error) {
	return s.ask(ctx, ref, engine, script, postgresAnswer)
}

// ask runs the engine's client with the script in the database's container, and waits for a database
// that starts. answer reads what it printed and its exit code.
func (s *databaseSettings) ask(ctx context.Context, ref, engine string, script func() ([]byte, error), answer func(output string, code int) error) (journal.Outcome, error) {
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	patience := time.Now().Add(s.readiness)
	for {
		container, err := s.database(ctx, ref, engine)
		if err != nil {
			return journal.Outcome{}, err
		}
		input, err := script()
		if err != nil {
			return journal.Outcome{}, err
		}
		output, code, err := s.run(ctx, container.ID, postgresClient(), input)
		if err != nil {
			return journal.Outcome{}, err
		}
		if err = answer(output, code); err == nil {
			return journal.Outcome{ResourceID: container.ID}, nil
		}
		if !errors.Is(err, errDatabaseStarting) {
			return journal.Outcome{}, err
		}
		if time.Now().After(patience) {
			return journal.Outcome{}, causeError{cause: causeDatabaseNotReady}
		}
		select {
		case <-time.After(s.poll):
		case <-ctx.Done():
			return journal.Outcome{}, fmt.Errorf("wait for the database: %w", ctx.Err())
		}
	}
}

// database is the running container ref names, when Shipkeep created it as a database of engine. One that
// does not run comes with the error, for its state.
func (s *databaseSettings) database(ctx context.Context, ref, engine string) (docker.Container, error) {
	container, err := managedExecTarget(ctx, s.engine, ref)
	switch {
	case err != nil:
		return docker.Container{}, err
	case container.Config.Labels[DatabaseLabel] != engine:
		return docker.Container{}, errNotDatabase
	case !container.State.Running || container.State.Status != "running":
		return container, causeError{cause: causeDatabaseNotReady}
	}
	return container, nil
}

// run runs a client in the container with input on its standard input, and returns what it printed
// on its standard output and its exit code. What it printed as errors is counted and dropped: no
// error of the agent repeats a client's words.
func (s *databaseSettings) run(ctx context.Context, container string, client docker.ExecConfig, input []byte) (string, int, error) {
	instance, err := s.engine.CreateExec(ctx, container, client)
	if err != nil {
		return "", 0, fmt.Errorf("create the database client: %w", err)
	}
	attached, err := s.engine.StartExec(ctx, instance)
	if err != nil {
		return "", 0, fmt.Errorf("start the database client: %w", err)
	}
	defer attached.Close() //nolint:errcheck // the client's end closes it
	// A client that cannot connect ends without reading: its exit code says it, not this write.
	_, _ = attached.Write(input)
	_ = attached.CloseStdin()
	var output strings.Builder
	for read := 0; ; {
		kind, data, err := attached.Next(maxDatabaseOutput)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", 0, fmt.Errorf("read the database client: %w", errors.Join(err, ctx.Err()))
		}
		if read += len(data); read > maxDatabaseOutput {
			return "", 0, errors.New("the database client printed too much")
		}
		if kind == docker.Stdout {
			output.Write(data)
		}
	}
	code, err := s.exitCode(ctx, instance.ID)
	if err != nil {
		return "", 0, err
	}
	return output.String(), code, nil
}
