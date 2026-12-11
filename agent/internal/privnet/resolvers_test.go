package privnet

import (
	"bytes"
	"context"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// A resolv.conf rewritten after start, or missing at first, reaches the forwarder at the next look
// once a few seconds passed; one briefly missing or empty leaves the last resolvers.
func TestHostResolversFollowTheirResolvConf(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	at := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	resolvers := &HostResolvers{Path: path, now: func() time.Time { return at }}
	write := func(text string, stamp time.Time) {
		t.Helper()
		must(t, os.WriteFile(path, []byte(text), 0o600))
		must(t, os.Chtimes(path, stamp, stamp))
	}
	servers := func() []string {
		t.Helper()
		got, err := resolvers.Servers(t.Context())
		if err != nil {
			return []string{"error"}
		}
		out := make([]string, 0, len(got))
		for _, server := range got {
			out = append(out, server.String())
		}
		return out
	}

	// Missing at first: no resolver, and forwarding fails rather than sending anywhere.
	if got := servers(); !slices.Equal(got, []string{"error"}) {
		t.Fatalf("without a file: %v", got)
	}
	if _, err := resolvers.Forward(context.Background(), make([]byte, 12), false); err == nil {
		t.Fatal("forwarded without a resolver")
	}
	// Written: read at the next look, not before a few seconds passed.
	write("nameserver 192.0.2.53\n", at)
	if got := servers(); !slices.Equal(got, []string{"error"}) {
		t.Fatalf("looked again too soon: %v", got)
	}
	at = at.Add(resolversEvery)
	if got := servers(); !slices.Equal(got, []string{"192.0.2.53:53"}) {
		t.Fatalf("after it was written: %v", got)
	}
	// Rewritten: the new resolvers, at the next look.
	write("nameserver 198.51.100.53\nnameserver 192.0.2.53\n", at.Add(time.Second))
	at = at.Add(resolversEvery)
	if got := servers(); !slices.Equal(got, []string{"198.51.100.53:53", "192.0.2.53:53"}) {
		t.Fatalf("after a rewrite: %v", got)
	}
	// Emptied, then gone, as during a rewrite: the last resolvers stay.
	write("# being rewritten\n", at.Add(time.Second))
	at = at.Add(resolversEvery)
	if got := servers(); !slices.Equal(got, []string{"198.51.100.53:53", "192.0.2.53:53"}) {
		t.Fatalf("with an empty file: %v", got)
	}
	must(t, os.Remove(path))
	at = at.Add(resolversEvery)
	if got := servers(); !slices.Equal(got, []string{"198.51.100.53:53", "192.0.2.53:53"}) {
		t.Fatalf("without the file: %v", got)
	}
	// Back, with another resolver.
	write("nameserver 203.0.113.53\n", at.Add(time.Second))
	at = at.Add(resolversEvery)
	if got := servers(); !slices.Equal(got, []string{"203.0.113.53:53"}) {
		t.Fatalf("after it came back: %v", got)
	}
}

// A rewrite that keeps the stamp, the same size within the file system's time granularity, is
// read at the next look: nothing trusts the stamp.
func TestHostResolversReadARewriteThatKeepsItsStamp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	stamp := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.53\n"), 0o600))
	must(t, os.Chtimes(path, stamp, stamp))
	at := stamp
	resolvers := &HostResolvers{Path: path, now: func() time.Time { return at }}
	_, err := resolvers.Servers(t.Context())
	must(t, err)
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.54\n"), 0o600))
	must(t, os.Chtimes(path, stamp, stamp))
	at = at.Add(resolversEvery)
	got, err := resolvers.Servers(t.Context())
	must(t, err)
	if len(got) != 1 || got[0] != netip.MustParseAddrPort("192.0.2.54:53") {
		t.Fatalf("a rewrite that kept its stamp was not read: %v", got)
	}
}

// A file that stays bad is read at each look but warned about once: the forwarder keeps the last
// resolvers, and the log says it once per failure streak.
func TestHostResolversWarnOnceWhileTheirFileStaysBad(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	stamp := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	write := func(text string, at time.Time) {
		t.Helper()
		must(t, os.WriteFile(path, []byte(text), 0o600))
		must(t, os.Chtimes(path, at, at))
	}
	var logs bytes.Buffer
	at := stamp
	resolvers := &HostResolvers{Path: path, now: func() time.Time { return at }, Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	write("nameserver 192.0.2.53\n", stamp)
	_, err := resolvers.Servers(t.Context())
	must(t, err)
	warnings := func() int { return strings.Count(logs.String(), "level=WARN") }
	// Commented out, and left so for a hundred looks: one warning, the resolvers kept.
	write("#ameserver 198.51.100.53\n", stamp.Add(time.Second))
	for range 100 {
		at = at.Add(resolversEvery)
		got, err := resolvers.Servers(t.Context())
		must(t, err)
		if len(got) != 1 || got[0] != netip.MustParseAddrPort("192.0.2.53:53") {
			t.Fatalf("lost the resolvers: %v", got)
		}
	}
	if warnings() != 1 {
		t.Fatalf("warned %d times, not once:\n%s", warnings(), logs.String())
	}
	// Fixed in place, same time and size: read at the next look, which ends the streak.
	write("nameserver 198.51.100.53\n", stamp.Add(time.Second))
	at = at.Add(resolversEvery)
	if got, _ := resolvers.Servers(t.Context()); got[0] != netip.MustParseAddrPort("198.51.100.53:53") {
		t.Fatalf("a file fixed in place was not read: %v", got)
	}
	// Gone too: still once for the streak. Back and good: read, and a new streak warns again.
	must(t, os.Remove(path))
	at = at.Add(resolversEvery)
	_, _ = resolvers.Servers(t.Context())
	write("nameserver 203.0.113.53\n", stamp.Add(2*time.Second))
	at = at.Add(resolversEvery)
	if got, _ := resolvers.Servers(t.Context()); got[0] != netip.MustParseAddrPort("203.0.113.53:53") {
		t.Fatalf("after it came back: %v", got)
	}
	write("", stamp.Add(3*time.Second))
	at = at.Add(resolversEvery)
	_, _ = resolvers.Servers(t.Context())
	if warnings() != 3 {
		t.Fatalf("warned %d times over three streaks:\n%s", warnings(), logs.String())
	}
}

// A read that stalls holds back the query that started it only as long as its context allows, and
// the others not at all: they get the resolvers read last at once, and the log says once that the
// read does not end.
func TestHostResolversDoNotWaitForAStalledRead(t *testing.T) {
	at := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return at }
	advance := func(by time.Duration) { mu.Lock(); at = at.Add(by); mu.Unlock() }
	release := make(chan struct{})
	var reads atomic.Int32
	var logs syncBuffer
	resolvers := &HostResolvers{Path: "resolv.conf", now: clock, Logger: slog.New(slog.NewTextHandler(&logs, nil)), read: func(string) ([]netip.AddrPort, error) {
		if reads.Add(1) == 1 {
			return []netip.AddrPort{netip.MustParseAddrPort("192.0.2.53:53")}, nil
		}
		<-release
		return []netip.AddrPort{netip.MustParseAddrPort("198.51.100.53:53")}, nil
	}}
	t.Cleanup(func() { close(release) })
	first, err := resolvers.Servers(t.Context())
	must(t, err)
	// The next read stalls: its query waits until its own deadline, then gets the last resolvers.
	advance(resolversEvery)
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	got, err := resolvers.Servers(ctx)
	must(t, err)
	if !slices.Equal(got, first) {
		t.Fatalf("while its read stalls: %v", got)
	}
	// Another query, with all the time in the world, does not wait at all, and starts no second
	// read.
	advance(resolversEvery)
	answered := make(chan []netip.AddrPort, 1)
	go func() {
		got, _ := resolvers.Servers(t.Context())
		answered <- got
	}()
	select {
	case got := <-answered:
		if !slices.Equal(got, first) {
			t.Fatalf("beside a stalled read: %v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("a query waited for another one's read")
	}
	quick, stop := context.WithTimeout(t.Context(), time.Nanosecond)
	defer stop()
	<-quick.Done()
	if reads.Load() != 2 {
		t.Fatalf("%d reads, not one at a time", reads.Load())
	}
	// Past 10 s the log says so, once.
	advance(resolversStall)
	_, _ = resolvers.Servers(quick)
	_, _ = resolvers.Servers(quick)
	if n := strings.Count(logs.String(), "has not been read after"); n != 1 {
		t.Fatalf("said %d times that the read does not end:\n%s", n, logs.String())
	}
}

// While the first read has not ended, a query whose context ends gets an error, never an empty
// list of resolvers.
func TestHostResolversSayTheirFirstReadIsUnderWay(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	resolvers := &HostResolvers{Path: "resolv.conf", read: func(string) ([]netip.AddrPort, error) {
		<-release
		return nil, nil
	}}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if got, err := resolvers.Servers(ctx); err == nil || got != nil {
		t.Fatalf("during the first read: %v, %v", got, err)
	}
}

// A FIFO, a device or any file that is not regular is refused at once, never waited on, even one
// that would give name servers.
func TestReadResolversRefusesWhatIsNotARegularFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	must(t, syscall.Mkfifo(path, 0o600))
	// Lines waiting in the pipe: read, they would give a name server.
	pipe, err := os.OpenFile(path, os.O_RDWR, 0)
	must(t, err)
	t.Cleanup(func() { _ = pipe.Close() })
	_, err = pipe.WriteString("nameserver 192.0.2.53\n")
	must(t, err)
	done := make(chan error, 1)
	go func() {
		_, err := ReadResolvers(path)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("read a FIFO")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("waited on a FIFO")
	}
}

// A FIFO that nothing writes to is refused at once: opening it for reading would otherwise wait
// for a writer that never comes.
func TestReadResolversDoNotWaitForAWriter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	must(t, syscall.Mkfifo(path, 0o600))
	done := make(chan error, 1)
	go func() {
		_, err := ReadResolvers(path)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("read a FIFO")
		}
	case <-time.After(5 * time.Second):
		// Let the blocked open end, so the test leaves no goroutine behind.
		if writer, err := os.OpenFile(path, os.O_WRONLY, 0); err == nil {
			_ = writer.Close()
		}
		t.Fatal("waited for a writer on a FIFO")
	}
}

// A forwarded query stays within its budget, a wait for the resolvers' read included.
func TestHostResolversForwardWithinTheirBudget(t *testing.T) {
	at := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	resolvers := &HostResolvers{
		Path:      "resolv.conf",
		Upstreams: Upstreams{Budget: 50 * time.Millisecond},
		now:       func() time.Time { return at },
		read: func(string) ([]netip.AddrPort, error) {
			<-release
			return nil, nil
		},
	}
	began := time.Now()
	if _, err := resolvers.Forward(context.Background(), make([]byte, 12), false); err == nil {
		t.Fatal("forwarded without a resolver")
	}
	if took := time.Since(began); took > time.Second {
		t.Fatalf("a query waited %s for a read, past its budget", took)
	}
}
