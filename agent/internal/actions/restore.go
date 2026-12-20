package actions

import (
	"context"
	"errors"
	"fmt"
	"io"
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
	// causeRestoreNoRoom: the server's disk does not hold the backup and what the database writes of it.
	causeRestoreNoRoom = "restore_no_room"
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
	engine, err := knownEngine(action.GetEngine(), action.GetAdministratorPassword())
	if err != nil {
		return journal.Plan{}, err
	}
	var login *databaseLogin
	if action.GetLogin() != nil {
		valid, err := validLogin(engine, action.GetLogin())
		if err != nil {
			return journal.Plan{}, err
		}
		login = &valid
	}
	archive, err := transfer.NewRestore(id, action.GetS3Target(), action.GetExpectedSizeBytes(), action.GetExpectedSha256())
	if err != nil || !containerRef.MatchString(ref) || !validDatabase(engine, database) || !engine.restoresUnder(login) ||
		!strings.HasPrefix(archive.Subject(), engine.name()+"-") {
		return journal.Plan{}, errInput
	}
	backup := databaseRestore{database: database, login: login, action: id, size: action.GetExpectedSizeBytes()}
	// idle: this process ran the step, and never got to the tool. One that stopped tells the next nothing.
	idle := false
	return journal.Plan{Version: "restore-database-v1", Lane: journal.CopyLane, Steps: []journal.Step{{
		Name: "restore",
		// What the first run left is not known: nothing is ever restored over it.
		RetrySafe:   false,
		Interrupted: causeCopyInterrupted,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			idle = true
			return settings.restore(ctx, ref, engine, backup, archive, func() { idle = false })
		},
		Compensate: func(ctx context.Context) error {
			if idle {
				return nil
			}
			return settings.endCopy(ctx, ref, engine, engine.leaves(), func(ctx context.Context, client databaseClient) error {
				return engine.endRestore(ctx, client, backup)
			})
		},
	}}}, nil
}

// restore marks the database as being copied, asks whether it is ready and empty, then gives it the
// backup. It calls begins just before the engine's tool does.
func (s *databaseSettings) restore(ctx context.Context, ref string, engine databaseEngine, backup databaseRestore, from transfer.Restore, begins func()) (journal.Outcome, error) {
	container, done, err := s.copied(ctx, ref, engine)
	if err != nil {
		return journal.Outcome{}, err
	}
	defer done()
	var tool docker.ExecConfig
	if _, err := s.ask(ctx, ref, engine, func(ctx context.Context, client databaseClient) (err error) {
		tool, err = engine.restore(ctx, client, backup)
		return err
	}); err != nil {
		return journal.Outcome{}, err
	}
	client := databaseClient{settings: s, container: container.ID, config: engine.client()}
	lending, lends := engine.(lendingEngine)
	result, err := s.archiver.Download(ctx, from, func(ctx context.Context, archive io.ReadCloser) error {
		begins()
		if lends {
			if err := lending.lend(ctx, client, backup.database, true); err != nil {
				return errors.Join(causeError{cause: causeRestoreFailed}, err)
			}
		}
		return s.feed(ctx, container.ID, tool, engine.restoreCause, archive)
	})
	if err == nil {
		// Only now is every byte known to be the backup's.
		err = engine.load(ctx, client, backup)
	}
	if err == nil && lends {
		// A restore's login may write: the restore is over once it is gone.
		err = lending.takeBack(ctx, client, true)
	}
	if err != nil {
		var caused causeError
		if errors.As(err, &caused) && caused.cause == causeRestoreFailed && s.outOfMemory(ctx, container) {
			err = errors.Join(causeError{cause: causeOutOfMemory}, err)
		}
		return journal.Outcome{}, fmt.Errorf("restore the database: %w", err)
	}
	outcome := transferOutcome(container.ID, result)
	// Everything is back. A count that fails takes nothing from that.
	if tables, err := s.tables(ctx, ref, engine, backup.database); err == nil {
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
func (s *databaseSettings) copied(ctx context.Context, ref string, engine databaseEngine) (docker.Container, func(), error) {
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
// in a single transaction then changes nothing. cause reads what the tool said of its failure.
func (s *databaseSettings) feed(ctx context.Context, container string, tool docker.ExecConfig, cause func(said string) string, archive io.ReadCloser) error {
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
		return errors.Join(causeError{cause: cause(said.String())}, err, listened)
	}
	if err := <-ended; err != nil {
		return errors.Join(failed, err)
	}
	if code, err := s.exitCode(ctx, instance.ID); err != nil || code != 0 {
		return errors.Join(causeError{cause: cause(said.String())}, err)
	}
	return nil
}

// attachedInput is an exec's standard input, and nothing else of it.
type attachedInput struct{ exec AttachedExec }

func (i attachedInput) Write(data []byte) (int, error) { return i.exec.Write(data) }

// lastWords keeps the end of what a tool said. It quotes tables and statements, so it only tells which
// fixed cause to give, and is then dropped.
type lastWords struct{ text []byte }

func (w *lastWords) String() string { return string(w.text) }

func (w *lastWords) add(data []byte) {
	w.text = append(w.text, data...)
	w.text = w.text[max(0, len(w.text)-maxSaid):]
}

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
		w.add(data)
	}
}
