//go:build linux

package wireguard

import (
	"errors"
	"net/netip"
	"slices"
	"testing"

	"github.com/jsimonetti/rtnetlink/v2"
	"golang.org/x/sys/unix"
)

func addressMessage(index uint32, ip string, bits uint8) rtnetlink.AddressMessage {
	return rtnetlink.AddressMessage{Family: unix.AF_INET, PrefixLength: bits, Index: index, Attributes: &rtnetlink.AddressAttributes{Address: netip.MustParseAddr(ip).AsSlice()}}
}

func routeMessage(out uint32, dst string, bits uint8) rtnetlink.RouteMessage {
	return rtnetlink.RouteMessage{Family: unix.AF_INET, DstLength: bits, Attributes: rtnetlink.RouteAttributes{Dst: netip.MustParseAddr(dst).AsSlice(), OutIface: out}}
}

// A kernel whose routes cannot be listed: the addresses already read stay, with the error.
func TestNetworksKeepsTheAddressesWhenTheRoutesCannotBeListed(t *testing.T) {
	failed := errors.New("route dump interrupted")
	addresses := func() ([]rtnetlink.AddressMessage, error) {
		return []rtnetlink.AddressMessage{addressMessage(2, "10.210.0.7", 16), addressMessage(9, "10.220.5.1", 24)}, nil
	}
	held, err := networks(9, addresses, func() ([]rtnetlink.RouteMessage, error) { return nil, failed })
	if !errors.Is(err, failed) || !slices.Equal(held, []netip.Prefix{netip.MustParsePrefix("10.210.0.0/16")}) {
		t.Fatalf("held %v, err %v", held, err)
	}
	// Both listed: the addresses and the routes, shipkeep0's (index 9) and a default route left out.
	routes := func() ([]rtnetlink.RouteMessage, error) {
		return []rtnetlink.RouteMessage{routeMessage(2, "192.168.50.0", 24), routeMessage(9, "10.216.0.0", 13), routeMessage(2, "0.0.0.0", 0)}, nil
	}
	held, err = networks(9, addresses, routes)
	if err != nil || !slices.Equal(held, []netip.Prefix{netip.MustParsePrefix("10.210.0.0/16"), netip.MustParsePrefix("192.168.50.0/24")}) {
		t.Fatalf("held %v, err %v", held, err)
	}
	// Addresses that cannot be listed: nothing, and the error.
	if held, err := networks(9, func() ([]rtnetlink.AddressMessage, error) { return nil, failed }, routes); !errors.Is(err, failed) || held != nil {
		t.Fatalf("held %v, err %v", held, err)
	}
}

// A conflict the addresses show stands even when the routes could not be listed: the mesh's check
// then takes shipkeep0 down at once, instead of waiting for a listing that succeeds. Without one,
// the listing's error is returned.
func TestConflictStandsWhenTheRoutesCannotBeListed(t *testing.T) {
	failed := errors.New("route dump interrupted")
	lan := []netip.Prefix{netip.MustParsePrefix("10.210.0.0/16")}
	mesh := netip.MustParsePrefix("10.210.0.0/24")
	if found, err := conflict(lan, failed, mesh, netip.Prefix{}); !found || err != nil {
		t.Fatalf("found %v, err %v", found, err)
	}
	if found, err := conflict(lan, failed, netip.MustParsePrefix("10.211.0.0/24"), netip.Prefix{}); found || !errors.Is(err, failed) {
		t.Fatalf("found %v, err %v", found, err)
	}
	if found, err := conflict(lan, nil, netip.MustParsePrefix("10.211.0.0/24"), netip.Prefix{}); found || err != nil {
		t.Fatalf("found %v, err %v", found, err)
	}
	// The server's own environments' networks, inside its block, are not a conflict (ADR 0034).
	own := []netip.Prefix{netip.MustParsePrefix("10.216.8.0/27")}
	pool, block := netip.MustParsePrefix("10.216.0.0/13"), netip.MustParsePrefix("10.216.8.0/21")
	if found, err := conflict(own, nil, pool, block); found || err != nil {
		t.Fatalf("found %v, err %v", found, err)
	}
	if found, err := conflict(own, nil, pool, netip.Prefix{}); !found || err != nil {
		t.Fatalf("found %v, err %v", found, err)
	}
}
