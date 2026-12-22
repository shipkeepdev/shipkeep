package journal

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"time"
)

// ErrOperationFailed indicates an operation that failed and has been compensated or terminated.
var ErrOperationFailed = errors.New("operation failed")

const (
	// checkpointTimeout bounds a journal write that must finish even during shutdown.
	checkpointTimeout = 10 * time.Second
	// maxCompensationAttempts stops retrying a compensator that keeps failing: the operation becomes
	// Failed (terminal, last_error recorded) for an operator instead of being retried on every boot.
	maxCompensationAttempts = 5
)

// Step declares recovery policy before execution. Compensate must be idempotent even when Apply
// never ran or only partially completed. RetrySafe permits repeating Apply after an uncertain crash.
type Step struct {
	Name      string
	RetrySafe bool
	// Interrupted, for a step that is not retry-safe, is the cause kept when the process stopped
	// during it, and it is undone.
	Interrupted string
	// Waits: the step makes no side effect and only waits, as a drain or a health probe does. Its
	// operation leaves its lane while the step runs and takes it again after, so that the server's
	// other actions go on meanwhile: a drain of minutes no longer holds every deployment, stop and
	// route change of its server.
	Waits      bool
	Apply      func(context.Context) (Outcome, error)
	Compensate func(context.Context) error
}

// Plan is versioned code, never supplied by the network. Changing semantics requires a new Version.
type Plan struct {
	Version string
	Steps   []Step
	// Lane is the executor gate the operation waits for (ADR 0032). Operations of one lane run one
	// at a time; two lanes run side by side, so a lane's steps must touch nothing another lane's do.
	Lane Lane
	// GivenUp, when set, is closed once nobody wants the operation any more: the step that runs is
	// stopped, and what was done is undone at once. The end of the context is another thing: the
	// process stops, or the time is up, and the operation is left for the next call.
	GivenUp <-chan struct{}
}

// Lane groups operations that must not run at the same time.
type Lane uint8

const (
	// DefaultLane holds every action that changes Docker, Caddy or the host's routes.
	DefaultLane Lane = iota
	// BuildLane holds builds, which use BuildKit and the registry only: a long build leaves the
	// server's other actions free to run.
	BuildLane
	// CopyLane holds backups and restores (ADR 0038): reads of one database or volume that can last
	// hours. Each marks what it copies (intentlock.Locks.Copy), so no other lane stops or removes it.
	CopyLane
	// HandoverLane holds the control plane's own upgrade (ADR 0028, section 3), which its machine's
	// service does: the agent writes a file and waits for the answer, for hours if that service has to.
	HandoverLane
	laneCount
)

// Notify receives committed transitions for ActionUpdate delivery; errors pause further execution.
type Notify func(context.Context, Operation) error

// Execute records intent, executes/resumes a plan, or compensates an uncertain non-idempotent step.
// The caller reconstructs the same plan/inputs from desired state or a replay; no payload is stored.
func (s *Store) Execute(ctx context.Context, request Request, plan Plan, notify Notify) (Operation, error) {
	return s.execute(ctx, request, plan, notify, false)
}

// Recover ends an operation whose deadline passed (issue #484) without any forward effect: it
// records nothing new (ErrNotFound when no operation exists), returns a finished one as it is, and
// undoes an unfinished one. One never started is cancelled; one that ran steps is compensated, the
// step that was in progress included, whatever its retry policy.
func (s *Store) Recover(ctx context.Context, request Request, plan Plan, notify Notify) (Operation, error) {
	return s.execute(ctx, request, plan, notify, true)
}

func (s *Store) execute(ctx context.Context, request Request, plan Plan, notify Notify, recovery bool) (Operation, error) {
	if !identifier.MatchString(plan.Version) || len(plan.Steps) == 0 || len(plan.Steps) > 64 || plan.Lane >= laneCount {
		return Operation{}, errors.New("invalid operation plan")
	}
	names := map[string]bool{}
	for _, step := range plan.Steps {
		if !stepName.MatchString(step.Name) || names[step.Name] || step.Apply == nil || step.Compensate == nil || step.Interrupted != "" && (step.RetrySafe || !validCause(step.Interrupted)) || step.Waits && !step.RetrySafe {
			return Operation{}, errors.New("invalid operation step")
		}
		names[step.Name] = true
	}
	request.PayloadHash = planHash(request.PayloadHash, plan)
	// The operation's own lock first, then its lane: a call that waits for the first never holds
	// a lane meanwhile.
	release, err := s.running.lock(ctx, request.ID)
	if err != nil {
		return Operation{}, err
	}
	defer release()
	gate, givenUp := s.gates[plan.Lane], plan.GivenUp
	for waiting := true; waiting; {
		select {
		case gate <- struct{}{}:
			waiting = false
		case <-ctx.Done():
			return Operation{}, fmt.Errorf("wait for executor: %w", ctx.Err())
		case <-givenUp:
			// One that never began leaves without its turn. One that a stopped process began is undone in
			// its turn, and goes no further.
			if _, err := s.Existing(ctx, request); errors.Is(err, ErrNotFound) {
				return Operation{}, fmt.Errorf("given up before it began: %w", err)
			}
			givenUp, recovery = nil, true
		}
	}
	// The lane is held but while a step that only waits runs.
	held := true
	defer func() {
		if held {
			<-gate
		}
	}()
	working, stop := context.WithCancel(ctx)
	defer stop()
	if givenUp != nil {
		go func() {
			select {
			case <-givenUp:
				stop()
			case <-working.Done():
			}
		}()
	}
	begin := s.Begin
	if recovery {
		begin = s.Existing
	}
	op, err := begin(ctx, request)
	if err != nil {
		return Operation{}, err
	}
	emit := func() error {
		if notify != nil {
			if err := notify(ctx, op); err != nil {
				return errors.New("operation update delivery failed")
			}
		}
		return nil
	}
	if err := emit(); err != nil {
		return op, err
	}
	switch op.State {
	case Succeeded:
		return op, nil
	case Failed, Cancelled, Compensated:
		return op, ErrOperationFailed
	case Pending, Running, Compensating:
	default:
		return op, ErrConflict
	}
	if op.Completed > len(plan.Steps) || (op.State == Running && op.Step != "" && (op.Completed == len(plan.Steps) || op.Step != plan.Steps[op.Completed].Name)) {
		return op, ErrConflict
	}
	// Journal writes use a context that survives cancellation: once a side effect happened, its
	// outcome must be recorded even if shutdown was signalled meanwhile.
	advance := func(next Operation) error {
		durable, cancel := context.WithTimeout(context.WithoutCancel(ctx), checkpointTimeout)
		defer cancel()
		recorded, err := s.Advance(durable, op, next)
		if err != nil {
			return err
		}
		op = recorded
		return nil
	}
	checkpoint := func(next Operation) error {
		if err := advance(next); err != nil {
			return err
		}
		return emit()
	}
	interrupted := func() error { return fmt.Errorf("operation interrupted: %w", ctx.Err()) }
	next := op
	next.Attempts++
	switch {
	case op.State == Running && op.Step == "" && op.Completed == len(plan.Steps):
		// Every step is done and recorded: only the operation's end is not, as when the process
		// stopped between the two writes. There is nothing to undo, recovering or not.
		next.State = Succeeded
		if err := checkpoint(next); err != nil {
			return op, err
		}
		return op, nil
	case recovery && op.State == Pending:
		// Nothing was applied: there is nothing to undo.
		next.State = Cancelled
		if err := checkpoint(next); err != nil {
			return op, err
		}
		return op, ErrOperationFailed
	case recovery && op.State == Running:
		next.State = Compensating
		if op.Step != "" {
			next.Completed++ // Include the uncertain in-progress side effect.
		}
	case op.State == Pending:
		next.State = Running
	case op.State == Running && op.Step != "" && !plan.Steps[op.Completed].RetrySafe:
		next.State = Compensating
		next.Cause = plan.Steps[op.Completed].Interrupted
		next.Completed++ // Include the uncertain in-progress side effect.
	}
	if err := checkpoint(next); err != nil {
		return op, err
	}
	if op.State != Compensating {
		for index := op.Completed; index < len(plan.Steps); index++ {
			step := plan.Steps[index]
			next = op
			next.Step = step.Name
			if err := advance(next); err != nil {
				return op, err
			}
			if err := emit(); err != nil {
				// Apply has not run. Clear the marker so a retry does not compensate a step that
				// never started; a crash before this write still leaves it uncertain, as it must.
				cleared := op
				cleared.Step = ""
				_ = advance(cleared)
				return op, err
			}
			if step.Waits {
				<-gate
				held = false
			}
			result, applyErr := step.Apply(working)
			if step.Waits {
				select {
				case gate <- struct{}{}:
					held = true
				case <-ctx.Done():
					// Left unrecorded: a step that only waits is run again from its start.
					return op, interrupted()
				}
			}
			if applyErr != nil && ctx.Err() != nil {
				return op, interrupted()
			}
			if applyErr != nil {
				next = op
				next.State = Compensating
				// A step that was stopped did not fail, whatever it says of itself.
				if working.Err() == nil {
					next.Cause = causeOf(applyErr)
				}
				next.Completed = index + 1
				if err := checkpoint(next); err != nil {
					return op, err
				}
				break
			}
			next = op
			next.Completed = index + 1
			next.Step = ""
			if result != (Outcome{}) {
				next.Result = result
			}
			if err := checkpoint(next); err != nil {
				return op, err
			}
			// Stopped before the next step, never after the last one: once every step is done,
			// the operation has succeeded, even when its deadline passed during that step (a
			// release task's exit code is its outcome, whatever came after).
			if ctx.Err() != nil && index+1 < len(plan.Steps) {
				return op, interrupted()
			}
		}
	}
	if op.State == Compensating {
		for op.Completed > 0 {
			index := op.Completed - 1
			next = op
			next.Step = plan.Steps[index].Name
			if err := checkpoint(next); err != nil {
				return op, err
			}
			if err := plan.Steps[index].Compensate(ctx); err != nil {
				if ctx.Err() != nil {
					return op, interrupted()
				}
				if op.Attempts >= maxCompensationAttempts {
					next = op
					next.State = Failed
					next.Step = ""
					if err := checkpoint(next); err != nil {
						return op, err
					}
					return op, ErrOperationFailed
				}
				return op, errors.New("operation compensation requires retry")
			}
			next = op
			next.Completed = index
			next.Step = ""
			if err := checkpoint(next); err != nil {
				return op, err
			}
		}
		next = op
		next.State = Compensated
		next.Result = Outcome{}
		if err := checkpoint(next); err != nil {
			return op, err
		}
		return op, ErrOperationFailed
	}
	next = op
	next.State = Succeeded
	next.Step = ""
	if err := checkpoint(next); err != nil {
		return op, err
	}
	return op, nil
}

func planHash(payload [sha256.Size]byte, plan Plan) [sha256.Size]byte {
	hash := sha256.New()
	_, _ = hash.Write(payload[:])
	_, _ = fmt.Fprintf(hash, "\x00%s", plan.Version)
	for _, step := range plan.Steps {
		_, _ = fmt.Fprintf(hash, "\x00%s:%t", step.Name, step.RetrySafe)
	}
	var result [sha256.Size]byte
	copy(result[:], hash.Sum(nil))
	return result
}
