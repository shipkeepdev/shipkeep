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

// An unchanged file is not read again: its stamp says so.
func TestHostResolversReadAnUnchangedFileOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	stamp := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.53\n"), 0o600))
	must(t, os.Chtimes(path, stamp, stamp))
	at := stamp
	resolvers := &HostResolvers{Path: path, now: func() time.Time { return at }}
	first, err := resolvers.Servers()
	must(t, err)
	// Same size, same time, same file, other bytes: an unchanged stamp is not read again.
	must(t, os.WriteFile(path, []byte("nameserver 192.0.2.54\n"), 0o600))
	must(t, os.Chtimes(path, stamp, stamp))
	at = at.Add(resolversEvery)
	second, err := resolvers.Servers()
	must(t, err)
	if !slices.Equal(first, second) || second[0] != netip.MustParseAddrPort("192.0.2.53:53") {
		t.Fatalf("read again: %v then %v", first, second)
	}
}

// A file that stays bad is neither read again while unchanged nor warned about more than once:
// the forwarder keeps the last resolvers and the log says it once per failure streak.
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
	// Same file, time and size, now valid: not read again while its stamp says it is the bad file.
	write("nameserver 198.51.100.53\n", stamp.Add(time.Second))
	at = at.Add(resolversEvery)
	if got, _ := resolvers.Servers(); got[0] != netip.MustParseAddrPort("192.0.2.53:53") {
		t.Fatalf("an unchanged bad file was read again: %v", got)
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
	if warnings() != 2 {
		t.Fatalf("warned %d times over two streaks:\n%s", warnings(), logs.String())
	}
}
