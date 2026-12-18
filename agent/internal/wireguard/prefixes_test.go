package wireguard

import (
	"math/rand/v2"
	"net/netip"
	"slices"
	"strconv"
	"testing"
)

func prefixes(texts ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(texts))
	for _, text := range texts {
		out = append(out, netip.MustParsePrefix(text))
	}
	return out
}

// A server reports its networks in private and shared space, each once, in address order: the
// control plane chooses its organization's range around them (ADR 0037).
func TestPrivatePrefixesKeepsPrivateAndSharedSpaceInAddressOrder(t *testing.T) {
	got := PrivatePrefixes(prefixes(
		"192.168.1.17/24", // an address: its network
		"10.0.0.0/16",
		"172.17.0.1/16",
		"100.100.0.0/16",   // Tailscale, inside the shared range
		"10.0.0.0/16",      // twice
		"192.168.1.128/25", // inside another
	))
	want := []string{"10.0.0.0/16", "100.100.0.0/16", "172.17.0.0/16", "192.168.1.0/24"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// What cannot overlap a pool is left out: public, loopback, link-local and multicast networks,
// IPv6, an IPv4 network written as IPv6, a default route and a prefix that is not one.
func TestPrivatePrefixesLeavesOutWhatNoPoolOverlaps(t *testing.T) {
	got := PrivatePrefixes(append(prefixes(
		"8.8.8.0/24", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "11.0.0.0/8", "100.128.0.0/9",
		"172.32.0.0/11", "192.169.0.0/16", "fd00::/8", "::ffff:10.0.0.0/104", "::/0", "0.0.0.0/0",
	), netip.Prefix{}, netip.PrefixFrom(netip.MustParseAddr("10.1.2.3"), 33)))
	if len(got) != 0 {
		t.Fatalf("reported %v", got)
	}
}

// A network wider than a block of private space, a VPN's half of the internet for example,
// overlaps every range of that block: the block is reported, as the mesh's own check finds it.
func TestPrivatePrefixesReportsTheBlocksAWiderNetworkHolds(t *testing.T) {
	got := PrivatePrefixes(prefixes("0.0.0.0/1", "128.0.0.0/1"))
	want := []string{"10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if got := PrivatePrefixes(prefixes("10.0.0.0/7", "172.0.0.0/10", "100.0.0.0/8")); !slices.Equal(got, []string{"10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12"}) {
		t.Fatalf("clipped %v", got)
	}
}

// A server with thousands of networks reports 64, the lowest: those of the default pool's
// neighbourhood come first.
func TestPrivatePrefixesReportsAtMost64TheLowest(t *testing.T) {
	many := make([]netip.Prefix, 0, 40*256)
	for third := range 256 {
		for second := range 40 {
			many = append(many, netip.MustParsePrefix("10."+strconv.Itoa(second)+"."+strconv.Itoa(third)+".0/24"))
		}
	}
	random := rand.New(rand.NewPCG(1, 2)) //nolint:gosec // a seeded generator keeps the case reproducible
	random.Shuffle(len(many), func(i, j int) { many[i], many[j] = many[j], many[i] })
	got := PrivatePrefixes(many)
	if len(got) != MaxPrivatePrefixes || MaxPrivatePrefixes != 64 {
		t.Fatalf("%d prefixes reported, limit %d", len(got), MaxPrivatePrefixes)
	}
	if got[0] != "10.0.0.0/24" || got[63] != "10.0.63.0/24" {
		t.Fatalf("not the lowest: %s .. %s", got[0], got[63])
	}
	// The same network a million times is one.
	same := slices.Repeat(prefixes("10.210.0.0/16"), 1_000_000)
	if got := PrivatePrefixes(same); !slices.Equal(got, []string{"10.210.0.0/16"}) {
		t.Fatalf("got %v", got)
	}
}

// Whatever a server holds, what it reports is a short list of canonical, private, sorted and
// disjoint IPv4 prefixes, and, below the limit, every private address it holds is in one of them.
func TestPrivatePrefixesHoldsItsRulesForAnyNetworks(t *testing.T) {
	random := rand.New(rand.NewPCG(7, 11)) //nolint:gosec // a seeded generator keeps the cases reproducible
	for range 2000 {
		networks := make([]netip.Prefix, 0, 120)
		for range random.IntN(120) {
			var bytes [4]byte
			for i := range bytes {
				bytes[i] = byte(random.IntN(256)) //nolint:gosec // below 256
			}
			// Biased towards private space, where the rules matter.
			switch random.IntN(4) {
			case 0:
				bytes[0] = 10
			case 1:
				bytes[0], bytes[1] = 172, byte(16+random.IntN(16)) //nolint:gosec // below 256
			case 2:
				bytes[0], bytes[1] = 192, 168
			}
			networks = append(networks, netip.PrefixFrom(netip.AddrFrom4(bytes), random.IntN(33)))
		}
		got := PrivatePrefixes(networks)
		if len(got) > MaxPrivatePrefixes {
			t.Fatalf("%d prefixes", len(got))
		}
		parsed := make([]netip.Prefix, 0, len(got))
		for _, text := range got {
			prefix, err := netip.ParsePrefix(text)
			if err != nil || !prefix.Addr().Is4() || prefix != prefix.Masked() || prefix.String() != text {
				t.Fatalf("%q is not a canonical IPv4 prefix", text)
			}
			if !slices.ContainsFunc(privateBlocks, func(block netip.Prefix) bool {
				return block.Bits() <= prefix.Bits() && block.Contains(prefix.Addr())
			}) {
				t.Fatalf("%s is outside private space", prefix)
			}
			if n := len(parsed); n > 0 && (parsed[n-1].Overlaps(prefix) || parsed[n-1].Addr().Compare(prefix.Addr()) >= 0) {
				t.Fatalf("%s after %s: not sorted and disjoint", prefix, parsed[n-1])
			}
			parsed = append(parsed, prefix)
		}
		if len(got) == MaxPrivatePrefixes {
			continue
		}
		for _, network := range networks {
			if !network.IsValid() || network.Bits() == 0 {
				continue
			}
			for _, block := range privateBlocks {
				if !network.Overlaps(block) {
					continue
				}
				probe := network.Masked().Addr()
				if network.Bits() < block.Bits() {
					probe = block.Addr()
				}
				if !slices.ContainsFunc(parsed, func(prefix netip.Prefix) bool { return prefix.Contains(probe) }) {
					t.Fatalf("%s of %s is in none of %v", probe, network, got)
				}
			}
		}
	}
}
