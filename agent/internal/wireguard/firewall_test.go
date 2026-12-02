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

func TestFirewallIsSetAtOnceThenKeptAndSaysWhyNot(t *testing.T) {
	var (
		mu       sync.Mutex
		attempts int
		failWith error
	)
	set := func() error {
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
	firewall := &Firewall{Set: set, Interval: 5 * time.Millisecond, Logger: slog.New(slog.NewTextHandler(&logs, nil))}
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
	firewall := &Firewall{Set: func() error { return errors.New("no nf_tables") }, Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	for range 2 {
		if firewall.SetNow() {
			t.Fatal("a failed setting reported success")
		}
	}
	if strings.Count(logs.String(), "private network stays down") != 1 {
		t.Fatalf("logs:\n%s", logs.String())
	}
}
