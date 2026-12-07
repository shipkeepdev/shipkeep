package privnet

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// meshAddress is host 7 of its organization's /24: its block is the pool's block 7, 10.216.56.0/21.
var meshAddress = netip.MustParseAddr("10.210.3.7")

// validSet is a set ADR 0034 allows: prod with a name on this node and another, and an upstream;
// staging with no name.
func validSet() *agentv1.ConfigurePrivateNetwork {
	return &agentv1.ConfigurePrivateNetwork{
		Version:       3,
		ContainerPool: "10.216.0.0/13",
		Block:         "10.216.56.0/21",
		Environments: []*agentv1.PrivateEnvironment{
			{
				Network: "sk-env-prod", Subnet: "10.216.56.0/27", Zone: "prod.shop.internal",
				RemoteSubnets: []string{"10.216.8.0/27", "10.216.72.32/27"},
				Names: []*agentv1.InternalName{
					{Label: "api", Addresses: []string{"10.216.56.2", "10.216.8.5"}},
					{Label: "db", Addresses: []string{"10.216.72.34"}},
				},
				Upstreams: []*agentv1.PrivateUpstream{{Address: "10.216.56.2", Port: 8080, Sources: []string{"10.210.3.1", "10.210.3.9"}}},
			},
			{Network: "sk-env-staging", Subnet: "10.216.56.32/27", Zone: "staging.shop.internal"},
		},
	}
}

func TestValidateAcceptsASetOfADR0034(t *testing.T) {
	config, err := Validate(validSet(), meshAddress)
	if err != nil {
		t.Fatal(err)
	}
	if config.Version != 3 || config.Pool != netip.MustParsePrefix("10.216.0.0/13") || config.Block != netip.MustParsePrefix("10.216.56.0/21") || len(config.Environments) != 2 {
		t.Fatalf("config %+v", config)
	}
	prod := config.Environments[0]
	if prod.Gateway != netip.MustParseAddr("10.216.56.1") || len(prod.Remote) != 2 || len(prod.Names) != 2 ||
		prod.Names[0].Addresses[1] != netip.MustParseAddr("10.216.8.5") || prod.Upstreams[0].Target != netip.MustParseAddrPort("10.216.56.2:8080") || len(prod.Upstreams[0].Sources) != 2 {
		t.Fatalf("prod %+v", prod)
	}
	// A node without a WireGuard address yet takes any block of the pool, but no upstream: no
	// other node reaches it.
	if _, err := Validate(validSet(), netip.Addr{}); err == nil {
		t.Fatal("upstreams on a node without a mesh address")
	}
	// A pool over the organization's WireGuard /24 is refused: a container address would pass for
	// another node's as an upstream's source.
	overMesh := validSet()
	overMesh.ContainerPool, overMesh.Block, overMesh.Environments = "10.208.0.0/13", "10.208.56.0/21", nil
	if _, err := Validate(overMesh, meshAddress); !errors.Is(err, ErrInvalid) {
		t.Errorf("a pool over the WireGuard range: %v", err)
	}
	// A mesh address that is not IPv4 is refused, never derived from.
	for _, address := range []string{"fd00::7", "::ffff:10.210.3.7"} {
		if _, err := Validate(validSet(), netip.MustParseAddr(address)); !errors.Is(err, ErrInvalid) {
			t.Errorf("mesh address %s: %v", address, err)
		}
	}
	noUpstream := validSet()
	noUpstream.Environments[0].Upstreams = nil
	if _, err := Validate(noUpstream, netip.Addr{}); err != nil {
		t.Fatalf("without a mesh address: %v", err)
	}
	bare := validSet()
	bare.Environments = nil
	bare.ContainerPool, bare.Block = "172.16.0.0/13", "172.16.56.0/21"
	if _, err := Validate(bare, meshAddress); err != nil {
		t.Fatalf("a set in another private pool: %v", err)
	}
	// No environment at all is a set too: the node's last environment left.
	empty := validSet()
	empty.Environments = nil
	if config, err := Validate(empty, meshAddress); err != nil || len(config.Environments) != 0 {
		t.Fatalf("empty set: %v", err)
	}
}

func TestValidateRefusesWhatADR0034DoesNotAllow(t *testing.T) {
	prod := func(change func(*agentv1.PrivateEnvironment)) func(*agentv1.ConfigurePrivateNetwork) {
		return func(m *agentv1.ConfigurePrivateNetwork) { change(m.Environments[0]) }
	}
	name := func(change func(*agentv1.InternalName)) func(*agentv1.ConfigurePrivateNetwork) {
		return prod(func(e *agentv1.PrivateEnvironment) { change(e.Names[0]) })
	}
	upstream := func(address string, port uint32) func(*agentv1.ConfigurePrivateNetwork) {
		return prod(func(e *agentv1.PrivateEnvironment) {
			e.Upstreams = []*agentv1.PrivateUpstream{{Address: address, Port: port, Sources: []string{"10.210.3.1"}}}
		})
	}
	sources := func(values ...string) func(*agentv1.ConfigurePrivateNetwork) {
		return prod(func(e *agentv1.PrivateEnvironment) { e.Upstreams[0].Sources = values })
	}
	// remote adds subnets to prod's, which its names still use.
	remote := func(values ...string) func(*agentv1.ConfigurePrivateNetwork) {
		return prod(func(e *agentv1.PrivateEnvironment) { e.RemoteSubnets = append(e.RemoteSubnets, values...) })
	}
	// bare leaves the pool and block alone to decide.
	bare := func(pool, block string) func(*agentv1.ConfigurePrivateNetwork) {
		return func(m *agentv1.ConfigurePrivateNetwork) { m.ContainerPool, m.Block, m.Environments = pool, block, nil }
	}
	// Each case names the hostile value it injects, which the refusal must not repeat, and, when
	// another guard could refuse the set first, the reason that must refuse it.
	type refusal struct {
		mutate func(*agentv1.ConfigurePrivateNetwork)
		value  string
		reason string
	}
	cases := map[string]refusal{
		"no set":                    {nil, "", "no set"},
		"version 0":                 {func(m *agentv1.ConfigurePrivateNetwork) { m.Version = 0 }, "", "version 0"},
		"pool /12":                  {func(m *agentv1.ConfigurePrivateNetwork) { m.ContainerPool = "10.208.0.0/12" }, "10.208.0.0/12", ""},
		"pool public":               {bare("8.0.0.0/13", "8.0.56.0/21"), "8.0.0.0/13", ""},
		"pool not aligned":          {func(m *agentv1.ConfigurePrivateNetwork) { m.ContainerPool = "10.217.0.0/13" }, "10.217.0.0/13", ""},
		"pool not canonical":        {func(m *agentv1.ConfigurePrivateNetwork) { m.ContainerPool = "10.216.0.0/013" }, "/013", ""},
		"pool IPv6":                 {func(m *agentv1.ConfigurePrivateNetwork) { m.ContainerPool = "fd00::/13" }, "fd00::", ""},
		"block of another node":     {bare("10.216.0.0/13", "10.216.64.0/21"), "10.216.64.0", ""},
		"block outside the pool":    {func(m *agentv1.ConfigurePrivateNetwork) { m.Block = "10.224.56.0/21" }, "10.224.56.0", ""},
		"block /20":                 {func(m *agentv1.ConfigurePrivateNetwork) { m.Block = "10.216.48.0/20" }, "10.216.48.0", ""},
		"block not aligned":         {func(m *agentv1.ConfigurePrivateNetwork) { m.Block = "10.216.57.0/21" }, "10.216.57.0", ""},
		"block first of the pool":   {bare("10.216.0.0/13", "10.216.0.0/21"), "10.216.0.0", "first or last"},
		"block last of the pool":    {bare("10.216.0.0/13", "10.223.248.0/21"), "10.223.248.0", "first or last"},
		"too many environments":     {tooMany, "", "more than 64 environments"},
		"empty environment":         {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1] = nil }, "", "empty"},
		"foreign network":           {prod(func(e *agentv1.PrivateEnvironment) { e.Network = "bridge" }), "bridge", ""},
		"network traversal":         {prod(func(e *agentv1.PrivateEnvironment) { e.Network = "sk-../host" }), "../host", ""},
		"network twice":             {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1].Network = "sk-env-prod" }, "sk-env-prod", ""},
		"zone twice":                {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1].Zone = "prod.shop.internal" }, "prod.shop", ""},
		"zone other domain":         {prod(func(e *agentv1.PrivateEnvironment) { e.Zone = "prod.shop.example.com" }), "example.com", ""},
		"zone injection":            {prod(func(e *agentv1.PrivateEnvironment) { e.Zone = "prod.shop.internal\nnameserver 1.1.1.1" }), "1.1.1.1", ""},
		"subnet outside block":      {prod(func(e *agentv1.PrivateEnvironment) { e.Subnet = "10.216.8.0/27" }), "10.216.8.0", ""},
		"subnet /26":                {prod(func(e *agentv1.PrivateEnvironment) { e.Subnet = "10.216.56.0/26" }), "/26", ""},
		"subnet not aligned":        {prod(func(e *agentv1.PrivateEnvironment) { e.Subnet = "10.216.56.16/27" }), "10.216.56.16", ""},
		"subnet twice":              {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1].Subnet = "10.216.56.0/27" }, "10.216.56.0", ""},
		"remote in own block":       {remote("10.216.56.64/27"), "10.216.56.64", ""},
		"remote outside pool":       {remote("10.224.8.0/27"), "10.224.8.0", ""},
		"remote /24":                {remote("10.216.8.0/24"), "/24", ""},
		"remote twice":              {remote("10.216.8.0/27"), "10.216.8.0", ""},
		"two remotes of one node":   {remote("10.216.8.32/27"), "10.216.8.32", "same node"},
		"remote in the first block": {remote("10.216.0.32/27"), "10.216.0.32", "first or last"},
		"remote in the last block":  {remote("10.223.248.0/27"), "10.223.248.0", "first or last"},
		"remote of staging too":     {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1].RemoteSubnets = []string{"10.216.8.0/27"} }, "10.216.8.0", ""},
		"remote is a local subnet":  {func(m *agentv1.ConfigurePrivateNetwork) { m.Environments[1].RemoteSubnets = []string{"10.216.56.0/27"} }, "10.216.56.0", ""},
		"too many remote":           {prod(func(e *agentv1.PrivateEnvironment) { e.RemoteSubnets = manyRemote(MaxRemoteSubnets + 1) }), "", "more than 253 remote subnets"},
		"label upper case":          {name(func(n *agentv1.InternalName) { n.Label = "API" }), "API", ""},
		"label with dot":            {name(func(n *agentv1.InternalName) { n.Label = "api.prod" }), "api.prod", ""},
		"label too long":            {name(func(n *agentv1.InternalName) { n.Label = strings.Repeat("a", 41) }), strings.Repeat("a", 41), ""},
		"label twice":               {prod(func(e *agentv1.PrivateEnvironment) { e.Names[1].Label = "api" }), "api", ""},
		"name address public":       {name(func(n *agentv1.InternalName) { n.Addresses = []string{"8.8.8.8"} }), "8.8.8.8", ""},
		"name address gateway":      {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.1"} }), "10.216.56.1", ""},
		"name address network":      {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.0"} }), "10.216.56.0", ""},
		"name address broadcast":    {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.31"} }), "10.216.56.31", ""},
		"name address remote gate":  {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.8.1"} }), "10.216.8.1", ""},
		"name address remote net":   {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.8.0"} }), "10.216.8.0", ""},
		"name address remote bcast": {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.8.31"} }), "10.216.8.31", ""},
		"name address of staging":   {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.34"} }), "10.216.56.34", ""},
		"name address other remote": {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.16.2"} }), "10.216.16.2", ""},
		"name address twice":        {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.2", "10.216.56.2"} }), "10.216.56.2", ""},
		"name address padded":       {name(func(n *agentv1.InternalName) { n.Addresses = []string{"10.216.56.02"} }), "10.216.56.02", ""},
		"name address IPv6":         {name(func(n *agentv1.InternalName) { n.Addresses = []string{"::ffff:10.216.56.2"} }), "::ffff", ""},
		"too many addresses":        {name(func(n *agentv1.InternalName) { n.Addresses = manyAddresses(MaxAddresses + 1) }), "", "more than 64 addresses"},
		"too many names":            {prod(func(e *agentv1.PrivateEnvironment) { e.Names = manyNames(MaxNames + 1) }), "", "more than 256 names"},
		"upstream remote address":   {upstream("10.216.8.5", 8080), "10.216.8.5", ""},
		"upstream gateway":          {upstream("10.216.56.1", 8080), "10.216.56.1", ""},
		"upstream port 0":           {upstream("10.216.56.2", 0), "10.216.56.2", ""},
		"upstream port 65536":       {upstream("10.216.56.2", 65536), "65536", ""},
		"upstream twice":            {prod(func(e *agentv1.PrivateEnvironment) { e.Upstreams = append(e.Upstreams, e.Upstreams[0]) }), "8080", ""},
		"too many upstreams":        {prod(func(e *agentv1.PrivateEnvironment) { e.Upstreams = manyUpstreams(MaxUpstreams + 1) }), "", "more than 256 upstreams"},
		"no source":                 {sources(), "", "not 1 to 253 sources"},
		"the node's own address":    {sources("10.210.3.7"), "10.210.3.7", ""},
		"another organization":      {sources("10.210.4.1"), "10.210.4.1", ""},
		"the range's own address":   {sources("10.210.3.0"), "10.210.3.0", ""},
		"the range's broadcast":     {sources("10.210.3.255"), "10.210.3.255", ""},
		"a source twice":            {sources("10.210.3.1", "10.210.3.1"), "10.210.3.1", ""},
		"a source not canonical":    {sources("10.210.3.01"), "10.210.3.01", ""},
		"a source with a prefix":    {sources("10.210.3.1/32"), "/32", ""},
		"an IPv6 source":            {sources("::ffff:10.210.3.1"), "::ffff", ""},
		"too many sources":          {sources(manySources(MaxSources + 1)...), "", "not 1 to 253 sources"},
	}
	for name, c := range cases {
		var message *agentv1.ConfigurePrivateNetwork
		if c.mutate != nil {
			message = validSet()
			c.mutate(message)
		}
		_, err := Validate(message, meshAddress)
		if !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: accepted (%v)", name, err)
			continue
		}
		if c.value != "" && strings.Contains(err.Error(), c.value) {
			t.Errorf("%s: the refusal repeats the value %q: %v", name, c.value, err)
		}
		if c.reason != "" && !strings.Contains(err.Error(), c.reason) {
			t.Errorf("%s: refused for another reason than %q: %v", name, c.reason, err)
		}
	}
}

func tooMany(m *agentv1.ConfigurePrivateNetwork) {
	m.Environments = nil
	for index := range MaxEnvironments + 1 {
		m.Environments = append(m.Environments, &agentv1.PrivateEnvironment{
			Network: fmt.Sprintf("sk-env-%d", index), Subnet: "10.216.56.0/27", Zone: fmt.Sprintf("e%d.shop.internal", index),
		})
	}
}

// manyRemote is one /27 in each of count blocks of the pool other than the node's own (block 7,
// 10.216.56.0/21), from block 1 on: more than 253 cannot all be valid, so only the count's reason
// tells that the count refused them.
func manyRemote(count int) []string {
	values := make([]string, 0, count)
	for block := 1; len(values) < count; block++ {
		if block == 7 {
			continue
		}
		values = append(values, fmt.Sprintf("10.%d.%d.0/27", 216+block/32, (block%32)*8))
	}
	return values
}

// manyAddresses draws count container addresses from prod's own subnets, 10.216.56.0/27,
// 10.216.8.0/27 and 10.216.72.32/27, 29 from each, so that only the count can refuse them.
func manyAddresses(count int) []string {
	values := make([]string, 0, count)
	for index := range count {
		values = append(values, fmt.Sprintf("10.216.%d.%d", []int{56, 8, 72}[index/29], []int{2, 2, 34}[index/29]+index%29))
	}
	return values
}

// manyUpstreams is count distinct upstreams of prod's local subnet, each valid by itself.
func manyUpstreams(count int) []*agentv1.PrivateUpstream {
	upstreams := make([]*agentv1.PrivateUpstream, 0, count)
	for index := range count {
		upstreams = append(upstreams, &agentv1.PrivateUpstream{
			Address: fmt.Sprintf("10.216.56.%d", 2+index%29), Port: uint32(8000 + index/29), Sources: []string{"10.210.3.1"},
		})
	}
	return upstreams
}

func manyNames(count int) []*agentv1.InternalName {
	names := make([]*agentv1.InternalName, 0, count)
	for index := range count {
		names = append(names, &agentv1.InternalName{Label: fmt.Sprintf("app%d", index)})
	}
	return names
}

func TestASetIsKeptAndCheckedAgainWhenRead(t *testing.T) {
	dir := t.TempDir()
	if _, _, err := Load(t.Context(), dir, meshAddress); !errors.Is(err, ErrNoSet) {
		t.Fatalf("an empty directory holds a set: %v", err)
	}
	message := validSet()
	message.ProtoReflect().SetUnknown([]byte{0xf8, 0x01, 0x01}) // field 31, varint 1: unknown to this agent
	if err := Save(t.Context(), dir, message); err != nil {
		t.Fatal(err)
	}
	kept, config, err := Load(t.Context(), dir, meshAddress)
	if err != nil || len(kept.ProtoReflect().GetUnknown()) != 0 || len(config.Environments) != 2 {
		t.Fatalf("kept %v, %+v, %v", kept, config, err)
	}
	// Read on a node whose WireGuard address derives another block, the kept set is refused.
	if _, _, err := Load(t.Context(), dir, netip.MustParseAddr("10.210.3.8")); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a kept set for another block was used: %v", err)
	}
}

// A file changed on disk gives nothing the control plane would have been refused: bytes that do
// not decode, and a set that decodes but breaks ADR 0034, are both refused when read.
func TestAKeptSetChangedOnDiskIsRefused(t *testing.T) {
	marshal := func(message *agentv1.ConfigurePrivateNetwork) []byte {
		data, err := proto.Marshal(message)
		must(t, err)
		return data
	}
	for name, data := range map[string][]byte{
		"not protobuf": []byte("environments { network: sk-env-prod }\n"),
		"truncated":    marshal(validSet())[:20],
		"another environment's subnet": marshal(func() *agentv1.ConfigurePrivateNetwork {
			message := validSet()
			message.Environments[1].Subnet = message.Environments[0].GetSubnet()
			return message
		}()),
		"a gateway as a name": marshal(func() *agentv1.ConfigurePrivateNetwork {
			message := validSet()
			message.Environments[0].Names[0].Addresses = []string{"10.216.56.1"}
			return message
		}()),
	} {
		dir := t.TempDir()
		must(t, statefile.Write(dir, File, data))
		if _, _, err := Load(t.Context(), dir, meshAddress); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// An ended context writes nothing and reads nothing.
func TestAKeptSetWaitsForNothingOnceItsContextEnded(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := Save(ctx, dir, validSet()); !errors.Is(err, context.Canceled) {
		t.Fatalf("saved with an ended context: %v", err)
	}
	if _, _, err := Load(t.Context(), dir, meshAddress); !errors.Is(err, ErrNoSet) {
		t.Fatalf("something was written: %v", err)
	}
	must(t, Save(t.Context(), dir, validSet()))
	if _, _, err := Load(ctx, dir, meshAddress); !errors.Is(err, context.Canceled) {
		t.Fatalf("read with an ended context: %v", err)
	}
}

func manySources(count int) []string {
	values := make([]string, 0, count)
	for index := range count {
		values = append(values, fmt.Sprintf("10.210.3.%d", 1+index%254))
	}
	return values
}
