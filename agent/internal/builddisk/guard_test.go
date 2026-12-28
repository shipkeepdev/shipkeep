package builddisk

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/buildkit"
)

const pushed = "sha256:pushed"

// server is a disk builds write to, and the builder that writes.
type server struct {
	mu  sync.Mutex
	use Use
	err error
	// builds counts the builds begun, prunes the caches removed.
	builds, prunes int
	// lasts is a build's duration, during which it writes writes bytes a second.
	lasts  time.Duration
	writes uint64
	// frees is what removing the cache gives back to the disk, after gives.
	frees    uint64
	gives    time.Duration
	pruneErr error
	buildErr error
	// stopped is called while a build that is told to stop does so.
	stopped func()
}

func (s *server) measure() (Use, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.use, s.err
}

func (s *server) Build(ctx context.Context, _ buildkit.Request, line func(string)) (string, error) {
	s.mu.Lock()
	s.builds++
	s.mu.Unlock()
	line("#1 building")
	for range s.lasts / time.Second {
		select {
		case <-ctx.Done():
			if s.stopped != nil {
				s.stopped()
			}
			return "", fmt.Errorf("solve: %w", ctx.Err())
		case <-time.After(time.Second):
		}
		s.mu.Lock()
		s.use.Free -= s.writes
		s.use.Taken += s.writes
		s.mu.Unlock()
	}
	return pushed, s.buildErr
}

func (s *server) Prune(ctx context.Context) error {
	if _, bounded := ctx.Deadline(); !bounded {
		return errors.New("the removal of the cache has no limit")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prunes++
	if s.pruneErr != nil {
		return s.pruneErr
	}
	time.AfterFunc(s.gives, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		freed := min(s.frees, s.use.Taken)
		s.use.Taken -= freed
		s.use.Free += freed
	})
	return nil
}

func (s *server) build(ctx context.Context) (digest string, output string, err error) {
	var lines []string
	digest, err = Guard{Builder: s, Measure: s.measure}.Build(ctx, buildkit.Request{}, func(line string) { lines = append(lines, line) })
	return digest, strings.Join(lines, "\n"), err
}

func TestABuildWithRoomRuns(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &server{use: Use{Size: 10 * gib, Total: 40 * gib, Free: 20 * gib}, lasts: time.Minute, writes: gib / 10}
		digest, output, err := s.build(t.Context())
		if digest != pushed || err != nil || s.prunes != 0 || output != "#1 building" {
			t.Fatalf("%q, %v, %d prunes:\n%s", digest, err, s.prunes, output)
		}
	})
}

// The builds' own cache goes before a build is refused, and the disk has its space back a moment
// later.
func TestTheCacheGoesBeforeABuildIsRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &server{use: Use{Size: 10 * gib, Taken: 5 * gib, Total: 40 * gib, Free: gib}, frees: 4 * gib, gives: 7 * time.Second}
		started := time.Now()
		digest, output, err := s.build(t.Context())
		if digest != pushed || err != nil || s.prunes != 1 || !strings.Contains(output, "removing the builds' cache") {
			t.Fatalf("%q, %v, %d prunes:\n%s", digest, err, s.prunes, output)
		}
		if waited := time.Since(started); waited > 8*time.Second {
			t.Fatalf("waited %s for space that came after seven seconds", waited)
		}
	})
}

func TestABuildWithoutRoomIsRefusedBeforeItStarts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &server{use: Use{Size: 10 * gib, Taken: gib / 2, Total: 40 * gib, Free: gib}, frees: gib / 4}
		_, output, err := s.build(t.Context())
		if !errors.Is(err, ErrNoRoom) || s.builds != 0 || s.prunes != 1 {
			t.Fatalf("%v, %d builds, %d prunes", err, s.builds, s.prunes)
		}
		if !strings.Contains(output, "has 1.2 GiB free, and a build needs 3.0 GiB") {
			t.Fatalf("output:\n%s", output)
		}
	})
}

// A build that takes the applications' room is stopped above zero, and what it wrote goes at once.
func TestABuildThatFillsTheDiskIsStopped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &server{use: Use{Size: 10 * gib, Total: 40 * gib, Free: 5 * gib}, lasts: time.Hour, writes: gib / 2, frees: 10 * gib}
		digest, output, err := s.build(t.Context())
		if !errors.Is(err, ErrNoRoom) || digest != "" || s.prunes != 1 || !strings.Contains(output, "The build was stopped") {
			t.Fatalf("%q, %v, %d prunes:\n%s", digest, err, s.prunes, output)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if use, _ := s.measure(); use.Free != 5*gib {
			t.Fatalf("%d bytes free after the build", use.Free)
		}
	})
}

// Stopping a build may take what was left of its time: what it wrote goes all the same.
func TestWhatAStoppedBuildWroteGoesAfterItsTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		s := &server{use: Use{Size: 10 * gib, Total: 40 * gib, Free: 5 * gib}, lasts: time.Hour, writes: gib / 2, frees: 10 * gib, stopped: cancel}
		if _, _, err := s.build(ctx); !errors.Is(err, ErrNoRoom) || s.prunes != 1 {
			t.Fatalf("%v, %d prunes", err, s.prunes)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if use, _ := s.measure(); use.Free != 5*gib {
			t.Fatalf("%d bytes free after the build", use.Free)
		}
	})
}

// An image reserved whole, as before v0.1.0-beta.15, takes nothing more: its builds go on as they
// did, however full the disk.
func TestAReservedImageIsNotHeldBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &server{use: Use{Size: 10 * gib, Taken: 10 * gib, Total: 40 * gib, Free: 1}, lasts: 5 * time.Second}
		if digest, _, err := s.build(t.Context()); digest != pushed || err != nil || s.prunes != 0 {
			t.Fatalf("%q, %v, %d prunes", digest, err, s.prunes)
		}
	})
}

func TestOtherFailuresKeepTheirOwnReason(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		room := Use{Size: 10 * gib, Total: 40 * gib, Free: 20 * gib}
		failed := errors.New("a step failed")
		s := &server{use: room, buildErr: failed}
		if _, _, err := s.build(t.Context()); !errors.Is(err, failed) || errors.Is(err, ErrNoRoom) {
			t.Fatalf("a failed build: %v", err)
		}
		// Interrupted: the action's journal resumes it.
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		s = &server{use: room, lasts: time.Hour}
		if _, _, err := s.build(ctx); !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrNoRoom) {
			t.Fatalf("a build out of time: %v", err)
		}
		// Without its builder, a short disk is not the reason.
		s = &server{use: Use{Size: 10 * gib, Total: 40 * gib}, pruneErr: fmt.Errorf("%w: no socket", buildkit.ErrUnavailable)}
		if _, _, err := s.build(t.Context()); !errors.Is(err, buildkit.ErrUnavailable) {
			t.Fatalf("without a builder: %v", err)
		}
		s = &server{err: errors.New("statfs: input/output error")}
		if _, _, err := s.build(t.Context()); err == nil || s.builds != 0 {
			t.Fatalf("a disk that cannot be read: %v, %d builds", err, s.builds)
		}
	})
}
