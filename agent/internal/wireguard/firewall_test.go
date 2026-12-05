package wireguard

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// syncBuffer is a log destination the keeper's goroutine and the test share.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// unwatched is a Watch with no notifications: the tests never listen to the real kernel.
func unwatched(context.Context) (<-chan struct{}, error) { return nil, nil }

// counter counts calls from the keeper's goroutine.
type counter struct {
	mu sync.Mutex
	n  int
}

func (c *counter) add() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.n++
}

func (c *counter) get() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestFirewallIsSetAgainAsSoonAsTheKernelReportsAChange(t *testing.T) {
	var sets counter
	changes := make(chan struct{}, 1)
	firewall := &Firewall{
		Set:   func(context.Context, *Private) error { sets.add(); return nil },
		Watch: func(context.Context) (<-chan struct{}, error) { return changes, nil },
		// Only a notification can set it again within the test.
		Interval: time.Hour,
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	waitUntil(t, "the first setting", func() bool { return sets.get() == 1 })
	for want := 2; want <= 4; want++ {
		changes <- struct{}{}
		waitUntil(t, "a setting after a change", func() bool { return sets.get() == want })
	}
	cancel()
	<-done
}

func TestFirewallNotificationsThatStopStartAgainAndTheTableIsSetMeanwhile(t *testing.T) {
	var sets, watches counter
	streams := make(chan chan struct{}, 4)
	firewall := &Firewall{
		Set: func(context.Context, *Private) error { sets.add(); return nil },
		Watch: func(context.Context) (<-chan struct{}, error) {
			watches.add()
			stream := make(chan struct{}, 1)
			streams <- stream
			return stream, nil
		},
		Interval:   time.Hour,
		watchRetry: time.Millisecond,
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	first := <-streams
	waitUntil(t, "the first setting", func() bool { return sets.get() == 1 })
	// The kernel dropped notifications: the table is set at once, and they start again.
	close(first)
	waitUntil(t, "a setting after lost notifications", func() bool { return sets.get() >= 2 })
	second := <-streams
	if watches.get() != 2 {
		t.Fatalf("%d watches", watches.get())
	}
	before := sets.get()
	second <- struct{}{}
	waitUntil(t, "a setting from the new notifications", func() bool { return sets.get() > before })
	cancel()
	<-done
}

func TestFirewallNotificationsThatCannotStartAreTriedAgainAndSaidOnce(t *testing.T) {
	var watches counter
	var (
		mu   sync.Mutex
		fail = true
	)
	var logs syncBuffer
	firewall := &Firewall{
		Set: func(context.Context, *Private) error { return nil },
		Watch: func(context.Context) (<-chan struct{}, error) {
			watches.add()
			mu.Lock()
			defer mu.Unlock()
			if fail {
				return nil, syscall.EPERM
			}
			return nil, nil
		},
		Interval: 2 * time.Millisecond,
		Logger:   slog.New(slog.NewTextHandler(&logs, nil)),
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	waitUntil(t, "several attempts", func() bool { return watches.get() >= 3 })
	mu.Lock()
	fail = false
	mu.Unlock()
	waitUntil(t, "the recovery", func() bool { return strings.Contains(logs.String(), "watched again") })
	cancel()
	<-done
	if strings.Count(logs.String(), "not watched") != 1 {
		t.Fatalf("logs:\n%s", logs.String())
	}
}

func TestFirewallIsSetAtOnceThenKeptAndSaysWhyNot(t *testing.T) {
	var (
		mu       sync.Mutex
		attempts int
		failWith error
	)
	set := func(context.Context, *Private) error {
		mu.Lock()
		defer mu.Unlock()
		attempts++
		return failWith
	}
	fail := func(err error) {
		mu.Lock()
		defer mu.Unlock()
		failWith = err
	}
	count := func() int {
		mu.Lock()
		defer mu.Unlock()
		return attempts
	}
	var logs syncBuffer
	firewall := &Firewall{Set: set, Watch: unwatched, Interval: 5 * time.Millisecond, Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	if ready, _ := firewall.Ready(); ready {
		t.Fatal("ready before any setting")
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	waitFor := func(what string, ok func() bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for !ok() {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
			time.Sleep(time.Millisecond)
		}
	}
	ready := func() bool { ok, _ := firewall.Ready(); return ok }
	waitFor("the first setting", ready)
	// Set again and again: a table removed by hand comes back within one interval.
	waitFor("more settings", func() bool { return count() >= 3 })
	// Without CAP_NET_ADMIN: not ready, with the reason, and said once only.
	fail(fmt.Errorf("set the mesh firewall: %w", syscall.EPERM))
	waitFor("the failure", func() bool { return !ready() })
	failures := count()
	waitFor("more failed attempts", func() bool { return count() >= failures+3 })
	if _, reason := firewall.Ready(); !errors.Is(reason, syscall.EPERM) {
		t.Fatalf("reason %v", reason)
	}
	fail(nil)
	waitFor("the recovery", ready)
	cancel()
	<-done
	text := logs.String()
	if strings.Count(text, "CAP_NET_ADMIN") != 1 || strings.Count(text, "mesh firewall set") != 2 {
		t.Fatalf("logs:\n%s", text)
	}
}

func TestFirewallSetNowReportsEveryOtherFailure(t *testing.T) {
	var logs syncBuffer
	firewall := &Firewall{Set: func(context.Context, *Private) error { return errors.New("no nf_tables") }, Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	for range 2 {
		if firewall.SetNow(t.Context()) {
			t.Fatal("a failed setting reported success")
		}
	}
	if strings.Count(logs.String(), "private network stays down") != 1 {
		t.Fatalf("logs:\n%s", logs.String())
	}
}

// A setting under way ends with the keeper: shutting the agent down never waits for the kernel.
func TestFirewallRunEndsWhileASettingWaits(t *testing.T) {
	started := make(chan struct{})
	firewall := &Firewall{
		Set: func(ctx context.Context, _ *Private) error {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		},
		Watch:    unwatched,
		Interval: time.Hour,
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	<-started
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not end while its setting waited")
	}
	if ready, reason := firewall.Ready(); ready || !errors.Is(reason, context.Canceled) {
		t.Fatalf("ready %v, reason %v", ready, reason)
	}
}

// A setting under way when a newer private part arrives finishes first: the newer part is the last
// one written, never overwritten by the older one.
func TestFirewallSettingsNeverWriteAnOlderPrivatePartLast(t *testing.T) {
	older, newer := &Private{}, &Private{}
	entered, release := make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var written []*Private
	firewall := &Firewall{Set: func(_ context.Context, private *Private) error {
		if private == older {
			close(entered)
			<-release
		}
		mu.Lock()
		written = append(written, private)
		mu.Unlock()
		return nil
	}}
	done := make(chan struct{}, 2)
	go func() { firewall.SetPrivate(t.Context(), older); done <- struct{}{} }()
	<-entered
	go func() { firewall.SetPrivate(t.Context(), newer); done <- struct{}{} }()
	// Give the newer setting time to reach the table while the older one waits.
	time.Sleep(50 * time.Millisecond)
	close(release)
	<-done
	<-done
	mu.Lock()
	defer mu.Unlock()
	if len(written) != 2 || written[1] != newer {
		t.Fatalf("written in this order: %v (older %p, newer %p)", written, older, newer)
	}
}
