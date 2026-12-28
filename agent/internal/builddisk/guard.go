package builddisk

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/buildkit"
)

const (
	// every is how often the disk is read during a build.
	every = 250 * time.Millisecond
	// clearing bounds the removal of the builds' cache, and settling the wait for the disk to have
	// its space back: the filesystem gives it a few seconds after the files are gone.
	clearing = 2 * time.Minute
	settling = 30 * time.Second
)

// ErrNoRoom is a build the server's disk has no room for: refused, or stopped on its way.
var ErrNoRoom = errors.New("the server's disk has no room for the build")

// Builder is the BuildKit client (agent/internal/buildkit).
type Builder interface {
	Build(ctx context.Context, request buildkit.Request, line func(string)) (string, error)
	// Prune removes what the builder keeps between builds.
	Prune(ctx context.Context) error
}

// Guard runs builds while the server's disk has room for them.
type Guard struct {
	Builder Builder
	// Measure is Disk.Measure outside tests.
	Measure func() (Use, error)
}

// Build runs one build. When the disk is short, the builds' own cache goes first; a build that
// still has no room is refused with ErrNoRoom, and one that takes the room of the applications is
// stopped with it.
func (g Guard) Build(ctx context.Context, request buildkit.Request, line func(string)) (string, error) {
	use, err := g.Measure()
	if err != nil {
		return "", fmt.Errorf("read the builds' disk: %w", err)
	}
	if !use.starts() {
		line("This server's disk is short of space: removing the builds' cache first.")
		if use, err = g.makeRoom(ctx); err != nil {
			return "", err
		}
		if !use.starts() {
			line(fmt.Sprintf("This server's disk has %s free, and a build needs %s: free some space on it, then deploy again.", size(use.Free), size(use.needs())))
			return "", ErrNoRoom
		}
	}
	building, stop := context.WithCancelCause(ctx)
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		g.watch(building, stop)
	}()
	digest, err := g.Builder.Build(building, request, line)
	stopped := errors.Is(context.Cause(building), ErrNoRoom)
	stop(nil)
	<-watched
	if err == nil || !stopped {
		return digest, err
	}
	line("The build was stopped: this server's disk was running out, and its applications and databases come first. Free some space on it, then deploy again.")
	// What the build wrote goes now, not at the next build: the applications need the room, and
	// stopping the build may have taken what was left of its time.
	_ = g.clear(context.WithoutCancel(ctx))
	return "", ErrNoRoom
}

// watch stops the build when the disk is short. A disk that cannot be read stops nothing: it could
// be when the build started.
func (g Guard) watch(ctx context.Context, stop context.CancelCauseFunc) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if use, err := g.Measure(); err == nil && use.short() {
				stop(ErrNoRoom)
				return
			}
		}
	}
}

// makeRoom removes the builds' cache and waits for the disk to have its space back.
func (g Guard) makeRoom(ctx context.Context) (Use, error) {
	if err := g.clear(ctx); errors.Is(err, buildkit.ErrUnavailable) {
		return Use{}, err
	}
	deadline := time.NewTimer(settling)
	defer deadline.Stop()
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		use, err := g.Measure()
		if err != nil {
			return Use{}, fmt.Errorf("read the builds' disk: %w", err)
		}
		if use.starts() {
			return use, nil
		}
		select {
		case <-ctx.Done():
			return Use{}, fmt.Errorf("wait for room on the disk: %w", ctx.Err())
		case <-deadline.C:
			return use, nil
		case <-ticker.C:
		}
	}
}

func (g Guard) clear(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, clearing)
	defer cancel()
	return g.Builder.Prune(ctx)
}

// size is bytes in GiB, to a tenth.
func size(bytes uint64) string { return fmt.Sprintf("%.1f GiB", float64(bytes)/gib) }
