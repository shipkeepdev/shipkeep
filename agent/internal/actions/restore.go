package actions

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// causeRestoreFailed: the engine's tool did not take the whole backup.
	causeRestoreFailed = "restore_failed"
	// causeRestoreDenied: the backup holds what only the engine's administrator may create, such as an
	// extension PostgreSQL does not trust, and a restore never runs as the administrator.
	causeRestoreDenied = "restore_denied"
	// causeDatabaseNotEmpty: a restore never writes over anything.
	causeDatabaseNotEmpty = "database_not_empty"
	// causeOutOfMemory: the kernel killed the engine, or one of its processes, at its container's limit.
	causeOutOfMemory = "out_of_memory"
	// maxSaid is how much of a tool's last words is looked at.
	maxSaid = 8 << 10
)

func (s *databaseSettings) restoreHandler() Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) { return restoreDatabase(s, req) }, Result: transferResult}
}

// restoreDatabase brings a backup back into a database that holds nothing: the archive, opened as it
// comes, straight into the engine's own tool inside its container. It runs in the copies' lane.
func restoreDatabase(settings *databaseSettings, req *agentv1.ActionRequest) (journal.Plan, error) {
	action := req.GetRestoreDatabase()
	ref, database, id := action.GetContainerId(), action.GetDatabase(), req.GetActionId()
	engine, err := engineName(action.GetEngine())
	if err != nil {
		return journal.Plan{}, err
	}
	backup, err := transfer.NewRestore(id, action.GetS3Target(), action.GetExpectedSizeBytes(), action.GetExpectedSha256())
	if err != nil || !containerRef.MatchString(ref) || !databaseName.MatchString(database) || postgresKeeps(database) ||
		!strings.HasPrefix(backup.Subject(), engine+"-") {
		return journal.Plan{}, errInput
	}
	// idle: this process ran the step, and never got to pg_restore. One that stopped tells the next
	// nothing.
	idle := false
	return journal.Plan{Version: "restore-database-v1", Lane: journal.CopyLane, Steps: []journal.Step{{
		Name: "restore",
		// What the first run left is not known: nothing is ever restored over it.
		RetrySafe:   false,
		Interrupted: causeCopyInterrupted,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			idle = true
			return settings.restore(ctx, ref, engine, database, id, backup, func() { idle = false })
		},
		Compensate: func(ctx context.Context) error {
			if idle {
				return nil
			}
			return settings.endCopy(ctx, ref, engine, postgresEndRestore(database, id))
		},
	}}}, nil
}

// restore marks the database as being copied, asks whether it is ready and empty, then gives it the
// backup. It calls begins just before the engine's tool does.
func (s *databaseSettings) restore(ctx context.Context, ref, engine, database, id string, backup transfer.Restore, begins func()) (journal.Outcome, error) {
	container, done, err := s.copied(ctx, ref, engine)
	if err != nil {
		return journal.Outcome{}, err
	}
	defer done()
	var login string
	if _, err := s.ask(ctx, ref, engine, func() ([]byte, error) { return []byte(postgresEmpty(database)), nil }, func(output string, code int) error {
		login, err = postgresEmptyAnswer(database, output, code)
		return err
	}); err != nil {
		return journal.Outcome{}, err
	}
	result, err := s.archiver.Download(ctx, backup, func(ctx context.Context, archive io.ReadCloser) error {
		begins()
		return s.feed(ctx, container.ID, postgresRestore(database, login, id), archive)
	})
	if err != nil {
		var caused causeError
		if errors.As(err, &caused) && caused.cause == causeRestoreFailed && s.outOfMemory(ctx, container) {
			err = errors.Join(causeError{cause: causeOutOfMemory}, err)
		}
		return journal.Outcome{}, fmt.Errorf("restore the database: %w", err)
	}
	outcome := transferOutcome(container.ID, result)
	// Everything is back. A count that fails takes nothing from that.
	if tables, err := s.tables(ctx, ref, engine, database); err == nil {
		outcome.Tables = &tables
	}
	return outcome, nil
}

// outOfMemory reports whether a process of the container was killed for memory since it was looked at.
// Docker learns it a moment after the process is gone. One that was killed before, or a container that
// started again since, tells nothing.
func (s *databaseSettings) outOfMemory(ctx context.Context, before docker.Container) bool {
	if before.State.OOMKilled {
		return false
	}
	for range 3 {
		if now, err := s.engine.Container(ctx, before.ID); err == nil && now.State.OOMKilled && now.State.StartedAt == before.State.StartedAt {
			return true
		}
		select {
		case <-time.After(s.poll):
		case <-ctx.Done():
			return false
		}
	}
	return false
}

// copied is the running database ref names, marked as being copied until done.
func (s *databaseSettings) copied(ctx context.Context, ref, engine string) (docker.Container, func(), error) {
	container, err := s.database(ctx, ref, engine)
	if err != nil {
		return docker.Container{}, nil, err
	}
	done, err := s.locks.Copy(ctx, strings.TrimPrefix(container.Name, "/"))
	if errors.Is(err, intentlock.ErrCopying) {
		return docker.Container{}, nil, causeError{cause: causeCopyRunning}
	}
	return container, done, err
}

// feed gives archive to a tool in the container. It returns no error only when the tool ended with 0
// after it was given all of it. When the archive fails, the tool's input ends early: one that writes
// in a single transaction then changes nothing.
func (s *databaseSettings) feed(ctx context.Context, container string, tool docker.ExecConfig, archive io.ReadCloser) error {
	failed := causeError{cause: causeRestoreFailed}
	instance, err := s.engine.CreateExec(ctx, container, tool)
	if err != nil {
		return errors.Join(failed, err)
	}
	attached, err := s.engine.StartExec(ctx, instance)
	if err != nil {
		return errors.Join(failed, err)
	}
	defer attached.Close() //nolint:errcheck // its end was read, or is of no use
	said := &lastWords{}
	ended := make(chan error, 1)
	go func() {
		err := said.listen(attached)
		// A tool that ended takes nothing more: what waits for the next part, or for the tool to read
		// the last one, stops waiting.
		_ = archive.Close()
		_ = attached.Close()
		ended <- err
	}()
	_, err = io.Copy(attachedInput{attached}, archive)
	if err == nil {
		err = attached.CloseStdin()
	}
	if err != nil {
		// Not closed cleanly: the tool sees the end of a dump that was cut. Its last words come first,
		// when it ended by itself.
		_ = attached.Close()
		listened := <-ended
		return errors.Join(said.failure(), err, listened)
	}
	if err := <-ended; err != nil {
		return errors.Join(failed, err)
	}
	if code, err := s.exitCode(ctx, instance.ID); err != nil || code != 0 {
		return errors.Join(said.failure(), err)
	}
	return nil
}

// attachedInput is an exec's standard input, and nothing else of it.
type attachedInput struct{ exec AttachedExec }

func (i attachedInput) Write(data []byte) (int, error) { return i.exec.Write(data) }

// lastWords keeps the end of what a tool said. It quotes tables and statements, so it only tells which
// fixed cause to give, and is then dropped.
type lastWords struct{ text []byte }

// toolError is what pg_restore itself says of an error. The statement it was running comes after it, on
// lines of its own, and can say anything.
var toolError = regexp.MustCompile(`(?m)^pg_restore: error: .*$`)

// listen reads what the tool says until it ends.
func (w *lastWords) listen(attached AttachedExec) error {
	for {
		_, data, err := attached.Next(dumpChunk)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read the client: %w", err)
		}
		w.text = append(w.text, data...)
		w.text = w.text[max(0, len(w.text)-maxSaid):]
	}
}

// failure is why the tool failed, as far as a fixed text can say. Ask once listen returned.
func (w *lastWords) failure() error {
	text := strings.Join(toolError.FindAllString(string(w.text), -1), "\n")
	switch {
	case strings.Contains(text, "No space left on device"):
		return causeError{cause: docker.CauseDiskFull}
	case strings.Contains(text, "permission denied"), strings.Contains(text, "must be superuser"):
		return causeError{cause: causeRestoreDenied}
	default:
		return causeError{cause: causeRestoreFailed}
	}
}
