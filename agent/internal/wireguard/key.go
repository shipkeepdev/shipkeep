// Package wireguard is the agent's side of its organization's WireGuard mesh (ADR 0033).
package wireguard

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// KeyFile holds the node's private key in its state directory, as `wg genkey` writes one: 32 bytes
// in base64 and a newline. Only the agent's account reads it; the key never leaves the server.
const KeyFile = "wireguard.key"

// keyFileBytes is the size of a key file: 44 characters of base64 and a newline.
const keyFileBytes = 45

// Key is the node's WireGuard key pair. It prints as its public half alone, wherever it goes: fmt
// cannot reach the redaction of an unexported field, so Key redacts for itself.
type Key struct {
	private secret.String
	public  string
}

// String names the key by its public half.
func (k Key) String() string { return "wireguard.Key(" + k.public + ")" }

// Format is String for every verb, %#v included.
func (k Key) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, k.String()) }

// LogValue is String, for slog.
func (k Key) LogValue() slog.Value { return slog.StringValue(k.String()) }

// MarshalJSON is the public half, as a JSON string.
func (k Key) MarshalJSON() ([]byte, error) {
	data, err := json.Marshal(k.public)
	if err != nil {
		return nil, fmt.Errorf("encode WireGuard public key: %w", err)
	}
	return data, nil
}

// PublicKey is the public half in base64, as the control plane and the peers know it.
func (k Key) PublicKey() string { return k.public }

// Private is the private half, for the interface alone: call it only at the point of use.
func (k Key) Private() secret.String { return k.private }

// IsZero reports a key that was never loaded.
func (k Key) IsZero() bool { return k.public == "" }

// LoadOrCreateKey reads the node's key from dir, or creates one there when there is none: at
// enrollment, or at the first start of a server enrolled before the mesh existed.
//
// A key file that is a link, is readable by anyone but its owner, or does not hold exactly one key
// is refused and left as it is: replacing it would silently change the node's identity in the mesh.
// Removing it by hand, then restarting the agent, gives the node a new key.
func LoadOrCreateKey(dir string) (Key, error) {
	data, err := statefile.Read(dir, KeyFile, keyFileBytes)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return createKey(dir)
	case err != nil:
		return Key{}, fmt.Errorf("WireGuard key: %w", err)
	}
	text, ok := strings.CutSuffix(string(data), "\n")
	if !ok || len(data) != keyFileBytes {
		return Key{}, errors.New("WireGuard key file holds no key")
	}
	return parsePrivateKey(text)
}

// parsePrivateKey reads a private key in canonical base64 and derives its public half.
func parsePrivateKey(text string) (Key, error) {
	raw, err := base64.StdEncoding.Strict().DecodeString(text)
	if err != nil || len(raw) != 32 || base64.StdEncoding.EncodeToString(raw) != text {
		return Key{}, errors.New("WireGuard key file holds no key")
	}
	private, err := ecdh.X25519().NewPrivateKey(raw)
	if err != nil {
		return Key{}, errors.New("WireGuard key file holds no key")
	}
	return Key{private: secret.NewString(text), public: base64.StdEncoding.EncodeToString(private.PublicKey().Bytes())}, nil
}

// createKey generates a key and stores it whole before it takes the key file's name.
func createKey(dir string) (Key, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return Key{}, fmt.Errorf("generate WireGuard key: %w", err)
	}
	// Clamped as Curve25519 requires, the way `wg genkey` writes it.
	raw[0] &= 248
	raw[31] = raw[31]&127 | 64
	text := base64.StdEncoding.EncodeToString(raw)
	key, err := parsePrivateKey(text)
	if err != nil {
		return Key{}, err
	}
	if err := statefile.Write(dir, KeyFile, []byte(text+"\n")); err != nil {
		return Key{}, fmt.Errorf("WireGuard key: %w", err)
	}
	return key, nil
}
