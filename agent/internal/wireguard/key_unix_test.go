//go:build unix

package wireguard

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A strict umask takes the owner's write bit from a new file: the key file is still 0600, so the
// next start loads it instead of refusing it. Not parallel: the umask belongs to the process.
func TestKeyFileIsCreated0600UnderAStrictUmask(t *testing.T) {
	dir := t.TempDir()
	previous := syscall.Umask(0o277)
	t.Cleanup(func() { syscall.Umask(previous) })
	created, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, KeyFile))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode %o", info.Mode().Perm())
	}
	loaded, err := LoadOrCreateKey(dir)
	if err != nil || loaded.PublicKey() != created.PublicKey() {
		t.Fatalf("the key did not load again: %v", err)
	}
}

// The kept peer set goes through the same writer: under a strict umask it is 0600 too, and the
// next start brings the mesh back from it.
func TestPeerCacheIsWritten0600UnderAStrictUmask(t *testing.T) {
	dir := t.TempDir()
	previous := syscall.Umask(0o277)
	t.Cleanup(func() { syscall.Umask(previous) })
	if err := SavePeers(t.Context(), dir, validPeers()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadPeers(t.Context(), dir, ownKey); err != nil {
		t.Fatalf("the kept set did not load again: %v", err)
	}
}
