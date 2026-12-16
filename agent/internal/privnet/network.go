package privnet

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Mesh is the part of the WireGuard mesh the private network reads: the node's address with its
// organization's /24, the zero prefix while it has none, and whether it runs without the
// container pool because the pool overlaps a network of the server (#654).
type Mesh interface {
	Address() netip.Prefix
	PoolOverlaps() bool
}

// Network applies the node's private network set (ADR 0034): it keeps it on disk, gives the mesh
// table its part and the DNS its names, and never goes back to an older set. It applies the set
// kept on disk at start, with or without the control plane (ADR 0006).
type Network struct {
	StateDir string
	// Firewall is the mesh's own: one table holds both parts.
	Firewall *wireguard.Firewall
	Mesh     Mesh
	Answerer *Answerer
	Server   *Server
	Logger   *slog.Logger
	// StatusPath and DockerConfig are read by Ready; empty means /proc/self/status and
	// /etc/docker/daemon.json.
	StatusPath   string
	DockerConfig string
	// Overlaps reports whether an address or a route of the server, shipkeep0's left out,
	// overlaps prefix; nil means the kernel's, through the mesh's link.
	Overlaps func(ctx context.Context, prefix netip.Prefix) (bool, error)

	mu sync.Mutex
	// held is the newest set the node accepted, kept on disk; version is the newest the firewall
	// holds, 0 until one.
	held    *Config
	version uint64
}

// Version is the version of the set the node applied, 0 when none: what Hello and the state
// reports tell the control plane.
func (n *Network) Version() uint64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.version
}

// Validate checks message against ADR 0034 and the node's own WireGuard address.
func (n *Network) Validate(message *agentv1.ConfigurePrivateNetwork) (Config, error) {
	return Validate(message, n.meshAddress())
}

// Docker's accept mark (ADR 0034), as the server installer writes it in daemon.json.
const acceptMark = "0x1000000/0x1000000"

// capNetBindService is the bit of CAP_NET_BIND_SERVICE in a capability set.
const capNetBindService = 10

var (
	errNotInSet       = errors.New("the private network set does not name this network yet: the control plane sends it first")
	errNoBindService  = errors.New("the agent lacks CAP_NET_BIND_SERVICE for the internal DNS; run the server installer with --migrate yes")
	errNoAcceptMark   = errors.New("docker's daemon.json does not set bridge-accept-fwmark to " + acceptMark + "; run the server installer with --migrate yes")
	errFirewallNotSet = errors.New("the private network's firewall is not set")
	errPoolOverlaps   = errors.New("the container pool overlaps a network of this server; the control plane must use another pool, or none")
	errSubnetTaken    = errors.New("a network of the server overlaps this routed network's subnet")
)

// Ready says why the node cannot serve the routed network named network on subnet yet, nil when
// it can.
func (n *Network) Ready(_ context.Context, network string, subnet netip.Prefix) error {
	if !n.Named(network, subnet) {
		return errNotInSet
	}
	return n.capable()
}

// Named reports whether the set the node holds names the routed network network on subnet.
func (n *Network) Named(network string, subnet netip.Prefix) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.held == nil {
		return false
	}
	for _, environment := range n.held.Environments {
		if environment.Network == network && environment.Subnet == subnet {
			return true
		}
	}
	return false
}

// Free says why subnet cannot become a bridge, nil when it can: an address or a route of the
// server overlaps it. It runs right before a routed network is created, never on one that exists,
// whose bridge holds the subnet. The mesh checks the pool outside the node's block; this checks
// the block's subnet that is about to become a bridge.
func (n *Network) Free(ctx context.Context, subnet netip.Prefix) error {
	overlaps := n.Overlaps
	if overlaps == nil {
		overlaps = func(ctx context.Context, prefix netip.Prefix) (bool, error) {
			return wireguard.NetlinkLink{}.Conflicts(ctx, prefix, netip.Prefix{})
		}
	}
	taken, err := overlaps(ctx, subnet)
	if err != nil {
		return fmt.Errorf("read the server's networks: %w", err)
	}
	if taken {
		return errSubnetTaken
	}
	return nil
}

// Unready says why the node cannot serve a routed network yet, empty when it can: what Hello and
// the state reports tell the control plane, which places routed networks only on nodes that can.
// The text is the agent's own, never a value from the node.
func (n *Network) Unready() string {
	if err := n.capable(); err != nil {
		return err.Error()
	}
	return ""
}

// capable checks what every routed network needs: the firewall, the DNS's capability and
// Docker's accept mark.
func (n *Network) capable() error {
	if ready, _ := n.Firewall.Ready(); !ready {
		return errFirewallNotSet
	}
	if n.Mesh != nil && n.Mesh.PoolOverlaps() {
		return errPoolOverlaps
	}
	status := n.StatusPath
	if status == "" {
		status = "/proc/self/status"
	}
	if !hasCapability(status, capNetBindService) {
		return errNoBindService
	}
	config := n.DockerConfig
	if config == "" {
		config = "/etc/docker/daemon.json"
	}
	if !dockerAcceptsMark(config) {
		return errNoAcceptMark
	}
	return nil
}

// NetworkCreated wakes the DNS for a gateway that now exists.
func (n *Network) NetworkCreated() { n.Server.Sync() }

// hasCapability reads the effective capabilities of a process status file.
func hasCapability(path string, bit uint) bool {
	data, err := os.ReadFile(path) //nolint:gosec // the agent's own status file
	if err != nil {
		return false
	}
	for line := range strings.Lines(string(data)) {
		value, ok := strings.CutPrefix(line, "CapEff:")
		if !ok {
			continue
		}
		set, err := strconv.ParseUint(strings.TrimSpace(value), 16, 64)
		return err == nil && set&(1<<bit) != 0
	}
	return false
}

// dockerAcceptsMark reports whether Docker's daemon.json sets the accept mark.
func dockerAcceptsMark(path string) bool {
	data, err := os.ReadFile(path) //nolint:gosec // Docker's configuration, readable by everyone
	return err == nil && acceptsMark(data)
}

// Apply makes config, the validated form of message, the node's set: kept on disk first, then
// given to the firewall and the DNS. A set older than the one held changes nothing; the same
// version is applied again, which puts back what was changed underneath.
func (n *Network) Apply(ctx context.Context, message *agentv1.ConfigurePrivateNetwork, config Config) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.older(config) {
		return nil
	}
	if err := Save(ctx, n.StateDir, message); err != nil {
		return fmt.Errorf("keep the private network set: %w", err)
	}
	return n.install(ctx, config)
}

// Restore applies the set the node kept, at start, without writing it again: a full disk must not
// keep a valid kept set from the firewall and the DNS. Without one it does nothing.
func (n *Network) Restore(ctx context.Context) error {
	_, config, err := Load(ctx, n.StateDir, n.meshAddress())
	if errors.Is(err, ErrNoSet) {
		return nil
	}
	if err != nil {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.older(config) {
		return nil
	}
	return n.install(ctx, config)
}

// older reports whether config is older than the set the node holds, and then changes nothing.
// The caller holds mu.
func (n *Network) older(config Config) bool {
	if n.held == nil || config.Version >= n.held.Version {
		return false
	}
	n.log().Info("older private network set ignored", "version", config.Version, "held", n.held.Version)
	return true
}

// install makes config the held set and gives it to the firewall and the DNS. The version the node
// reports advances only once the firewall holds the set: a failed write leaves the previous one,
// and the control plane sends the set again. The caller holds mu.
func (n *Network) install(ctx context.Context, config Config) error {
	held := config
	n.held = &held
	if err := n.refresh(ctx); err != nil {
		return err
	}
	n.version = config.Version
	return nil
}

// Run serves the DNS until ctx ends.
func (n *Network) Run(ctx context.Context) {
	n.Server.Run(ctx)
}

// refresh gives the held set to the firewall and the DNS. The caller holds mu.
func (n *Network) refresh(ctx context.Context) error {
	config := *n.held
	n.Answerer.Use(config)
	n.Server.Sync()
	if !n.Firewall.SetPrivate(ctx, config.Firewall()) {
		_, reason := n.Firewall.Ready()
		return fmt.Errorf("%w: %w", wireguard.ErrFirewall, reason)
	}
	return nil
}

func (n *Network) meshAddress() netip.Addr {
	if n.Mesh == nil {
		return netip.Addr{}
	}
	return n.Mesh.Address().Addr()
}

func (n *Network) log() *slog.Logger {
	if n.Logger != nil {
		return n.Logger
	}
	return slog.New(slog.DiscardHandler)
}

// Firewall is the set's part of the mesh table: the subnets of each environment paired both ways
// with the same environment's subnets on the other nodes, and each local upstream with every node
// whose routes name it.
func (c Config) Firewall() *wireguard.Private {
	private := &wireguard.Private{Pool: c.Pool, Block: c.Block}
	for _, environment := range c.Environments {
		for _, remote := range environment.Remote {
			private.Pairs = append(private.Pairs, [2]netip.Prefix{remote, environment.Subnet}, [2]netip.Prefix{environment.Subnet, remote})
		}
		for _, upstream := range environment.Upstreams {
			for _, source := range upstream.Sources {
				private.Upstreams = append(private.Upstreams, wireguard.AllowedUpstream{Source: source, Target: upstream.Target})
			}
		}
	}
	return private
}
