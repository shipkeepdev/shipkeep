package wireguard

import (
	"net/netip"
	"slices"
)

// MaxPrivatePrefixes bounds the networks a server reports in its facts (ADR 0037).
const MaxPrivatePrefixes = 64

// PrivatePrefixes is what a server reports of its networks in its facts, for the control plane to
// give its organization a range that none of them overlaps (ADR 0037): the part of each IPv4
// network that lies in private or shared space, where a pool lies, as a canonical CIDR. A network
// inside another, or seen twice, is reported once. They come in address order, and only the lowest
// MaxPrivatePrefixes are kept. A default route is left out, as the mesh's own check leaves it out,
// and so is anything that is not a valid IPv4 prefix.
func PrivatePrefixes(networks []netip.Prefix) []string {
	var found []netip.Prefix
	for _, network := range networks {
		if !network.IsValid() || !network.Addr().Is4() || network.Bits() == 0 {
			continue
		}
		network = network.Masked()
		for _, block := range privateBlocks {
			if !network.Overlaps(block) {
				continue
			}
			// Aligned prefixes that overlap are nested: the narrower one is their intersection.
			if network.Bits() >= block.Bits() {
				found = append(found, network)
			} else {
				found = append(found, block)
			}
		}
	}
	// In address order, and the wider of two at the same address first, so that a network inside
	// another follows it.
	slices.SortFunc(found, func(a, b netip.Prefix) int {
		if order := a.Addr().Compare(b.Addr()); order != 0 {
			return order
		}
		return a.Bits() - b.Bits()
	})
	reported := make([]string, 0, min(len(found), MaxPrivatePrefixes))
	var last netip.Prefix
	for _, prefix := range found {
		if len(reported) == MaxPrivatePrefixes {
			break
		}
		if last.IsValid() && last.Bits() <= prefix.Bits() && last.Contains(prefix.Addr()) {
			continue
		}
		reported = append(reported, prefix.String())
		last = prefix
	}
	return reported
}
