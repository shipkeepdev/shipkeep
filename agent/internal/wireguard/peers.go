package wireguard

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/egress"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// ListenPort is the mesh's UDP port, the one the installer opens (ADR 0033).
	ListenPort = 51820
	// MaxPeers is every other host of a /24.
	MaxPeers = 253
	// MaxKeepalive bounds a peer's persistent keepalive.
	MaxKeepalive = 120 * time.Second
	// PoolBits sizes the container pool (ADR 0034).
	PoolBits = 13
	// BlockBits sizes a server's block of the pool: the server at host n of its organization's /24
	// holds the pool's block n (ADR 0034).
	BlockBits = 21
)

// ErrInvalid is every refusal of a peer set. Its reasons name a position, never a value.
var ErrInvalid = errors.New("invalid peer set")

// Config is a peer set that passed every check, ready for the interface.
type Config struct {
	Version uint64
	// Address is the node's address with its organization's /24.
	Address    netip.Prefix
	ListenPort int
	Peers      []Peer
	// ContainerPool is the organization's container pool (ADR 0034), the zero prefix without one.
	ContainerPool netip.Prefix
}

// Block is the node's own container block (ADR 0034), the zero prefix without a container pool.
func (c Config) Block() netip.Prefix {
	if !c.ContainerPool.IsValid() {
		return netip.Prefix{}
	}
	return BlockOf(c.ContainerPool, c.Address.Addr())
}

// BlockOf is the /21 of pool that the server at address holds: block n for host n of its /24.
func BlockOf(pool netip.Prefix, address netip.Addr) netip.Prefix {
	base := pool.Masked().Addr().As4()
	var block [4]byte
	binary.BigEndian.PutUint32(block[:], binary.BigEndian.Uint32(base[:])+uint32(address.As4()[3])<<(32-BlockBits))
	return netip.PrefixFrom(netip.AddrFrom4(block), BlockBits)
}

// Peer is one other server of the organization.
type Peer struct {
	NodeID    string
	PublicKey [32]byte
	// Endpoint is where the peer is reached; the zero value when it has none and reaches this node
	// itself, from behind a NAT.
	Endpoint netip.AddrPort
	// AllowedIP is the peer's mesh address, routed to it as a /32.
	AllowedIP netip.Addr
	// Block is the peer's container block, routed to it too (ADR 0034); the zero prefix without a
	// container pool.
	Block     netip.Prefix
	Keepalive time.Duration
}

// privateBlocks is where an organization's range may be: RFC 1918 and RFC 6598, as the pool.
var privateBlocks = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("100.64.0.0/10"),
}

var nodeID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{ErrInvalid}, args...)...)
}

// Validate checks a peer set against ADR 0033 and the node's own public key, and returns it as a
// Config. Anything it does not expect is refused whole: no peer of a refused set is applied.
func Validate(message *agentv1.ConfigurePeers, ownPublicKey string) (Config, error) {
	own, ok := decodeKey(ownPublicKey)
	if !ok {
		return Config{}, invalid("the node has no WireGuard key")
	}
	if message == nil {
		return Config{}, invalid("no peer set")
	}
	if message.GetVersion() == 0 {
		return Config{}, invalid("version 0")
	}
	if message.GetListenPort() != ListenPort {
		return Config{}, invalid("listen port is not %d", ListenPort)
	}
	address, err := localAddress(message.GetLocalAddress())
	if err != nil {
		return Config{}, err
	}
	pool, err := containerPool(message.GetContainerPool(), address)
	if err != nil {
		return Config{}, err
	}
	if len(message.GetPeers()) > MaxPeers {
		return Config{}, invalid("more than %d peers", MaxPeers)
	}
	config := Config{Version: message.GetVersion(), Address: address, ListenPort: ListenPort, Peers: make([]Peer, 0, len(message.GetPeers())), ContainerPool: pool}
	keys := map[[32]byte]bool{own: true}
	ids := map[string]bool{}
	hosts := map[netip.Addr]bool{address.Addr(): true}
	for index, wire := range message.GetPeers() {
		peer, err := validatePeer(wire, address, pool)
		if err != nil {
			return Config{}, fmt.Errorf("peer %d: %w", index, err)
		}
		switch {
		case keys[peer.PublicKey]:
			return Config{}, invalid("peer %d: its key is the node's own or another peer's", index)
		case ids[peer.NodeID]:
			return Config{}, invalid("peer %d: its node is listed twice", index)
		case hosts[peer.AllowedIP]:
			return Config{}, invalid("peer %d: its address is the node's own or another peer's", index)
		}
		keys[peer.PublicKey], ids[peer.NodeID], hosts[peer.AllowedIP] = true, true, true
		config.Peers = append(config.Peers, peer)
	}
	return config, nil
}

// localAddress is the node's address with its /24, in canonical text, inside private space, and
// a host of that /24 (.1 to .254).
func localAddress(text string) (netip.Prefix, error) {
	prefix, err := netip.ParsePrefix(text)
	if err != nil || !prefix.Addr().Is4() || prefix.Bits() != 24 || prefix.String() != text {
		return netip.Prefix{}, invalid("local address is not an IPv4 address with a /24 prefix")
	}
	if !hostOf(prefix.Masked(), prefix.Addr()) {
		return netip.Prefix{}, invalid("local address is not a host of its /24")
	}
	for _, block := range privateBlocks {
		if block.Contains(prefix.Addr()) {
			return prefix, nil
		}
	}
	return netip.Prefix{}, invalid("local address is not in private space")
}

// containerPool is the organization's container pool (ADR 0034): empty, or an aligned IPv4 /13 in
// canonical text, inside private space and apart from the organization's range.
func containerPool(text string, address netip.Prefix) (netip.Prefix, error) {
	if text == "" {
		return netip.Prefix{}, nil
	}
	prefix, err := netip.ParsePrefix(text)
	if err != nil || !prefix.Addr().Is4() || prefix.Bits() != PoolBits || prefix.Masked() != prefix || prefix.String() != text {
		return netip.Prefix{}, invalid("container pool is not an aligned IPv4 /%d", PoolBits)
	}
	private := false
	for _, block := range privateBlocks {
		private = private || (block.Bits() <= prefix.Bits() && block.Contains(prefix.Addr()))
	}
	if !private {
		return netip.Prefix{}, invalid("container pool is not in private space")
	}
	if prefix.Overlaps(address.Masked()) {
		return netip.Prefix{}, invalid("container pool overlaps the organization's range")
	}
	return prefix, nil
}

// hostOf reports whether address is .1 to .254 of the /24 network.
func hostOf(network netip.Prefix, address netip.Addr) bool {
	if !address.Is4() || !network.Contains(address) {
		return false
	}
	last := address.As4()[3]
	return last != 0 && last != 255
}

func validatePeer(wire *agentv1.WireGuardPeer, address, pool netip.Prefix) (Peer, error) {
	if wire == nil {
		return Peer{}, invalid("empty")
	}
	if !nodeID.MatchString(wire.GetNodeId()) {
		return Peer{}, invalid("node id is not a UUID")
	}
	key, ok := decodeKey(wire.GetPublicKey())
	if !ok {
		return Peer{}, invalid("public key is not 32 bytes in canonical base64")
	}
	peer := Peer{NodeID: wire.GetNodeId(), PublicKey: key}
	if text := wire.GetEndpoint(); text != "" {
		endpoint, err := netip.ParseAddrPort(text)
		if err != nil || endpoint.Port() == 0 || endpoint.String() != text {
			return Peer{}, invalid("endpoint is not an IP address and a port")
		}
		if endpoint.Addr().Zone() != "" || endpoint.Addr().Is4In6() || !egress.Public(endpoint.Addr()) {
			return Peer{}, invalid("endpoint is not a globally routable address")
		}
		peer.Endpoint = endpoint
	}
	// Its address, and with a container pool its block (ADR 0034).
	want := 1
	if pool.IsValid() {
		want = 2
	}
	if len(wire.GetAllowedIps()) != want {
		return Peer{}, invalid("not exactly %d allowed IPs", want)
	}
	text := wire.GetAllowedIps()[0]
	allowed, err := netip.ParsePrefix(text)
	if err != nil || !allowed.Addr().Is4() || allowed.Bits() != 32 || allowed.String() != text {
		return Peer{}, invalid("allowed IP is not an IPv4 /32")
	}
	if !hostOf(address.Masked(), allowed.Addr()) {
		return Peer{}, invalid("allowed IP is not a host of the node's /24")
	}
	peer.AllowedIP = allowed.Addr()
	if pool.IsValid() {
		block := BlockOf(pool, peer.AllowedIP)
		if wire.GetAllowedIps()[1] != block.String() {
			return Peer{}, invalid("second allowed IP is not the peer's container block")
		}
		peer.Block = block
	}
	if keepalive := wire.GetPersistentKeepalive(); keepalive != nil {
		if err := keepalive.CheckValid(); err != nil || keepalive.GetNanos() != 0 || keepalive.GetSeconds() < 0 || keepalive.AsDuration() > MaxKeepalive {
			return Peer{}, invalid("keepalive is not 0 to %d whole seconds", int(MaxKeepalive.Seconds()))
		}
		peer.Keepalive = keepalive.AsDuration()
	}
	return peer, nil
}

// decodeKey reads a WireGuard key: 32 bytes, not all zero, in canonical, padded base64.
func decodeKey(text string) ([32]byte, bool) {
	var key [32]byte
	if len(text) != 44 {
		return key, false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(text)
	if err != nil || len(raw) != 32 || base64.StdEncoding.EncodeToString(raw) != text || bytes.Equal(raw, key[:]) {
		return key, false
	}
	copy(key[:], raw)
	return key, true
}
