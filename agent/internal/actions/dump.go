package actions

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// causeDumpFailed: the engine's tool did not end well. Its own words name tables and statements,
	// and are dropped.
	causeDumpFailed = "dump_failed"
	// causeDumpViewBroken: MySQL and MariaDB dump nothing of a database that has a view of something
	// that is gone. Which view it is stays in the engine: the user asks it there.
	causeDumpViewBroken = "dump_view_broken"
	// causeDumpRenamed: MongoDB cannot end a dump during which a collection changed its name.
	causeDumpRenamed = "dump_collection_renamed"
	// causeDumpTooLong: MongoDB no longer has the changes of the moment at which the dump began.
	causeDumpTooLong = "dump_outlived_changes"
	// causeCopyInterrupted: the agent stopped during the copy, which nothing can take up again.
	causeCopyInterrupted = "copy_interrupted"
	// dumpChunk is how much of a dump is read at a time.
	dumpChunk = 32 << 10
)

// Archiver sends what a source writes to the bucket of a backup, and gives it back to a sink
// (transfer.Client).
type Archiver interface {
	Upload(ctx context.Context, job transfer.Job, source transfer.Source) (transfer.Result, error)
	Download(ctx context.Context, restore transfer.Restore, sink transfer.Sink) (transfer.Result, error)
}

// WithBackups dumps databases to their backup target, and restores them from it, through archiver
// (ADR 0038, sections 6 and 7).
func WithBackups(archiver Archiver) Option {
	return func(o *handlerOptions) { o.archiver = archiver }
}

func (s *databaseSettings) dumpHandler() Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) { return dumpDatabase(s, req) }, Result: transferResult}
}

// dumpDatabase backs a database up: its engine's own tool, inside its container, straight into the
// archive. It runs in the copies' lane, beside the server's other actions.
func dumpDatabase(settings *databaseSettings, req *agentv1.ActionRequest) (journal.Plan, error) {
	action := req.GetDumpDatabase()
	ref, database, id := action.GetContainerId(), action.GetDatabase(), req.GetActionId()
	engine, err := knownEngine(action.GetEngine(), action.GetAdministratorPassword())
	if err != nil {
		return journal.Plan{}, err
	}
	job, err := transfer.NewJob(id, action.GetS3Target())
	if err != nil || !containerRef.MatchString(ref) || !validDatabase(engine, database) || !strings.HasPrefix(job.Subject(), engine.name()+"-") {
		return journal.Plan{}, errInput
	}
	// idle: this process ran the step, and never got to the tool. One that stopped tells the next nothing.
	idle := false
	return journal.Plan{Version: "dump-database-v1", Lane: journal.CopyLane, Steps: []journal.Step{{
		Name: "dump",
		// A dump is one snapshot, and its first parts are sent: a second run would be another one.
		RetrySafe:   false,
		Interrupted: causeCopyInterrupted,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			idle = true
			return settings.dump(ctx, ref, engine, database, id, job, func() { idle = false })
		},
		Compensate: func(ctx context.Context) error {
			if idle {
				return nil
			}
			return settings.endCopy(ctx, ref, engine, "", func(ctx context.Context, client databaseClient) error { return engine.endDump(ctx, client, id) })
		},
	}}}, nil
}

// dump marks the database as being copied, asks whether it answers, then sends its dump. It calls
// begins just before the dump does.
func (s *databaseSettings) dump(ctx context.Context, ref string, engine databaseEngine, database, id string, job transfer.Job, begins func()) (journal.Outcome, error) {
	container, done, err := s.copied(ctx, ref, engine)
	if err != nil {
		return journal.Outcome{}, err
	}
	defer done()
	before, err := s.tables(ctx, ref, engine, database)
	if err != nil {
		return journal.Outcome{}, err
	}
	client := databaseClient{settings: s, container: container.ID, config: engine.client()}
	lending, lends := engine.(lendingEngine)
	result, err := s.archiver.Upload(ctx, job, func(ctx context.Context, archive io.Writer) error {
		begins()
		if lends {
			if err := lending.lend(ctx, client, database, false); err != nil {
				return errors.Join(causeError{cause: causeDumpFailed}, err)
			}
		}
		return s.stream(ctx, container.ID, engine.dump(database, id), engine.dumpCause, archive)
	})
	if err != nil {
		return journal.Outcome{}, fmt.Errorf("dump the database: %w", err)
	}
	if lends {
		// The archive is whole. A login that stays opens nothing from outside, and the next copy drops it.
		_ = lending.takeBack(ctx, client, false)
	}
	outcome := transferOutcome(container.ID, result)
	// The dump is one snapshot, taken between the two counts: when they agree, so does it. The archive is
	// sent: whatever happens now, it is a good one.
	if after, err := s.tables(ctx, ref, engine, database); err == nil && after == before {
		outcome.Tables = &after
	}
	return outcome, nil
}

// tables asks whether the database answers, and counts its tables.
func (s *databaseSettings) tables(ctx context.Context, ref string, engine databaseEngine, database string) (count uint32, err error) {
	_, err = s.ask(ctx, ref, engine, func(ctx context.Context, client databaseClient) (err error) {
		count, err = engine.tables(ctx, client, database)
		return err
	})
	return count, err
}

// transferOutcome is what the journal keeps of a copy that went well.
func transferOutcome(container string, result transfer.Result) journal.Outcome {
	return journal.Outcome{ResourceID: container, Digest: "sha256:" + result.SHA256, Size: result.Size, Parts: result.Parts, Millis: result.Duration.Milliseconds()}
}

// stream copies what tool prints in the container to archive. It returns no error only when the tool
// ended with 0 after all of its output was read: anything else leaves an archive without an end.
// cause reads what the tool said of its failure.
//
// Its connection is closed before it returns. While nobody reads what a tool that ended has printed,
// Docker starts nothing else in the container.
func (s *databaseSettings) stream(ctx context.Context, container string, tool docker.ExecConfig, cause func(said string) string, archive io.Writer) error {
	failed := causeError{cause: causeDumpFailed}
	instance, err := s.engine.CreateExec(ctx, container, tool)
	if err != nil {
		return errors.Join(failed, err)
	}
	attached, err := s.engine.StartExec(ctx, instance)
	if err != nil {
		return errors.Join(failed, err)
	}
	defer attached.Close() //nolint:errcheck // nothing more to read
	_ = attached.CloseStdin()
	printed, said := false, &lastWords{}
	for {
		kind, data, err := attached.Next(dumpChunk)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return errors.Join(failed, err)
		}
		if kind != docker.Stdout {
			said.add(data)
			continue
		}
		printed = true
		if _, err := archive.Write(data); err != nil {
			return err //nolint:wrapcheck // the archive's own failure
		}
	}
	code, err := s.exitCode(ctx, instance.ID)
	switch {
	case err == nil && code == 0 && printed:
		return nil
	case err == nil && code != 0:
		return causeError{cause: cause(said.String())}
	}
	return errors.Join(failed, err)
}

// exitCode is how a client whose output ended has ended. Docker may say for a moment that it still
// runs; one that does, or whose code Docker does not know, is an error: 0 is never assumed. Only a
// client that still runs is waited for that long: a code that a busy Docker takes longer to give, up to
// the limit of any of its answers, is still the client's.
func (s *databaseSettings) exitCode(ctx context.Context, id string) (int, error) {
	patience := time.Now().Add(s.ending)
	for {
		state, err := s.engine.InspectExec(ctx, id)
		if err != nil {
			return 0, fmt.Errorf("read the client's exit code: %w", err)
		}
		if state.Exited {
			return state.ExitCode, nil
		}
		if time.Now().After(patience) {
			return 0, errors.New("the client closed its output and did not end")
		}
		select {
		case <-time.After(s.poll):
		case <-ctx.Done():
			return 0, fmt.Errorf("wait for the client: %w", ctx.Err())
		}
	}
}

// endCopy ends what a copy that failed, or that the agent did not see end, left in the database.
// Docker cannot stop an exec's process: without this, the tool would go on reading for nobody, and
// keep its locks, which hold up the application's own schema changes. It returns no error only when the
// engine said that no session is left. One that does not answer, or keeps a session, is asked again:
// only other copies of this server wait meanwhile. After ten minutes, a call that Docker never answered
// included, the journal tries again when the action comes back.
//
// leaves is the file a restore may have left in clear, or nothing. A database that stopped meanwhile
// removes none: Docker empties it on its volume.
func (s *databaseSettings) endCopy(ctx context.Context, ref string, engine databaseEngine, leaves string, end func(context.Context, databaseClient) error) error {
	ctx, cancel := context.WithTimeout(ctx, s.closing)
	defer cancel()
	for {
		container, err := s.database(ctx, ref, engine)
		// A paused container keeps its sessions, and answers nobody until it goes on.
		paused := container.State.Status == "paused"
		var caused causeError
		stopped := errors.As(err, &caused) && !paused
		switch {
		case errors.Is(err, docker.ErrNotFound), errors.Is(err, errForeign), errors.Is(err, errNotDatabase), stopped && leaves == "":
			return nil // gone or stopped, and the copy with it, or never copied
		case err != nil && !paused && !stopped:
			return err
		}
		client := databaseClient{settings: s, container: container.ID, config: engine.client()}
		switch {
		case stopped:
			err = s.empty(ctx, container.ID, leaves)
		case err == nil:
			err = end(ctx, client)
		}
		if err == nil {
			return nil
		}
		if late := client.pause(ctx); late != nil {
			return fmt.Errorf("end the copy: %w", errors.Join(err, late))
		}
	}
}

// RemoveLeftBackups removes the backups in clear of the restores that were under way when the agent
// stopped (ADR 0038, section 7). It runs before any action does: the control plane may not ask for those
// again. One that fails keeps none of the others waiting.
func RemoveLeftBackups(ctx context.Context, host DatabaseHost, list func(context.Context) ([]docker.ContainerSummary, error)) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	containers, err := list(ctx)
	if err != nil {
		return err
	}
	settings := &databaseSettings{engine: host, poll: 100 * time.Millisecond, ending: 10 * time.Second}
	var failures []error
	for _, container := range containers {
		for _, engine := range databaseEngines {
			if file := engine.leaves(); file != "" && container.Labels[DatabaseLabel] == engine.name() && container.Labels[docker.ManagedLabel] == "true" {
				failures = append(failures, settings.forget(ctx, container, engine, file))
			}
		}
	}
	return errors.Join(failures...)
}

// forget removes file from the volume of a database, or empties it there when the database does not run.
func (s *databaseSettings) forget(ctx context.Context, container docker.ContainerSummary, engine databaseEngine, file string) error {
	if container.State == "running" {
		_, err := databaseClient{settings: s, container: container.ID, config: engine.client()}.tool(ctx, nil, "rm", "-f", file)
		return err
	}
	left, err := s.engine.ReadArchive(ctx, container.ID, file)
	if errors.Is(err, docker.ErrNotFound) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("look for a backup a restore left: %w", err)
	}
	_ = left.Close()
	return s.empty(ctx, container.ID, file)
}

// empty has Docker put an empty file in the place of file, in a container that does not run.
func (s *databaseSettings) empty(ctx context.Context, container, file string) error {
	var archive bytes.Buffer
	files := tar.NewWriter(&archive)
	if err := files.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: path.Base(file), Mode: 0o600}); err != nil {
		return fmt.Errorf("write an empty file: %w", err)
	}
	if err := files.Close(); err != nil {
		return fmt.Errorf("write an empty file: %w", err)
	}
	if err := s.engine.WriteArchive(ctx, container, path.Dir(file), &archive); err != nil {
		return fmt.Errorf("empty the backup a restore left: %w", err)
	}
	return nil
}

func transferResult(outcome journal.Outcome) *agentv1.ActionResult {
	sum := strings.TrimPrefix(outcome.Digest, "sha256:")
	if _, err := hex.DecodeString(sum); err != nil || outcome.Size < 0 || outcome.Millis < 0 {
		return nil
	}
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_Transfer{Transfer: &agentv1.ActionResult_TransferResult{
		SizeBytes: uint64(outcome.Size), Sha256: sum, Parts: outcome.Parts, Tables: outcome.Tables, Duration: durationpb.New(time.Duration(outcome.Millis) * time.Millisecond),
	}}}
}
