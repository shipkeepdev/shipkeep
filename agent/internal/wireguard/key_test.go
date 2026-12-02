package wireguard

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// RFC 7748, section 6.1: Alice's private key and the public key it gives.
const (
	rfcPrivate = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"
	rfcPublic  = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
)

func base64Hex(t *testing.T, value string) string {
	t.Helper()
	raw, err := hex.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func TestLoadOrCreateKeyCreatesOneKeyAndKeepsIt(t *testing.T) {
	dir := t.TempDir()
	created, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(filepath.Join(dir, KeyFile))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 || info.Size() != keyFileBytes {
		t.Fatalf("key file mode %v, size %d", info.Mode().Perm(), info.Size())
	}
	raw, err := base64.StdEncoding.DecodeString(created.Private().Expose())
	if err != nil || len(raw) != 32 || raw[0]&7 != 0 || raw[31]&128 != 0 || raw[31]&64 == 0 {
		t.Fatal("the private key is not a clamped Curve25519 key")
	}
	again, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	if again.PublicKey() != created.PublicKey() || !again.Private().Equal(created.Private()) {
		t.Fatal("a second start changed the node's key")
	}
	if public, err := base64.StdEncoding.DecodeString(created.PublicKey()); err != nil || len(public) != 32 {
		t.Fatal("public key is not 32 bytes in base64")
	}
	if leftovers, _ := filepath.Glob(filepath.Join(dir, ".wireguard-key-*")); len(leftovers) != 0 {
		t.Fatalf("temporary files left: %v", leftovers)
	}
}

func TestLoadOrCreateKeyDerivesThePublicKeyOfCurve25519(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, KeyFile), []byte(base64Hex(t, rfcPrivate)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	key, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	if key.PublicKey() != base64Hex(t, rfcPublic) {
		t.Fatalf("public key %s", key.PublicKey())
	}
}

// A key file that is not exactly one private key is refused and left alone: replacing it would
// change the node's identity in the mesh without anyone deciding it.
func TestLoadOrCreateKeyRefusesAndKeepsAKeyFileItCannotTrust(t *testing.T) {
	valid := base64Hex(t, rfcPrivate)
	for name, write := range map[string]func(path string) error{
		"world readable": func(path string) error { return os.WriteFile(path, []byte(valid+"\n"), 0o644) }, //nolint:gosec // the case under test
		"group readable": func(path string) error { return os.WriteFile(path, []byte(valid+"\n"), 0o640) }, //nolint:gosec // the case under test
		"no newline":     func(path string) error { return os.WriteFile(path, []byte(valid+" "), 0o600) },
		"empty":          func(path string) error { return os.WriteFile(path, nil, 0o600) },
		"oversized":      func(path string) error { return os.WriteFile(path, bytes.Repeat([]byte("A"), 1<<20), 0o600) },
		"two keys":       func(path string) error { return os.WriteFile(path, []byte(valid+"\n"+valid+"\n"), 0o600) },
		"31 bytes": func(path string) error {
			return os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(make([]byte, 31))+"\n"), 0o600)
		},
		"not base64":    func(path string) error { return os.WriteFile(path, []byte(strings.Repeat("!", 44)+"\n"), 0o600) },
		"url alphabet":  func(path string) error { return os.WriteFile(path, []byte(strings.Repeat("_", 43)+"=\n"), 0o600) },
		"non canonical": func(path string) error { return os.WriteFile(path, []byte(valid[:42]+"B=\n"), 0o600) },
		"carriage return": func(path string) error {
			return os.WriteFile(path, []byte(valid[:43]+"\r\n"), 0o600)
		},
		"directory": func(path string) error { return os.Mkdir(path, 0o700) },
		"symbolic link": func(path string) error {
			target := filepath.Join(filepath.Dir(path), "elsewhere")
			if err := os.WriteFile(target, []byte(valid+"\n"), 0o600); err != nil {
				return err
			}
			return os.Symlink(target, path)
		},
		"link outside": func(path string) error { return os.Symlink("/etc/hostname", path) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, KeyFile)
			if err := write(path); err != nil {
				t.Fatal(err)
			}
			before, _ := os.Lstat(path)
			content, _ := os.ReadFile(path)
			key, err := LoadOrCreateKey(dir)
			if err == nil || !key.IsZero() {
				t.Fatal("an untrusted key file was accepted")
			}
			if strings.Contains(err.Error(), valid) {
				t.Fatal("the error shows the key")
			}
			after, _ := os.Lstat(path)
			kept, _ := os.ReadFile(path)
			if before.Mode() != after.Mode() || !bytes.Equal(content, kept) {
				t.Fatal("the refused key file was changed")
			}
		})
	}
}

func TestLoadOrCreateKeyNeedsItsStateDirectory(t *testing.T) {
	if _, err := LoadOrCreateKey(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("a missing state directory was accepted")
	}
	if os.Geteuid() == 0 {
		t.Skip("root writes into a read-only directory")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o500); err != nil { //nolint:gosec // the case under test
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) }) //nolint:gosec // lets the test clean up
	if key, err := LoadOrCreateKey(dir); err == nil || !key.IsZero() {
		t.Fatal("a key was reported although none could be stored")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatal("something was written to a read-only directory")
	}
}

func TestKeyNeverPrintsItsPrivateHalf(t *testing.T) {
	dir := t.TempDir()
	key, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	private := key.Private().Expose()
	var logged bytes.Buffer
	slog.New(slog.NewTextHandler(&logged, nil)).Info("key", "key", key, "private", key.Private())
	encoded, err := json.Marshal(key)
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{fmt.Sprint(key), fmt.Sprintf("%+v", key), fmt.Sprintf("%#v", key), logged.String(), string(encoded)} {
		if strings.Contains(text, private) {
			t.Fatalf("private key printed: %s", text)
		}
	}
	if string(encoded) != `"`+key.PublicKey()+`"` {
		t.Fatalf("JSON %s", encoded)
	}
	if !(Key{}).IsZero() || key.IsZero() {
		t.Fatal("IsZero")
	}
}
