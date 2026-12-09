// Package privnet holds a node's private network set (ADR 0034): for each environment on the node,
// its routed network, the same environment's subnets on the other nodes, its names and the
// upstreams that routes of other nodes name. The firewall pairs and the DNS answers come from it.
package privnet

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"regexp"

	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// SubnetBits sizes an environment's network on a node.
	SubnetBits = 27
	// MaxEnvironments is the number of /27 in a node's /21 block.
	MaxEnvironments = 64
	// MaxRemoteSubnets is every other node of an organization.
	MaxRemoteSubnets = 253
	// MaxNames bounds the names of one environment.
	MaxNames = 256
	// MaxAddresses bounds the addresses of one name.
	MaxAddresses = 64
	// MaxUpstreams bounds the upstreams of one environment.
	MaxUpstreams = 256
	// MaxSources is every other node of an organization: the nodes whose routes name an upstream.
	MaxSources = 253
)

// ErrInvalid is every refusal of a set. Its reasons name a position, never a value.
var ErrInvalid = errors.New("invalid private network set")

var (
	networkName = regexp.MustCompile(`^sk-[a-z0-9-]{1,60}$`)
	label       = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)
	zone        = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}\.[a-z][a-z0-9-]{0,39}\.internal$`)
	// privateSpace is where a container pool may be: RFC 1918 and RFC 6598, as the mesh's pool.
	privateSpace = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix("100.64.0.0/10"),
	}
)

// Config is a private network set that passed every check.
type Config struct {
	Version uint64
	// Pool is the organization's container pool, Block the node's own /21 of it.
	Pool         netip.Prefix
	Block        netip.Prefix
	Environments []Environment
}

// Environment is one environment on the node.
type Environment struct {
	Network string
	Subnet  netip.Prefix
	// Gateway is the subnet's first address, where the agent's DNS answers.
	Gateway netip.Addr
	Zone    string
	// Remote are the same environment's subnets on the other nodes.
	Remote    []netip.Prefix
	Names     []Name
	Upstreams []Upstream
}

// Upstream is a local container that routes of other nodes name, and the WireGuard addresses of
// those nodes: only their Caddy reaches it.
type Upstream struct {
	Target  netip.AddrPort
	Sources []netip.Addr
}

// Name is one name of an environment, `<Label>.<zone>`.
type Name struct {
	Label     string
	Addresses []netip.Addr
}

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{ErrInvalid}, args...)...)
}

// Validate checks a set against ADR 0034 and returns it as a Config. meshAddress is the node's own
// WireGuard address, the zero address when it holds none; the block must then be the one that
// address derives. Anything it does not expect is refused whole.
func Validate(message *agentv1.ConfigurePrivateNetwork, meshAddress netip.Addr) (Config, error) {
	if message == nil {
		return Config{}, invalid("no set")
	}
	if message.GetVersion() == 0 {
		return Config{}, invalid("version 0")
	}
	pool, ok := canonical(message.GetContainerPool(), wireguard.PoolBits)
	if !ok || !private(pool) {
		return Config{}, invalid("container pool is not a private, aligned IPv4 /%d", wireguard.PoolBits)
	}
	block, ok := canonical(message.GetBlock(), wireguard.BlockBits)
	if !ok || !within(pool, block) {
		return Config{}, invalid("block is not an aligned /%d of the pool", wireguard.BlockBits)
	}
	if !ofANode(pool, block) {
		return Config{}, invalid("block is the pool's first or last, which no node derives")
	}
	// The mesh's address is IPv4 (ADR 0033); anything else is refused, never derived from.
	if meshAddress.IsValid() && !meshAddress.Is4() {
		return Config{}, invalid("the node's WireGuard address is not IPv4")
	}
	// A pool over the organization's /24 would make a container address pass for another node's
	// WireGuard address, as an upstream's source.
	if meshAddress.IsValid() && pool.Overlaps(netip.PrefixFrom(meshAddress, 24).Masked()) {
		return Config{}, invalid("container pool overlaps the organization's WireGuard range")
	}
	if meshAddress.IsValid() && block != wireguard.BlockOf(pool, meshAddress) {
		return Config{}, invalid("block is not the one the node's WireGuard address derives")
	}
	if len(message.GetEnvironments()) > MaxEnvironments {
		return Config{}, invalid("more than %d environments", MaxEnvironments)
	}
	config := Config{Version: message.GetVersion(), Pool: pool, Block: block}
	networks, zones := map[string]bool{}, map[string]bool{}
	// Every /27, local or remote, belongs to one environment only: a subnet listed twice would pair
	// two environments in the firewall.
	subnets := map[netip.Prefix]bool{}
	for index, wire := range message.GetEnvironments() {
		environment, err := validateEnvironment(wire, pool, block, meshAddress, subnets)
		if err != nil {
			return Config{}, fmt.Errorf("environment %d: %w", index, err)
		}
		switch {
		case networks[environment.Network]:
			return Config{}, invalid("environment %d: its network is listed twice", index)
		case zones[environment.Zone]:
			return Config{}, invalid("environment %d: its zone is listed twice", index)
		}
		networks[environment.Network], zones[environment.Zone] = true, true
		config.Environments = append(config.Environments, environment)
	}
	return config, nil
}

func validateEnvironment(wire *agentv1.PrivateEnvironment, pool, block netip.Prefix, meshAddress netip.Addr, subnets map[netip.Prefix]bool) (Environment, error) {
	if wire == nil {
		return Environment{}, invalid("empty")
	}
	if !networkName.MatchString(wire.GetNetwork()) {
		return Environment{}, invalid("network name is not a Shipkeep network")
	}
	if !zone.MatchString(wire.GetZone()) {
		return Environment{}, invalid("zone is not <env>.<project>.internal")
	}
	subnet, ok := canonical(wire.GetSubnet(), SubnetBits)
	if !ok || !within(block, subnet) {
		return Environment{}, invalid("subnet is not an aligned /%d of the node's block", SubnetBits)
	}
	if subnets[subnet] {
		return Environment{}, invalid("subnet is another environment's")
	}
	subnets[subnet] = true
	environment := Environment{Network: wire.GetNetwork(), Subnet: subnet, Gateway: subnet.Addr().Next(), Zone: wire.GetZone()}
	if len(wire.GetRemoteSubnets()) > MaxRemoteSubnets {
		return Environment{}, invalid("more than %d remote subnets", MaxRemoteSubnets)
	}
	// An environment has one /27 per node: a second in another node's block would be no subnet of
	// it, and the firewall would pair it with this environment.
	nodes := map[netip.Prefix]bool{}
	for index, text := range wire.GetRemoteSubnets() {
		remote, ok := canonical(text, SubnetBits)
		if !ok || !within(pool, remote) || remote.Overlaps(block) {
			return Environment{}, invalid("remote subnet %d is not an aligned /%d of the pool outside the node's block", index, SubnetBits)
		}
		if !ofANode(pool, remote) {
			return Environment{}, invalid("remote subnet %d is in the pool's first or last block, which no node derives", index)
		}
		if subnets[remote] {
			return Environment{}, invalid("remote subnet %d is listed twice", index)
		}
		node := netip.PrefixFrom(remote.Addr(), wireguard.BlockBits).Masked()
		if nodes[node] {
			return Environment{}, invalid("remote subnet %d is a second one of the same node", index)
		}
		subnets[remote], nodes[node] = true, true
		environment.Remote = append(environment.Remote, remote)
	}
	own := append([]netip.Prefix{subnet}, environment.Remote...)
	if len(wire.GetNames()) > MaxNames {
		return Environment{}, invalid("more than %d names", MaxNames)
	}
	labels := map[string]bool{}
	for index, name := range wire.GetNames() {
		if name == nil || !label.MatchString(name.GetLabel()) {
			return Environment{}, invalid("name %d: its label is not an application slug", index)
		}
		if labels[name.GetLabel()] {
			return Environment{}, invalid("name %d: its label is listed twice", index)
		}
		labels[name.GetLabel()] = true
		addresses, err := nameAddresses(name.GetAddresses(), own)
		if err != nil {
			return Environment{}, fmt.Errorf("name %d: %w", index, err)
		}
		environment.Names = append(environment.Names, Name{Label: name.GetLabel(), Addresses: addresses})
	}
	if len(wire.GetUpstreams()) > MaxUpstreams {
		return Environment{}, invalid("more than %d upstreams", MaxUpstreams)
	}
	seen := map[netip.AddrPort]bool{}
	for index, upstream := range wire.GetUpstreams() {
		address, ok := host(upstream.GetAddress(), []netip.Prefix{subnet})
		port := upstream.GetPort()
		if upstream == nil || !ok || port == 0 || port > 65535 {
			return Environment{}, invalid("upstream %d is not a container address of the local subnet and a port", index)
		}
		target := netip.AddrPortFrom(address, uint16(port))
		if seen[target] {
			return Environment{}, invalid("upstream %d is listed twice", index)
		}
		seen[target] = true
		sources, err := upstreamSources(upstream.GetSources(), meshAddress)
		if err != nil {
			return Environment{}, fmt.Errorf("upstream %d: %w", index, err)
		}
		environment.Upstreams = append(environment.Upstreams, Upstream{Target: target, Sources: sources})
	}
	return environment, nil
}

// upstreamSources reads the WireGuard addresses of the nodes whose routes name an upstream: 1 to
// 253, distinct, in canonical text, hosts of the node's own /24 other than its address. A node
// without a WireGuard address takes no upstream: no other node reaches it.
func upstreamSources(texts []string, meshAddress netip.Addr) ([]netip.Addr, error) {
	if !meshAddress.IsValid() {
		return nil, invalid("the node has no WireGuard address for its upstreams' sources")
	}
	if len(texts) == 0 || len(texts) > MaxSources {
		return nil, invalid("not 1 to %d sources", MaxSources)
	}
	mesh := netip.PrefixFrom(meshAddress, 24).Masked()
	last := mesh.Addr().As4()
	last[3] = 255
	sources := make([]netip.Addr, 0, len(texts))
	seen := map[netip.Addr]bool{}
	for index, text := range texts {
		source, err := netip.ParseAddr(text)
		if err != nil || !source.Is4() || source.String() != text || !mesh.Contains(source) ||
			source == mesh.Addr() || source == netip.AddrFrom4(last) || source == meshAddress {
			return nil, invalid("source %d is not another host of the organization's /24", index)
		}
		if seen[source] {
			return nil, invalid("source %d is listed twice", index)
		}
		seen[source] = true
		sources = append(sources, source)
	}
	return sources, nil
}

func nameAddresses(texts []string, own []netip.Prefix) ([]netip.Addr, error) {
	if len(texts) > MaxAddresses {
		return nil, invalid("more than %d addresses", MaxAddresses)
	}
	addresses := make([]netip.Addr, 0, len(texts))
	seen := map[netip.Addr]bool{}
	for index, text := range texts {
		address, ok := host(text, own)
		if !ok {
			return nil, invalid("address %d is not a container address of the environment", index)
		}
		if seen[address] {
			return nil, invalid("address %d is listed twice", index)
		}
		seen[address] = true
		addresses = append(addresses, address)
	}
	return addresses, nil
}

// canonical reads an aligned IPv4 prefix of exactly bits, in canonical text.
func canonical(text string, bits int) (netip.Prefix, bool) {
	if len(text) > len("255.255.255.255/32") {
		return netip.Prefix{}, false
	}
	prefix, err := netip.ParsePrefix(text)
	if err != nil || !prefix.Addr().Is4() || prefix.Bits() != bits || prefix.Masked() != prefix || prefix.String() != text {
		return netip.Prefix{}, false
	}
	return prefix, true
}

// host reads a container address in canonical text: inside one of subnets, and neither the
// subnet's own address, its gateway nor its broadcast address.
func host(text string, subnets []netip.Prefix) (netip.Addr, bool) {
	if len(text) > len("255.255.255.255") {
		return netip.Addr{}, false
	}
	address, err := netip.ParseAddr(text)
	if err != nil || !address.Is4() || address.String() != text {
		return netip.Addr{}, false
	}
	for _, subnet := range subnets {
		if subnet.Contains(address) {
			last := subnet.Addr().As4()
			last[3] |= byte(1<<(32-subnet.Bits()) - 1)
			return address, address != subnet.Addr() && address != subnet.Addr().Next() && address != netip.AddrFrom4(last)
		}
	}
	return netip.Addr{}, false
}

// ofANode reports whether prefix, inside pool, lies in a block some node derives: host n of the
// organization's /24 holds block n (wireguard.BlockOf), and hosts run from 1 to 254, so the pool's
// first and last blocks are no node's.
func ofANode(pool, prefix netip.Prefix) bool {
	base, address := pool.Masked().Addr().As4(), prefix.Addr().As4()
	index := (binary.BigEndian.Uint32(address[:]) - binary.BigEndian.Uint32(base[:])) >> (32 - wireguard.BlockBits)
	return index != 0 && index != 1<<(wireguard.BlockBits-wireguard.PoolBits)-1
}

func within(outer, inner netip.Prefix) bool {
	return outer.Bits() <= inner.Bits() && outer.Contains(inner.Addr())
}

func private(prefix netip.Prefix) bool {
	for _, space := range privateSpace {
		if within(space, prefix) {
			return true
		}
	}
	return false
}
