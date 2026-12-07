package wireguard

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/statefile"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func testKey(fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, 32))
}

var ownKey = testKey(1)

func testNode(n int) string { return fmt.Sprintf("0192f0c0-0000-7000-8000-%012d", n) }

// validPeers is a peer set ADR 0033 allows: a peer with a public IPv4 endpoint, one behind a NAT
// with none, and one with a public IPv6 endpoint.
func validPeers() *agentv1.ConfigurePeers {
	return &agentv1.ConfigurePeers{
		Version:      5,
		LocalAddress: "10.210.3.7/24",
		ListenPort:   51820,
		Peers: []*agentv1.WireGuardPeer{
			{NodeId: testNode(1), PublicKey: testKey(2), Endpoint: "1.2.3.4:51820", AllowedIps: []string{"10.210.3.1/32"}, PersistentKeepalive: durationpb.New(25 * time.Second)},
			{NodeId: testNode(2), PublicKey: testKey(3), AllowedIps: []string{"10.210.3.9/32"}, PersistentKeepalive: durationpb.New(25 * time.Second)},
			{NodeId: testNode(3), PublicKey: testKey(4), Endpoint: "[2001:4860::8888]:40000", AllowedIps: []string{"10.210.3.254/32"}},
		},
	}
}

func TestValidateAcceptsAPeerSetOfADR0033(t *testing.T) {
	config, err := Validate(validPeers(), ownKey)
	if err != nil {
		t.Fatal(err)
	}
	if config.Version != 5 || config.ListenPort != 51820 || config.Address != netip.MustParsePrefix("10.210.3.7/24") || len(config.Peers) != 3 {
		t.Fatalf("config %+v", config)
	}
	first, nat, six := config.Peers[0], config.Peers[1], config.Peers[2]
	if first.NodeID != testNode(1) || first.PublicKey != [32]byte(bytes.Repeat([]byte{2}, 32)) || first.Endpoint != netip.MustParseAddrPort("1.2.3.4:51820") || first.AllowedIP != netip.MustParseAddr("10.210.3.1") || first.Keepalive != 25*time.Second {
		t.Fatalf("first peer %+v", first)
	}
	if nat.Endpoint.IsValid() || nat.AllowedIP != netip.MustParseAddr("10.210.3.9") {
		t.Fatalf("peer behind NAT %+v", nat)
	}
	if six.Endpoint != netip.MustParseAddrPort("[2001:4860::8888]:40000") || six.Keepalive != 0 {
		t.Fatalf("IPv6 peer %+v", six)
	}
	// No peer at all is a set too: the node's last peer was removed.
	empty := validPeers()
	empty.Peers = nil
	if config, err := Validate(empty, ownKey); err != nil || len(config.Peers) != 0 {
		t.Fatalf("empty set: %v", err)
	}
	// Every other host of the /24, in any of the private blocks.
	full := validPeers()
	full.LocalAddress = "172.20.9.254/24"
	full.Peers = nil
	for host := 1; host <= 253; host++ {
		full.Peers = append(full.Peers, &agentv1.WireGuardPeer{
			NodeId: testNode(host), PublicKey: base64.StdEncoding.EncodeToString(append(bytes.Repeat([]byte{9}, 31), byte(host))),
			AllowedIps: []string{fmt.Sprintf("172.20.9.%d/32", host)},
		})
	}
	if config, err := Validate(full, ownKey); err != nil || len(config.Peers) != MaxPeers {
		t.Fatalf("full /24: %v", err)
	}
}

func TestValidateRefusesWhatADR0033DoesNotAllow(t *testing.T) {
	peer := func(change func(*agentv1.WireGuardPeer)) func(*agentv1.ConfigurePeers) {
		return func(message *agentv1.ConfigurePeers) { change(message.Peers[0]) }
	}
	endpoint := func(value string) func(*agentv1.ConfigurePeers) {
		return peer(func(p *agentv1.WireGuardPeer) { p.Endpoint = value })
	}
	allowed := func(values ...string) func(*agentv1.ConfigurePeers) {
		return peer(func(p *agentv1.WireGuardPeer) { p.AllowedIps = values })
	}
	local := func(value string) func(*agentv1.ConfigurePeers) {
		return func(message *agentv1.ConfigurePeers) { message.LocalAddress = value }
	}
	key := func(value string) func(*agentv1.ConfigurePeers) {
		return peer(func(p *agentv1.WireGuardPeer) { p.PublicKey = value })
	}
	id := func(value string) func(*agentv1.ConfigurePeers) {
		return peer(func(p *agentv1.WireGuardPeer) { p.NodeId = value })
	}
	keepalive := func(value *durationpb.Duration) func(*agentv1.ConfigurePeers) {
		return peer(func(p *agentv1.WireGuardPeer) { p.PersistentKeepalive = value })
	}
	cases := map[string]func(*agentv1.ConfigurePeers){
		"version 0":          func(m *agentv1.ConfigurePeers) { m.Version = 0 },
		"port 0":             func(m *agentv1.ConfigurePeers) { m.ListenPort = 0 },
		"port 51821":         func(m *agentv1.ConfigurePeers) { m.ListenPort = 51821 },
		"port 53":            func(m *agentv1.ConfigurePeers) { m.ListenPort = 53 },
		"port above 16 bits": func(m *agentv1.ConfigurePeers) { m.ListenPort = 51820 + 65536 },
		"too many peers": func(m *agentv1.ConfigurePeers) {
			m.Peers = append(m.Peers, make([]*agentv1.WireGuardPeer, MaxPeers)...)
		},
		"nil peer":            func(m *agentv1.ConfigurePeers) { m.Peers = append(m.Peers, nil) },
		"local empty":         local(""),
		"local without /24":   local("10.210.3.7"),
		"local /16":           local("10.210.3.7/16"),
		"local /32":           local("10.210.3.7/32"),
		"local network":       local("10.210.3.0/24"),
		"local broadcast":     local("10.210.3.255/24"),
		"local public":        local("8.8.8.7/24"),
		"local loopback":      local("127.0.0.7/24"),
		"local link-local":    local("169.254.169.7/24"),
		"local IPv6":          local("fd00::7/120"),
		"local mapped":        local("::ffff:10.210.3.7/120"),
		"local leading zero":  local("010.210.3.7/24"),
		"local prefix zero":   local("10.210.3.7/024"),
		"local spaces":        local(" 10.210.3.7/24"),
		"local newline":       local("10.210.3.7/24\n"),
		"local zone":          local("10.210.3.7%eth0/24"),
		"id empty":            id(""),
		"id not a UUID":       id("node-1"),
		"id upper case":       id(strings.ToUpper(testNode(1))),
		"id traversal":        id("../../" + testNode(1)),
		"id huge":             id(strings.Repeat("a", 10_000)),
		"id twice":            id(testNode(2)),
		"key empty":           key(""),
		"key 31 bytes":        key(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 31))),
		"key 33 bytes":        key(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 33))),
		"key unpadded":        key(strings.TrimSuffix(testKey(2), "=")),
		"key non canonical":   key(testKey(2)[:42] + "B="),
		"key url alphabet":    key(base64.URLEncoding.EncodeToString(bytes.Repeat([]byte{0xfb}, 32))),
		"key all zero":        key(testKey(0)),
		"key own":             key(ownKey),
		"key another peer's":  key(testKey(3)),
		"key with space":      key(" " + testKey(2)),
		"key with newline":    key(testKey(2)[:20] + "\n" + testKey(2)[20:]),
		"key huge":            key(strings.Repeat("A", 4096)),
		"endpoint no port":    endpoint("1.2.3.4"),
		"endpoint port 0":     endpoint("1.2.3.4:0"),
		"endpoint port big":   endpoint("1.2.3.4:65536"),
		"endpoint port zero":  endpoint("1.2.3.4:051820"),
		"endpoint name":       endpoint("example.com:51820"),
		"endpoint localhost":  endpoint("localhost:51820"),
		"endpoint loopback":   endpoint("127.0.0.1:51820"),
		"endpoint private":    endpoint("10.0.0.1:51820"),
		"endpoint shared":     endpoint("100.64.0.1:51820"),
		"endpoint metadata":   endpoint("169.254.169.254:80"),
		"endpoint unspec":     endpoint("0.0.0.0:51820"),
		"endpoint broadcast":  endpoint("255.255.255.255:51820"),
		"endpoint multicast":  endpoint("224.0.0.1:51820"),
		"endpoint docs":       endpoint("203.0.113.5:51820"),
		"endpoint v6 local":   endpoint("[::1]:51820"),
		"endpoint v6 ula":     endpoint("[fc00::1]:51820"),
		"endpoint v6 zone":    endpoint("[fe80::1%eth0]:51820"),
		"endpoint v6 mapped":  endpoint("[::ffff:1.2.3.4]:51820"),
		"endpoint v6 long":    endpoint("[2001:4860:0:0::8888]:51820"),
		"endpoint v6 bare":    endpoint("2001:4860::8888:51820"),
		"endpoint trailing":   endpoint("1.2.3.4:51820 "),
		"endpoint newline":    endpoint("1.2.3.4:51820\n"),
		"endpoint injection":  endpoint("1.2.3.4:51820;reboot"),
		"endpoint command":    endpoint("$(reboot):51820"),
		"endpoint huge":       endpoint(strings.Repeat("1", 1000) + ":51820"),
		"allowed none":        allowed(),
		"allowed two":         allowed("10.210.3.1/32", "10.210.3.2/32"),
		"allowed no prefix":   allowed("10.210.3.1"),
		"allowed /31":         allowed("10.210.3.0/31"),
		"allowed /24":         allowed("10.210.3.0/24"),
		"allowed everything":  allowed("0.0.0.0/0"),
		"allowed v6 default":  allowed("::/0"),
		"allowed v6":          allowed("fd00::1/128"),
		"allowed network":     allowed("10.210.3.0/32"),
		"allowed broadcast":   allowed("10.210.3.255/32"),
		"allowed other range": allowed("10.210.4.9/32"),
		"allowed public":      allowed("8.8.8.8/32"),
		"allowed own":         allowed("10.210.3.7/32"),
		"allowed peer's":      allowed("10.210.3.9/32"),
		"allowed zero lead":   allowed("10.210.3.01/32"),
		"keepalive negative":  keepalive(durationpb.New(-time.Second)),
		"keepalive too long":  keepalive(durationpb.New(MaxKeepalive + time.Second)),
		"keepalive fraction":  keepalive(durationpb.New(1500 * time.Millisecond)),
		"keepalive invalid":   keepalive(&durationpb.Duration{Seconds: 1 << 62}),
		"keepalive mixed":     keepalive(&durationpb.Duration{Seconds: 1, Nanos: -1}),
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			message := validPeers()
			change(message)
			_, err := Validate(message, ownKey)
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("accepted, or refused for another reason: %v", err)
			}
			// A refusal names a position, never what it received.
			text := err.Error()
			for _, wire := range message.GetPeers() {
				for _, value := range append([]string{wire.GetNodeId(), wire.GetPublicKey(), wire.GetEndpoint()}, wire.GetAllowedIps()...) {
					if len(value) >= 6 && strings.Contains(text, value) {
						t.Fatalf("the refusal shows %q: %s", value, text)
					}
				}
			}
			if local := message.GetLocalAddress(); len(local) >= 6 && strings.Contains(text, local) {
				t.Fatalf("the refusal shows the local address: %s", text)
			}
		})
	}
}

func TestValidateNeedsTheNodesOwnKeyAndASet(t *testing.T) {
	for _, own := range []string{"", "not a key", testKey(0)} {
		if _, err := Validate(validPeers(), own); !errors.Is(err, ErrInvalid) {
			t.Fatalf("own key %q accepted", own)
		}
	}
	if _, err := Validate(nil, ownKey); !errors.Is(err, ErrInvalid) {
		t.Fatal("no set accepted")
	}
}

// Fields this agent does not know, on the set or on a peer, never reach the disk; the caller's
// message keeps them, and what the disk holds reads back as the known fields alone.
func TestPeersAreKeptWithoutUnknownFields(t *testing.T) {
	dir := t.TempDir()
	message := validPeers()
	// Field 99, varint 7: what a later control plane could send and this agent cannot read.
	unknown := []byte{0x98, 0x06, 0x07}
	message.ProtoReflect().SetUnknown(unknown)
	message.GetPeers()[1].ProtoReflect().SetUnknown(unknown)
	if err := SavePeers(t.Context(), dir, message); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(message.ProtoReflect().GetUnknown(), unknown) || !bytes.Equal(message.GetPeers()[1].ProtoReflect().GetUnknown(), unknown) {
		t.Fatal("the caller's message lost its unknown fields")
	}
	data, err := statefile.Read(dir, PeersFile, maxPeersFileBytes)
	if err != nil {
		t.Fatal(err)
	}
	want, err := proto.MarshalOptions{Deterministic: true}.Marshal(validPeers())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, want) {
		t.Fatal("the kept set holds more than its known fields")
	}
	kept, _, err := LoadPeers(t.Context(), dir, ownKey)
	if err != nil || !proto.Equal(kept, validPeers()) {
		t.Fatalf("the kept set does not read back: %v", err)
	}
}

// An ended context writes nothing and reads nothing.
func TestPeersWaitForNothingOnceTheirContextEnded(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := SavePeers(ctx, dir, validPeers()); !errors.Is(err, context.Canceled) {
		t.Fatalf("saved with an ended context: %v", err)
	}
	if _, _, err := LoadPeers(t.Context(), dir, ownKey); !errors.Is(err, ErrNoPeers) {
		t.Fatalf("something was written: %v", err)
	}
	if err := SavePeers(t.Context(), dir, validPeers()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadPeers(ctx, dir, ownKey); !errors.Is(err, context.Canceled) {
		t.Fatalf("read with an ended context: %v", err)
	}
}

func TestPeersAreKeptAndCheckedAgainWhenRead(t *testing.T) {
	dir := t.TempDir()
	if _, _, err := LoadPeers(t.Context(), dir, ownKey); !errors.Is(err, ErrNoPeers) {
		t.Fatalf("no set yet: %v", err)
	}
	message := validPeers()
	if err := SavePeers(t.Context(), dir, message); err != nil {
		t.Fatal(err)
	}
	kept, config, err := LoadPeers(t.Context(), dir, ownKey)
	if err != nil {
		t.Fatal(err)
	}
	if !proto.Equal(kept, message) || config.Version != 5 || len(config.Peers) != 3 {
		t.Fatal("the kept set is not the applied one")
	}
	// Read with another node key that one of the peers holds: refused, as from the control plane.
	if _, _, err := LoadPeers(t.Context(), dir, testKey(2)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a set naming the node's own key was read back: %v", err)
	}
	// A set changed on disk to route everything to a peer is refused when read.
	tampered := validPeers()
	tampered.Peers[0].AllowedIps = []string{"0.0.0.0/0"}
	data, err := proto.Marshal(tampered)
	if err != nil {
		t.Fatal(err)
	}
	if err := statefile.Write(dir, PeersFile, data); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadPeers(t.Context(), dir, ownKey); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a tampered set was read back: %v", err)
	}
	if err := statefile.Write(dir, PeersFile, []byte("\xff\xff\xff not protobuf")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadPeers(t.Context(), dir, ownKey); !errors.Is(err, ErrInvalid) {
		t.Fatalf("garbage was read back: %v", err)
	}
}

func FuzzValidate(f *testing.F) {
	seed, err := proto.Marshal(validPeers())
	if err != nil {
		f.Fatal(err)
	}
	f.Add(seed)
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, data []byte) {
		message := &agentv1.ConfigurePeers{}
		if proto.Unmarshal(data, message) != nil {
			return
		}
		config, err := Validate(message, ownKey)
		if err != nil {
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("refused without ErrInvalid: %v", err)
			}
			return
		}
		// Whatever passes holds every invariant of ADR 0033.
		network := config.Address.Masked()
		if config.Version == 0 || config.ListenPort != ListenPort || config.Address.Bits() != 24 || !hostOf(network, config.Address.Addr()) || len(config.Peers) > MaxPeers {
			t.Fatalf("accepted %+v", config)
		}
		own, _ := decodeKey(ownKey)
		if !oracleInPrivateSpace(network.Addr()) {
			t.Fatalf("accepted a range outside private space: %v", network)
		}
		keys, hosts := map[[32]byte]bool{own: true}, map[netip.Addr]bool{config.Address.Addr(): true}
		ids := map[string]bool{}
		for _, peer := range config.Peers {
			if keys[peer.PublicKey] || hosts[peer.AllowedIP] || !hostOf(network, peer.AllowedIP) || peer.Keepalive < 0 || peer.Keepalive > MaxKeepalive {
				t.Fatalf("accepted peer %+v", peer)
			}
			if peer.Endpoint.IsValid() && !oracleRoutable(peer.Endpoint) {
				t.Fatalf("accepted endpoint %v", peer.Endpoint)
			}
			if ids[peer.NodeID] || !oracleNodeID.MatchString(peer.NodeID) || peer.PublicKey == ([32]byte{}) || peer.Keepalive%time.Second != 0 {
				t.Fatalf("accepted peer %+v", peer)
			}
			keys[peer.PublicKey], hosts[peer.AllowedIP], ids[peer.NodeID] = true, true, true
		}
	})
}

// The fuzz oracle's own view of ADR 0033, written apart from the validator's: a lowercase UUID,
// a range in private space, and endpoints that are globally routable unicast addresses.
var (
	oracleNodeID  = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	oraclePrivate = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("100.64.0.0/10"),
	}
	// Special-purpose ranges the standard library does not classify: shared, reserved,
	// documentation, benchmarking, 6to4 relay, IPv6 transition and site-local.
	oracleSpecial = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("64:ff9b::/96"),
		netip.MustParsePrefix("64:ff9b:1::/48"), netip.MustParsePrefix("100::/64"),
		netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("fec0::/10"),
	}
)

func oracleInPrivateSpace(address netip.Addr) bool {
	for _, block := range oraclePrivate {
		if block.Contains(address) {
			return true
		}
	}
	return false
}

func oracleRoutable(endpoint netip.AddrPort) bool {
	address := endpoint.Addr()
	if endpoint.Port() == 0 || address.Zone() != "" || address.Is4In6() || !address.IsGlobalUnicast() || address.IsPrivate() {
		return false
	}
	for _, block := range oracleSpecial {
		if block.Contains(address) {
			return false
		}
	}
	return true
}

// The oracle itself refuses each class of endpoint ADR 0033 forbids, so a regression of the
// validator that let one through would fail the fuzzer.
func TestFuzzOracleRefusesEveryForbiddenEndpoint(t *testing.T) {
	for _, text := range []string{
		"0.0.0.1:51820", "10.0.0.2:51820", "100.64.0.2:51820", "127.0.0.1:51820", "169.254.1.1:51820",
		"172.16.0.2:51820", "192.0.2.1:51820", "192.168.1.1:51820", "198.18.0.1:51820",
		"198.51.100.1:51820", "203.0.113.1:51820", "224.0.0.2:51820", "240.0.0.1:51820",
		"255.255.255.255:51820", "[::1]:51820", "[::]:51820", "[fc00::1]:51820", "[fe80::1]:51820",
		"[ff02::1]:51820", "[2001:db8::1]:51820", "[::ffff:1.2.3.4]:51820", "[64:ff9b::1.2.3.4]:51820",
		"1.2.3.4:0",
	} {
		if oracleRoutable(netip.MustParseAddrPort(text)) {
			t.Errorf("the oracle accepts %s", text)
		}
	}
	for _, text := range []string{"1.2.3.4:51820", "[2001:4860::8888]:40000"} {
		if !oracleRoutable(netip.MustParseAddrPort(text)) {
			t.Errorf("the oracle refuses %s", text)
		}
	}
}

// pooledPeers is validPeers with the container pool of ADR 0034: each peer's second allowed IP is
// the /21 of the pool its host number names.
func pooledPeers() *agentv1.ConfigurePeers {
	message := validPeers()
	message.ContainerPool = "10.216.0.0/13"
	blocks := map[string]string{"10.210.3.1/32": "10.216.8.0/21", "10.210.3.9/32": "10.216.72.0/21", "10.210.3.254/32": "10.223.240.0/21"}
	for _, peer := range message.Peers {
		peer.AllowedIps = append(peer.AllowedIps, blocks[peer.AllowedIps[0]])
	}
	return message
}

func TestValidateAcceptsAContainerPool(t *testing.T) {
	config, err := Validate(pooledPeers(), ownKey)
	if err != nil {
		t.Fatal(err)
	}
	if config.ContainerPool != netip.MustParsePrefix("10.216.0.0/13") || config.Block() != netip.MustParsePrefix("10.216.56.0/21") {
		t.Fatalf("pool %v, own block %v", config.ContainerPool, config.Block())
	}
	for index, want := range []string{"10.216.8.0/21", "10.216.72.0/21", "10.223.240.0/21"} {
		if got := config.Peers[index].Block; got != netip.MustParsePrefix(want) {
			t.Fatalf("peer %d block %v, want %s", index, got, want)
		}
	}
	// Without a pool, no block anywhere.
	plain, err := Validate(validPeers(), ownKey)
	if err != nil || plain.ContainerPool.IsValid() || plain.Block().IsValid() || plain.Peers[0].Block.IsValid() {
		t.Fatalf("plain set %+v, %v", plain, err)
	}
}

func TestValidateRefusesAContainerPoolADR0034DoesNotAllow(t *testing.T) {
	pool := func(value string) func(*agentv1.ConfigurePeers) {
		return func(m *agentv1.ConfigurePeers) { m.ContainerPool = value }
	}
	allowed := func(values ...string) func(*agentv1.ConfigurePeers) {
		return func(m *agentv1.ConfigurePeers) { m.Peers[0].AllowedIps = values }
	}
	// inPool moves the set to another pool, each peer's block with it, so that only the pool itself
	// can be refused.
	inPool := func(value string) func(*agentv1.ConfigurePeers) {
		return func(m *agentv1.ConfigurePeers) {
			m.ContainerPool = value
			for _, peer := range m.Peers {
				host := netip.MustParsePrefix(peer.AllowedIps[0]).Addr()
				peer.AllowedIps[1] = BlockOf(netip.MustParsePrefix(value), host).String()
			}
		}
	}
	cases := map[string]func(*agentv1.ConfigurePeers){
		"a /12":                 pool("10.208.0.0/12"),
		"a /14":                 pool("10.216.0.0/14"),
		"not aligned":           pool("10.217.0.0/13"),
		"public":                inPool("8.0.0.0/13"),
		"over the mesh range":   inPool("10.208.0.0/13"),
		"leading zeros":         pool("010.216.0.0/13"),
		"trailing space":        pool("10.216.0.0/13 "),
		"IPv6":                  pool("fd00::/13"),
		"IPv4-mapped":           pool("::ffff:10.216.0.0/109"),
		"injection":             pool("10.216.0.0/13;flush ruleset"),
		"oversized":             pool(strings.Repeat("1", 4096)),
		"no block":              allowed("10.210.3.1/32"),
		"another peer's block":  allowed("10.210.3.1/32", "10.216.16.0/21"),
		"the node's own block":  allowed("10.210.3.1/32", "10.216.56.0/21"),
		"block first":           allowed("10.216.8.0/21", "10.210.3.1/32"),
		"three allowed IPs":     allowed("10.210.3.1/32", "10.216.8.0/21", "10.216.8.0/21"),
		"a /20 block":           allowed("10.210.3.1/32", "10.216.0.0/20"),
		"block not canonical":   allowed("10.210.3.1/32", "10.216.008.0/21"),
		"block outside pool":    allowed("10.210.3.1/32", "10.224.8.0/21"),
		"the whole pool":        allowed("10.210.3.1/32", "10.216.0.0/13"),
		"block without a pool":  func(m *agentv1.ConfigurePeers) { m.ContainerPool = "" },
		"default route instead": allowed("10.210.3.1/32", "0.0.0.0/0"),
	}
	moved := pooledPeers()
	inPool("172.16.0.0/13")(moved)
	if _, err := Validate(moved, ownKey); err != nil {
		t.Fatalf("a set moved to another private pool was refused: %v", err)
	}
	for name, mutate := range cases {
		message := pooledPeers()
		mutate(message)
		if _, err := Validate(message, ownKey); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: accepted (%v)", name, err)
		} else if strings.Contains(err.Error(), "10.216") || strings.Contains(err.Error(), "flush") {
			t.Errorf("%s: the refusal names a value: %v", name, err)
		}
	}
}

func TestBlockOfNumbersBlocksByHost(t *testing.T) {
	pool := netip.MustParsePrefix("10.216.0.0/13")
	for host, want := range map[string]string{"10.210.0.1": "10.216.8.0/21", "10.210.0.2": "10.216.16.0/21", "10.210.0.254": "10.223.240.0/21"} {
		if got := BlockOf(pool, netip.MustParseAddr(host)); got != netip.MustParsePrefix(want) || !pool.Contains(got.Addr()) {
			t.Errorf("BlockOf(%s) = %v, want %s", host, got, want)
		}
	}
}

func TestAContainerPoolIsKept(t *testing.T) {
	dir := t.TempDir()
	if err := SavePeers(t.Context(), dir, pooledPeers()); err != nil {
		t.Fatal(err)
	}
	kept, config, err := LoadPeers(t.Context(), dir, ownKey)
	if err != nil || kept.GetContainerPool() != "10.216.0.0/13" || config.Peers[0].Block != netip.MustParsePrefix("10.216.8.0/21") {
		t.Fatalf("kept %v, %+v, %v", kept, config, err)
	}
}
