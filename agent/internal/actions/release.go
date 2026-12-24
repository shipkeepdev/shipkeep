package actions

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/logship"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	defaultReleaseTimeout = 10 * time.Minute
	maxReleaseTimeout     = time.Hour
	// taskOutputDrain is how long a task's output may take to end once the task has exited.
	taskOutputDrain = 5 * time.Second
)

var errReleaseTimeout = errors.New("release task timed out")

// TaskLines receives the output of a release task, a line at a time, tagged with its action. It
// must not block: a task never waits for its output to be sent.
type TaskLines interface {
	TaskLine(actionID string, line docker.LogLine)
}

// WithTaskLines sends the output of release tasks to lines, on the log stream as builds' output
// (ADR 0032). Without it, a task's output goes nowhere.
func WithTaskLines(lines TaskLines) Option {
	return func(o *handlerOptions) { o.tasks = &taskOutput{lines: lines, drain: taskOutputDrain} }
}

type taskOutput struct {
	lines TaskLines
	// drain bounds the wait for the output to end once the task has exited.
	drain time.Duration
}

// releaseTask runs a one-off container (for example migrations) once: create, run until exit
// within the timeout, record the exit code, remove. It never restarts. Its output goes to output,
// when there is one, under the request's action.
func releaseTask(engine Engine, req *agentv1.ActionRequest, workloads Workloads, output *taskOutput) (journal.Plan, error) {
	action := req.GetRunReleaseTask()
	name, config, err := containerConfig(action.GetSpec(), workloads)
	if err != nil {
		return journal.Plan{}, err
	}
	if len(action.GetSpec().GetNetworkAliases()) > 0 || action.GetSpec().GetDatabaseEngine() != agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED {
		// A one-off task that answered to a service's name would take its traffic, and none is a
		// database (ADR 0038).
		return journal.Plan{}, errInput
	}
	timeout := defaultReleaseTimeout
	if value := action.GetTimeout(); value != nil {
		timeout = value.AsDuration()
		if value.CheckValid() != nil || timeout < time.Second || timeout > maxReleaseTimeout {
			return journal.Plan{}, errInput
		}
	}
	config.HostConfig.RestartPolicy = docker.RestartPolicy{Name: "no"}
	fingerprint, err := specFingerprint(action.GetSpec())
	if err != nil {
		return journal.Plan{}, errInput
	}
	config.Labels[specLabel] = fingerprint
	remove := func(ctx context.Context) error {
		existing, err := engine.Container(ctx, name)
		if errors.Is(err, docker.ErrNotFound) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("inspect release task: %w", err)
		}
		if existing.Config.Labels[docker.ManagedLabel] != "true" || existing.Config.Labels[specLabel] != fingerprint {
			return nil
		}
		if err := engine.RemoveContainer(ctx, existing.ID, false); err != nil && !errors.Is(err, docker.ErrNotFound) {
			return fmt.Errorf("remove release task: %w", err)
		}
		return nil
	}
	return journal.Plan{Version: "release-task-v1", Steps: []journal.Step{
		{
			Name:      "create",
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				existing, err := engine.Container(ctx, name)
				switch {
				case err == nil:
					return reuse(existing, fingerprint)
				case !errors.Is(err, docker.ErrNotFound):
					return journal.Outcome{}, fmt.Errorf("inspect release task: %w", err)
				}
				// The same refusal as CreateContainer (SPEC 3.4).
				if err := imageVolumesMounted(ctx, engine, config); err != nil {
					return journal.Outcome{}, err
				}
				if err := onRoutedNetwork(ctx, engine, &config); err != nil {
					return journal.Outcome{}, err
				}
				if err := inSlice(ctx, engine, &config); err != nil {
					return journal.Outcome{}, err
				}
				id, err := engine.CreateContainer(ctx, name, config)
				if err != nil {
					return journal.Outcome{}, fmt.Errorf("create release task: %w", err)
				}
				return journal.Outcome{ResourceID: id}, nil
			},
			Compensate: remove,
		},
		{
			// Not retry-safe: restarting an interrupted task could run a migration twice. The
			// container is removed in the same step so the exit code is the final outcome.
			Name: "run",
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				existing, err := engine.Container(ctx, name)
				if err != nil {
					return journal.Outcome{}, errMissing
				}
				if _, err := reuse(existing, fingerprint); err != nil {
					return journal.Outcome{}, err
				}
				if err := engine.StartContainer(ctx, existing.ID); err != nil {
					return journal.Outcome{}, fmt.Errorf("start release task: %w", err)
				}
				// Every path waits for the follower to end, and the container outlives it.
				lines := output.follow(ctx, engine, req.GetActionId(), existing)
				defer lines.stop()
				waitCtx, cancel := context.WithTimeout(ctx, timeout)
				defer cancel()
				code, err := engine.WaitContainer(waitCtx, existing.ID)
				cleanupCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
				defer stop()
				if err != nil {
					_ = engine.StopContainer(cleanupCtx, existing.ID, 0)
					lines.drain()
					if errors.Is(waitCtx.Err(), context.DeadlineExceeded) {
						return journal.Outcome{}, errReleaseTimeout
					}
					return journal.Outcome{}, fmt.Errorf("wait for release task: %w", err)
				}
				lines.drain()
				if err := remove(cleanupCtx); err != nil {
					return journal.Outcome{}, err
				}
				return journal.Outcome{ResourceID: existing.ID, ExitCode: int32(code)}, nil //nolint:gosec // process exit codes fit
			},
			Compensate: remove,
		},
	}}, nil
}

func releaseResult(outcome journal.Outcome) *agentv1.ActionResult {
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_ReleaseTask{ReleaseTask: &agentv1.ActionResult_ReleaseTaskResult{ExitCode: outcome.ExitCode}}}
}

// taskFollower is the follower of one task's output, owned by the step that runs the task.
type taskFollower struct {
	cancel context.CancelFunc
	done   chan struct{}
	limit  time.Duration
}

// follow sends the output of the task's container to the task lines from its start, so that a
// task that exits before the follower attaches loses nothing, until the output ends or the
// follower is stopped. Each line is redacted of the container's own secret values, as the shipper
// redacts a container's (ADR 0029). A failure to follow loses output, never the task's result.
func (o *taskOutput) follow(ctx context.Context, engine Engine, actionID string, container docker.Container) taskFollower {
	if o == nil {
		return taskFollower{}
	}
	names, known := container.Config.Labels[SecretEnvLabel]
	redactor := logship.LegacyRedactor(container.Config.Env)
	if known {
		redactor = logship.NewRedactor(container.Config.Env, names)
	}
	ctx, cancel := context.WithCancel(ctx)
	follower := taskFollower{cancel: cancel, done: make(chan struct{}), limit: o.drain}
	go func() {
		defer close(follower.done)
		_ = engine.FollowLogs(ctx, container.ID, time.Time{}, func(line docker.LogLine) error {
			redact := redactor.Redact
			if line.Truncated {
				// Cut at its bound, the line may end with the start of a secret.
				redact = redactor.RedactCut
			}
			// Valid UTF-8 within the bound: "[redacted]" can be longer than what it replaced.
			text := strings.ToValidUTF8(redact(line.Text), "\uFFFD")
			line.Truncated = line.Truncated || len(text) > docker.MaxLogLine
			line.Text = boundedLine(text)
			o.lines.TaskLine(actionID, line)
			return nil
		})
	}()
	return follower
}

// drain waits for the output of the exited task to end, at most its limit, then stops following.
func (f taskFollower) drain() {
	if f.done == nil {
		return
	}
	limit := time.NewTimer(f.limit)
	defer limit.Stop()
	select {
	case <-f.done:
	case <-limit.C:
	}
	f.stop()
}

// stop ends the follower and waits for it. Stopping it again does nothing more.
func (f taskFollower) stop() {
	if f.done == nil {
		return
	}
	f.cancel()
	<-f.done
}
