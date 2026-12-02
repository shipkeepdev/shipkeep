package wireguard

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

var (
	// ErrFirewall says the mesh's firewall table could not be written, so shipkeep0 stays down (#604).
	ErrFirewall = errors.New("the private network's firewall could not be set")
	// ErrConflict says the organization's range overlaps a network the server already has.
	ErrConflict = errors.New("the private network's range overlaps a network of this server")
	// errNoKey says the node has no key, so no place in the mesh.
	errNoKey = errors.New("the node has no WireGuard key")
)

// Mesh applies the peer sets of the node's organization to shipkeep0 and holds the last one
// (ADR 0033). It brings shipkeep0 up only once its firewall table is written and the range
// conflicts with nothing on the server, and takes it down whenever either stops being true. It
// applies the set kept on disk at start, with or without the control plane (ADR 0006).
type Mesh struct {
	StateDir string
	Key      Key
	Firewall *Firewall
	Link     Link
	Logger   *slog.Logger
	// Interval between two checks of Run; zero means 30 seconds.
	Interval time.Duration

	mu      sync.Mutex
	held    *agentv1.ConfigurePeers
	config  Config
	version uint64
	up      bool
}

// PublicKey is the node's public key, which a peer set must never give to a peer.
func (m *Mesh) PublicKey() string { return m.Key.PublicKey() }

// Version is the version of the set the node applied, 0 when none: what Hello and the state
// reports tell the control plane.
func (m *Mesh) Version() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.version
}

// Apply brings shipkeep0 to config, the validated form of message, and keeps message on disk. A
// set older than the one the node holds changes nothing: a late delivery never takes the mesh back.
func (m *Mesh) Apply(_ context.Context, message *agentv1.ConfigurePeers, config Config) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if config.Version < m.version {
		m.log().Info("older peer set ignored", "version", config.Version, "held", m.version)
		return nil
	}
	if err := m.bring(config); err != nil {
		return err
	}
	if err := SavePeers(m.StateDir, message); err != nil {
		return fmt.Errorf("keep the peer set: %w", err)
	}
	m.hold(message, config)
	return nil
}

// Restore applies the set the node kept, at start. Without one, it does nothing.
func (m *Mesh) Restore() error {
	message, config, err := LoadPeers(m.StateDir, m.Key.PublicKey())
	if errors.Is(err, ErrNoPeers) {
		return nil
	}
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.bring(config); err != nil {
		return err
	}
	m.hold(message, config)
	return nil
}

// Run checks the mesh until ctx ends, every 30 seconds: it writes the firewall table again and
// takes shipkeep0 down when it cannot, and brings the held set back when shipkeep0 is gone.
func (m *Mesh) Run(ctx context.Context) {
	interval := m.Interval
	if interval <= 0 {
		interval = firewallInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		m.check()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (m *Mesh) check() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.Firewall.SetNow() {
		if m.up {
			m.down()
		}
		return
	}
	if m.held == nil {
		return
	}
	if m.up {
		present, err := m.Link.Present()
		if err == nil && present {
			return
		}
		m.up = false
	}
	if err := m.bring(m.config); err != nil {
		m.log().Warn("private network not brought back", "error", err)
		return
	}
	m.log().Info("private network brought back", "interface", Interface, "version", m.config.Version)
}

// bring applies config to shipkeep0, firewall first; on any failure shipkeep0 goes down. The
// caller holds mu.
func (m *Mesh) bring(config Config) error {
	if m.Key.IsZero() {
		return errNoKey
	}
	if !m.Firewall.SetNow() {
		m.down()
		return ErrFirewall
	}
	conflict, err := m.Link.Conflicts(config.Address.Masked())
	if err == nil && conflict {
		err = ErrConflict
	}
	if err == nil {
		err = m.Link.Up(config.Address)
	}
	if err == nil {
		err = m.Link.Configure(m.Key, config.ListenPort, config.Peers)
	}
	if err != nil {
		m.down()
		return err
	}
	m.up = true
	return nil
}

// down removes shipkeep0, logging a failure: nothing better can be done about it here.
func (m *Mesh) down() {
	m.up = false
	if err := m.Link.Down(); err != nil {
		m.log().Error("private network interface not removed", "error", err)
	}
}

func (m *Mesh) hold(message *agentv1.ConfigurePeers, config Config) {
	m.held = proto.CloneOf(message)
	m.config = config
	m.version = config.Version
}

func (m *Mesh) log() *slog.Logger {
	if m.Logger == nil {
		return slog.New(slog.DiscardHandler)
	}
	return m.Logger
}
