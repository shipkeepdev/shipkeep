package commands

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

const (
	defaultPollEvery = 2 * time.Second
	// longestWait is between two tries while the control plane does not answer.
	longestWait = 15 * time.Second
	// defaultPatience is how long a follow goes on without one good answer. A control plane that is
	// being upgraded, or a connection that drops, comes back sooner; the work goes on meanwhile.
	defaultPatience = 5 * time.Minute
)

// watch reads something again and again, to follow work that a server does. What it follows does not
// depend on it: giving up stops nothing.
type watch struct {
	api             *client.Client
	path            string
	every, patience time.Duration
	// goesOn says what was followed and how to see it later, for every way of giving up.
	goesOn string
	notes  io.Writer
	// good is when the control plane last answered well, and failed how many tries ago.
	good   time.Time
	failed int
}

func (a *App) watch(api *client.Client, path, goesOn string) *watch {
	w := &watch{
		api: api, path: path, goesOn: goesOn, notes: a.Err,
		every: a.PollEvery, patience: a.Patience, good: time.Now(),
	}
	if w.every <= 0 {
		w.every = defaultPollEvery
	}
	if w.patience <= 0 {
		w.patience = defaultPatience
	}
	return w
}

// next waits, then reads into `out`. A read that fails for a reason that passes is tried again; any
// other failure is the answer.
func (w *watch) next(ctx context.Context, out any) error {
	for {
		timer := time.NewTimer(w.wait())
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("stopped following %s", w.goesOn)
		case <-timer.C:
		}
		err := w.api.Do(ctx, "GET", w.path, nil, out)
		switch {
		case err == nil:
			w.good, w.failed = time.Now(), 0
			return nil
		case ctx.Err() != nil:
			continue // The next turn says why following stopped.
		case !client.Passes(err):
			return err
		case w.failed == 0: // One bad answer is tried again, however long it took to come.
			_, _ = fmt.Fprintln(w.notes, "The control plane does not answer. Trying again…")
		case time.Since(w.good) >= w.patience:
			return fmt.Errorf("stopped following %s. The control plane was %s without a good answer: %w", w.goesOn, w.patience, err)
		}
		w.failed++
	}
}

func (w *watch) wait() time.Duration {
	wait := w.every
	for range w.failed {
		if wait *= 2; wait >= longestWait {
			return longestWait
		}
	}
	return wait
}
