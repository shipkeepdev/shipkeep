package wireguard

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/netip"
	"slices"
	"sync"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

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

// Mesh applies the peer sets of the node's organization to shipkeep0 and holds the newest one, its
// target (ADR 0033). It brings shipkeep0 up only once its firewall table is written and the range
// conflicts with nothing on the server, and takes it down whenever either stops being true. It
// applies the set kept on disk at start, with or without the control plane (ADR 0006), and keeps
// trying to bring its target up until it can.
type Mesh struct {
	StateDir string
	Key      Key
	Firewall *Firewall
	Link     Link
	Logger   *slog.Logger
	// Interval between two checks of Run; zero means 30 seconds.
	Interval time.Duration

	mu sync.Mutex
	// target is the newest set the node accepted, kept on disk, and config its validated form.
	target *agentv1.ConfigurePeers
	config Config
	// live is the version of the set shipkeep0 runs: 0 once it is down, and still the old one
	// while a removal that failed is pending, since that set may still run.
	live        uint64
	up          bool
	downPending bool
	// poolOverlaps says the container pool overlaps a network of the server outside its own block
	// (#654): shipkeep0 then runs the set without the pool, and the private network reports it.
	poolOverlaps bool
	// configured is when shipkeep0 was last given each peer's endpoint by a set: until a later
	// handshake, the endpoint it reports for that peer is the set's, not where it heard from.
	configured map[[32]byte]time.Time
	// clock is time.Now, unless a test sets it.
	clock func() time.Time
}

// PublicKey is the node's public key, which a peer set must never give to a peer.
func (m *Mesh) PublicKey() string { return m.Key.PublicKey() }

// Address is the node's address with its organization's /24, from the set it holds; the zero
// prefix while it holds none. The private network checks its block against it (ADR 0034).
func (m *Mesh) Address() netip.Prefix {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.target == nil {
		return netip.Prefix{}
	}
	return m.config.Address
}

// PoolOverlaps reports whether the container pool overlaps a network of the server, so that
// shipkeep0 runs without it (#654). The private network is then unready on this node.
func (m *Mesh) PoolOverlaps() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.poolOverlaps
}

// Version is the version of the set shipkeep0 runs, 0 when none: what Hello and the state reports
// tell the control plane, which frees a removed node's address on it (#604).
func (m *Mesh) Version() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.live
}

// Apply makes config, the validated form of message, the node's target: kept on disk first, then
// brought to shipkeep0. A set that cannot be kept changes nothing, so the disk and shipkeep0 keep
// the same set. A set that cannot be brought up stays the target, and Run tries it again. A set
// older than the target changes nothing: a late delivery never takes the mesh back. A set at the
// target's version is applied: the same set, which the control plane sends at every connection,
// puts back what was changed underneath, and another one replaces the node's, as a control plane
// restored from a snapshot can issue a version again (ADR 0033).
func (m *Mesh) Apply(ctx context.Context, message *agentv1.ConfigurePeers, config Config) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.target != nil && config.Version < m.config.Version {
		m.log().Info("older peer set ignored", "version", config.Version, "held", m.config.Version)
		return nil
	}
	if err := SavePeers(ctx, m.StateDir, message); err != nil {
		return fmt.Errorf("keep the peer set: %w", err)
	}
	m.hold(message, config)
	return m.bring(ctx)
}

// Restore makes the set the node kept its target, at start, and brings it up. Without one, it
// does nothing. When it cannot bring it up yet, the target stays, and Run tries it again.
func (m *Mesh) Restore(ctx context.Context) error {
	message, config, err := LoadPeers(ctx, m.StateDir, m.Key.PublicKey())
	if errors.Is(err, ErrNoPeers) {
		return nil
	}
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.hold(message, config)
	return m.bring(ctx)
}

// Run checks the mesh until ctx ends: at once, as soon as the kernel reports a change to the
// firewall table, and every 30 seconds. It writes the table again and takes shipkeep0 down when it
// cannot, brings the target back when shipkeep0 is gone or was never up, puts back its address,
// forwarding and pool route when they went, takes it down when the range came to overlap a network
// of the server, and tries again a removal that failed.
func (m *Mesh) Run(ctx context.Context) {
	m.Firewall.keep(ctx, m.Interval, m.check)
}

func (m *Mesh) check(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.Firewall.SetNow(ctx) {
		if m.up || m.downPending {
			m.down(ctx)
		}
		return
	}
	if m.downPending {
		if m.down(ctx); m.downPending {
			return
		}
	}
	if m.target == nil {
		return
	}
	if m.up {
		present, err := m.Link.Present(ctx)
		if err == nil && present {
			// A network the server gained since may overlap the range or the container pool.
			conflict, poolOverlaps, err := m.conflicts(ctx, m.config)
			if err != nil {
				return
			}
			if conflict {
				m.log().Warn("private network taken down: its range overlaps a network of this server", "range", m.config.Address.Masked().String())
				m.down(ctx)
				return
			}
			// The pool came to overlap a network of the server, or no longer does: the set runs
			// again, without the pool or with it (#654).
			if poolOverlaps != m.poolOverlaps {
				if err := m.bring(ctx); err != nil {
					m.log().Warn("private network not brought back", "error", err)
				}
				return
			}
			// shipkeep0 may stay while its address, its forwarding or the pool route went: a link
			// set down and up loses the route, and the pool's traffic would then follow the
			// server's other routes, outside the tunnel. Up puts them back, and changes nothing
			// when they are there.
			running := m.running()
			if err := m.Link.Up(ctx, running.Address, running.ContainerPool); err != nil {
				m.log().Warn("private network taken down: its address or its routes could not be put back", "error", err)
				m.down(ctx)
			}
			return
		}
		m.up, m.live = false, 0
	}
	if err := m.bring(ctx); err != nil {
		m.log().Warn("private network not brought back", "error", err)
		return
	}
	m.log().Info("private network brought back", "interface", Interface, "version", m.config.Version)
}

// bring applies the target to shipkeep0, firewall first; on any failure shipkeep0 goes down. The
// caller holds mu.
func (m *Mesh) bring(ctx context.Context) error {
	if m.Key.IsZero() {
		return errNoKey
	}
	if !m.Firewall.SetNow(ctx) {
		m.down(ctx)
		return ErrFirewall
	}
	conflict, poolOverlaps, err := m.conflicts(ctx, m.config)
	if err == nil && conflict {
		err = ErrConflict
	}
	if err == nil && poolOverlaps != m.poolOverlaps {
		if poolOverlaps {
			m.log().Warn("container pool left out of the private network: it overlaps a network of this server", "pool", m.config.ContainerPool.String())
		} else if m.config.ContainerPool.IsValid() {
			m.log().Info("container pool back in the private network", "pool", m.config.ContainerPool.String())
		}
		m.poolOverlaps = poolOverlaps
	}
	config := m.running()
	if err == nil {
		err = m.Link.Up(ctx, config.Address, config.ContainerPool)
	}
	if err == nil {
		err = m.Link.Configure(ctx, m.Key, config.ListenPort, config.Peers)
	}
	if err != nil {
		m.down(ctx)
		return err
	}
	m.up, m.live = true, config.Version
	at := m.now()
	m.configured = make(map[[32]byte]time.Time, len(config.Peers))
	for _, peer := range config.Peers {
		if peer.Endpoint.IsValid() {
			m.configured[peer.PublicKey] = at
		}
	}
	return nil
}

// conflicts reports whether a network of the server overlaps the organization's range, which
// keeps shipkeep0 down (ADR 0033), and whether, with a container pool, one overlaps the pool
// outside the server's own block, which leaves the pool out (ADR 0034, #654).
func (m *Mesh) conflicts(ctx context.Context, config Config) (bool, bool, error) {
	conflict, err := m.Link.Conflicts(ctx, config.Address.Masked(), netip.Prefix{})
	if err != nil || conflict || !config.ContainerPool.IsValid() {
		return conflict, false, err
	}
	poolOverlaps, err := m.Link.Conflicts(ctx, config.ContainerPool, config.Block())
	return false, poolOverlaps, err
}

// running is the set shipkeep0 runs: the target, without the container pool while the pool
// overlaps a network of the server, as if the set had none: one allowed IP per peer, no route for
// the pool and no forwarding (#654). The caller holds mu.
func (m *Mesh) running() Config {
	if !m.poolOverlaps {
		return m.config
	}
	config := m.config
	config.ContainerPool = netip.Prefix{}
	config.Peers = make([]Peer, len(m.config.Peers))
	for i, peer := range m.config.Peers {
		peer.Block = netip.Prefix{}
		config.Peers[i] = peer
	}
	return config
}

func (m *Mesh) now() time.Time {
	if m.clock != nil {
		return m.clock()
	}
	return time.Now()
}

// down removes shipkeep0. A removal that fails stays pending, and every check tries it again, the
// ones whose firewall write fails included; until it succeeds, the set that may still run is the
// one reported. An interface of that name that is not WireGuard is not the mesh's to remove. The
// caller holds mu.
func (m *Mesh) down(ctx context.Context) {
	m.up = false
	if err := m.Link.Down(ctx); err != nil && !errors.Is(err, errNotWireGuard) {
		m.downPending = true
		m.log().Error("private network interface not removed; tried again at the next check", "error", err)
		return
	}
	// No set runs: whether its pool overlapped says nothing any more, and the next bring finds out
	// again. A range conflict that took the mesh down is not reported as the pool's.
	m.downPending, m.live, m.poolOverlaps = false, 0, false
}

// seenWithin is how recent a handshake must be for its endpoint to be reported: WireGuard
// handshakes again every two minutes while packets flow, and the keepalive keeps them flowing.
const seenWithin = 3 * time.Minute

// Seen is, for each peer whose latest handshake is less than three minutes old, the address of
// its latest authenticated packet, for the control plane's endpoint discovery (ADR 0033). A peer
// whose endpoint a set gave since that handshake is left out: the kernel reports the given
// endpoint until the peer is heard from again. Nothing when the mesh is down or cannot be read.
func (m *Mesh) Seen(ctx context.Context, now time.Time) []Seen {
	m.mu.Lock()
	up := m.up
	configured := maps.Clone(m.configured)
	m.mu.Unlock()
	if !up {
		return nil
	}
	all, err := m.Link.Seen(ctx)
	if err != nil {
		m.log().Warn("peers of the private network not read", "error", err)
		return nil
	}
	recent := make([]Seen, 0, len(all))
	for _, peer := range all {
		if given, ok := configured[peer.PublicKey]; ok && !peer.LastHandshake.After(given) {
			continue
		}
		if peer.Endpoint.IsValid() && !peer.LastHandshake.IsZero() && now.Sub(peer.LastHandshake) <= seenWithin && len(recent) < MaxPeers {
			recent = append(recent, peer)
		}
	}
	return recent
}

// SeenReport is seen as a state report carries it, within budget bytes: the room the containers
// leave, which are never cut. The peers heard from last come first when not all of them fit.
func SeenReport(seen []Seen, budget int) []*agentv1.WireGuardPeerSeen {
	byLatest := slices.Clone(seen)
	slices.SortStableFunc(byLatest, func(a, b Seen) int { return b.LastHandshake.Compare(a.LastHandshake) })
	report := make([]*agentv1.WireGuardPeerSeen, 0, len(byLatest))
	for _, peer := range byLatest {
		entry := &agentv1.WireGuardPeerSeen{
			PublicKey:     base64.StdEncoding.EncodeToString(peer.PublicKey[:]),
			Endpoint:      peer.Endpoint.String(),
			LastHandshake: timestamppb.New(peer.LastHandshake),
		}
		// The field's tag, the entry's length, then the entry itself.
		size := protowire.SizeTag(wireguardPeersField) + protowire.SizeBytes(proto.Size(entry))
		if size > budget {
			break
		}
		budget -= size
		report = append(report, entry)
	}
	return report
}

// wireguardPeersField is the number of StateReport.wireguard_peers, read from the generated code.
var wireguardPeersField = (&agentv1.StateReport{}).ProtoReflect().Descriptor().Fields().ByName("wireguard_peers").Number()

func (m *Mesh) hold(message *agentv1.ConfigurePeers, config Config) {
	m.target = proto.CloneOf(message)
	m.config = config
}

func (m *Mesh) log() *slog.Logger {
	if m.Logger == nil {
		return slog.New(slog.DiscardHandler)
	}
	return m.Logger
}
