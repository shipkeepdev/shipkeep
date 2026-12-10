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
		got, err := resolvers.Servers()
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
	_, err := resolvers.Servers()
	must(t, err)
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.54\n"), 0o600))
	must(t, os.Chtimes(path, stamp, stamp))
	at = at.Add(resolversEvery)
	got, err := resolvers.Servers()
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
	_, err := resolvers.Servers()
	must(t, err)
	warnings := func() int { return strings.Count(logs.String(), "level=WARN") }
	// Commented out, and left so for a hundred looks: one warning, the resolvers kept.
	write("#ameserver 198.51.100.53\n", stamp.Add(time.Second))
	for range 100 {
		at = at.Add(resolversEvery)
		got, err := resolvers.Servers()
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
	if got, _ := resolvers.Servers(); got[0] != netip.MustParseAddrPort("198.51.100.53:53") {
		t.Fatalf("a file fixed in place was not read: %v", got)
	}
	// Gone too: still once for the streak. Back and good: read, and a new streak warns again.
	must(t, os.Remove(path))
	at = at.Add(resolversEvery)
	_, _ = resolvers.Servers()
	write("nameserver 203.0.113.53\n", stamp.Add(2*time.Second))
	at = at.Add(resolversEvery)
	if got, _ := resolvers.Servers(); got[0] != netip.MustParseAddrPort("203.0.113.53:53") {
		t.Fatalf("after it came back: %v", got)
	}
	write("", stamp.Add(3*time.Second))
	at = at.Add(resolversEvery)
	_, _ = resolvers.Servers()
	if warnings() != 3 {
		t.Fatalf("warned %d times over three streaks:\n%s", warnings(), logs.String())
	}
}

// A read that stalls holds back the query that started it, never the others: they get the
// resolvers read last at once.
func TestHostResolversReadOutsideTheirLock(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "resolv.conf")
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.53\n"), 0o600))
	at := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return at }
	advance := func() { mu.Lock(); at = at.Add(resolversEvery); mu.Unlock() }
	resolvers := &HostResolvers{Path: path, now: clock}
	_, err := resolvers.Servers()
	must(t, err)
	// The file becomes a FIFO: opening it blocks until a writer comes.
	must(t, os.Remove(path))
	must(t, syscall.Mkfifo(path, 0o600))
	advance()
	stalled := make(chan []netip.AddrPort)
	go func() {
		got, _ := resolvers.Servers()
		stalled <- got
	}()
	// Wait until that read has started: the next look must not read again.
	deadline := time.Now().Add(5 * time.Second)
	for {
		resolvers.mu.Lock()
		reading := resolvers.reading
		resolvers.mu.Unlock()
		if reading {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the read never started")
		}
		time.Sleep(time.Millisecond)
	}
	advance()
	done := make(chan []netip.AddrPort)
	go func() {
		got, _ := resolvers.Servers()
		done <- got
	}()
	select {
	case got := <-done:
		if len(got) != 1 || got[0] != netip.MustParseAddrPort("192.0.2.53:53") {
			t.Fatalf("during a stalled read: %v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a query waited for another one's read")
	}
	// The writer comes: the stalled read ends with what it wrote.
	writer, err := os.OpenFile(path, os.O_WRONLY, 0)
	must(t, err)
	_, err = writer.WriteString("nameserver 198.51.100.53\n")
	must(t, err)
	must(t, writer.Close())
	select {
	case got := <-stalled:
		if len(got) != 1 || got[0] != netip.MustParseAddrPort("198.51.100.53:53") {
			t.Fatalf("after the stalled read: %v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the stalled read never ended")
	}
}

// While the first read has not ended, a query gets an error, never an empty list of resolvers.
func TestHostResolversSayTheirFirstReadIsUnderWay(t *testing.T) {
	resolvers := &HostResolvers{Path: filepath.Join(t.TempDir(), "resolv.conf"), reading: true}
	if got, err := resolvers.Servers(); err == nil || got != nil {
		t.Fatalf("during the first read: %v, %v", got, err)
	}
}
