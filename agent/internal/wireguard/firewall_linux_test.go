//go:build linux

package wireguard

import (
	"bytes"
	"context"
	"errors"
	"net/netip"
	"testing"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

// The rules decide for shipkeep0 alone, and close it: replies and ping in, nothing else in,
// nothing forwarded either way.
func TestFirewallRulesOpenOnlyRepliesAndPingOnTheMeshInterface(t *testing.T) {
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	chains := firewallChains(table, nil, nil)
	want := map[string][]expr.VerdictKind{
		"input":   {expr.VerdictAccept, expr.VerdictAccept, expr.VerdictDrop},
		"forward": {expr.VerdictDrop, expr.VerdictDrop},
	}
	if len(chains) != len(want) {
		t.Fatalf("%d chains", len(chains))
	}
	name := append([]byte(Interface), make([]byte, 16-len(Interface))...)
	for _, chain := range chains {
		verdicts, ok := want[chain.chain.Name]
		if !ok || len(chain.rules) != len(verdicts) {
			t.Fatalf("chain %s with %d rules", chain.chain.Name, len(chain.rules))
		}
		if chain.chain.Policy == nil || *chain.chain.Policy != nftables.ChainPolicyAccept || chain.chain.Type != nftables.ChainTypeFilter {
			t.Fatalf("chain %s is not a filter chain that leaves other interfaces alone", chain.chain.Name)
		}
		for index, rule := range chain.rules {
			// Every rule starts by matching shipkeep0, by its whole name.
			meta, isMeta := rule[0].(*expr.Meta)
			cmp, isCmp := rule[1].(*expr.Cmp)
			if !isMeta || !isCmp || cmp.Op != expr.CmpOpEq || !bytes.Equal(cmp.Data, name) {
				t.Fatalf("%s rule %d does not match the mesh interface", chain.chain.Name, index)
			}
			if chain.chain.Name == "input" && meta.Key != expr.MetaKeyIIFNAME {
				t.Fatalf("input rule %d matches %v", index, meta.Key)
			}
			last, isVerdict := rule[len(rule)-1].(*expr.Verdict)
			if !isVerdict || last.Kind != verdicts[index] {
				t.Fatalf("%s rule %d ends with %#v", chain.chain.Name, index, rule[len(rule)-1])
			}
		}
	}
	// The ping rule takes ICMP echo requests only.
	ping := chains[0].rules[1]
	if typ, ok := ping[5].(*expr.Cmp); !ok || !bytes.Equal(typ.Data, []byte{icmpEchoRequest}) {
		t.Fatal("the second input rule is not ICMP echo")
	}
	forward := chains[1].rules
	in, inOK := forward[0][0].(*expr.Meta)
	out, outOK := forward[1][0].(*expr.Meta)
	if !inOK || !outOK || in.Key != expr.MetaKeyIIFNAME || out.Key != expr.MetaKeyOIFNAME {
		t.Fatal("forwarding is not closed both ways")
	}
}

// A transaction wakes the keeper when it touches the mesh's table, or may have; changes to other
// tables, Docker's for example, do not. A set element names no table, so it counts.
func TestTouchesFirewallOnlyForTheMeshTable(t *testing.T) {
	mesh := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	other := &nftables.Table{Family: nftables.TableFamilyIPv4, Name: "filter"}
	sameNameOtherFamily := &nftables.Table{Family: nftables.TableFamilyIPv4, Name: FirewallTable}
	batch := func(events ...*nftables.MonitorEvent) *nftables.MonitorEvents {
		return &nftables.MonitorEvents{GeneratedBy: &nftables.MonitorEvent{Type: nftables.MonitorEventType(unix.NFT_MSG_NEWGEN)}, Changes: events}
	}
	cases := []struct {
		name  string
		batch *nftables.MonitorEvents
		want  bool
	}{
		{"table deleted", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeDelTable, Data: mesh}), true},
		{"table made dormant", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewTable, Data: &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable, Flags: 1}}), true},
		{"chain added", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewChain, Data: &nftables.Chain{Name: "sneak", Table: mesh}}), true},
		{"rule inserted", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewRule, Data: &nftables.Rule{Table: mesh}}), true},
		{"set added", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewSet, Data: &nftables.Set{Table: mesh}}), true},
		{"event not read", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewRule, Error: errors.New("bad attribute")}), true},
		{"notifications lost", &nftables.MonitorEvents{GeneratedBy: &nftables.MonitorEvent{Type: nftables.MonitorEventTypeOOB, Error: errors.New("no buffer space")}}, true},
		{"after Docker's rules", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewRule, Data: &nftables.Rule{Table: other}}), false},
		{"another family's table of that name", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeDelTable, Data: sameNameOtherFamily}), false},
		{"set element added", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewSetElem, Data: []nftables.SetElement{}}), true},
		{"set element deleted", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeDelSetElem, Data: []nftables.SetElement{}}), true},
		{"empty transaction", batch(), false},
	}
	for _, c := range cases {
		if got := touchesFirewall(c.batch); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The comparison sees a rule's every byte: a drop turned into an accept, or another interface.
func TestSameExprsComparesTheNetlinkForm(t *testing.T) {
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	drop := firewallChains(table, nil, nil)[0].rules[2]
	if !sameExprs(drop, firewallChains(table, nil, nil)[0].rules[2]) {
		t.Fatal("a rule differs from itself")
	}
	accept := join(onInterface(expr.MetaKeyIIFNAME), verdict(expr.VerdictAccept))
	if sameExprs(drop, accept) {
		t.Fatal("drop and accept compare equal")
	}
	other := []expr.Any{&expr.Meta{Key: expr.MetaKeyIIFNAME, Register: 1}, &expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: append([]byte("eth0"), make([]byte, 12)...)}, &expr.Verdict{Kind: expr.VerdictDrop}}
	if sameExprs(drop, other) || sameExprs(drop, drop[:2]) {
		t.Fatal("another interface, or a shorter rule, compares equal")
	}
}

// A private part the table cannot take is refused before anything reaches the kernel: no panic, and
// an error that says why.
func TestSetFirewallRefusesAPrivatePartThatIsNotIPv4(t *testing.T) {
	good := func() *Private {
		return &Private{
			Pool: netip.MustParsePrefix("10.216.0.0/13"), Block: netip.MustParsePrefix("10.216.56.0/21"),
			Pairs:     [][2]netip.Prefix{{netip.MustParsePrefix("10.216.8.0/27"), netip.MustParsePrefix("10.216.56.0/27")}},
			Upstreams: []AllowedUpstream{{Source: netip.MustParseAddr("10.210.7.2"), Target: netip.MustParseAddrPort("10.216.56.2:8081")}},
		}
	}
	if err := good().check(); err != nil {
		t.Fatalf("a valid part refused: %v", err)
	}
	if err := (&Private{}).check(); err != nil {
		t.Fatalf("an empty part refused: %v", err)
	}
	ipv6 := netip.MustParsePrefix("fd00::/64")
	cases := map[string]func(*Private){
		"an IPv6 pool":               func(p *Private) { p.Pool = ipv6 },
		"an IPv6 block":              func(p *Private) { p.Block = netip.MustParsePrefix("fd00::/120") },
		"an invalid block":           func(p *Private) { p.Block = netip.PrefixFrom(netip.MustParseAddr("10.216.56.0"), 33) },
		"a zero pair source":         func(p *Private) { p.Pairs[0][0] = netip.Prefix{} },
		"an IPv6 pair destination":   func(p *Private) { p.Pairs[0][1] = ipv6 },
		"a mapped pair source":       func(p *Private) { p.Pairs[0][0] = netip.PrefixFrom(netip.MustParseAddr("::ffff:10.216.8.0"), 123) },
		"a zero upstream source":     func(p *Private) { p.Upstreams[0].Source = netip.Addr{} },
		"an IPv6 upstream source":    func(p *Private) { p.Upstreams[0].Source = netip.MustParseAddr("fd00::2") },
		"a mapped upstream source":   func(p *Private) { p.Upstreams[0].Source = netip.MustParseAddr("::ffff:10.210.7.2") },
		"an IPv6 upstream target":    func(p *Private) { p.Upstreams[0].Target = netip.MustParseAddrPort("[fd00::2]:8081") },
		"a zero upstream target":     func(p *Private) { p.Upstreams[0].Target = netip.AddrPort{} },
		"an upstream without a port": func(p *Private) { p.Upstreams[0].Target = netip.MustParseAddrPort("10.216.56.2:0") },
	}
	for name, spoil := range cases {
		private := good()
		spoil(private)
		if err := SetFirewall(t.Context(), private); !errors.Is(err, errNotIPv4) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// An element listed twice is written once, as the kernel keeps it: otherwise the table would never
// read as intact, and be written again at every check.
func TestFirewallSetsWriteAnElementOnce(t *testing.T) {
	pair := [2]netip.Prefix{netip.MustParsePrefix("10.216.8.0/27"), netip.MustParsePrefix("10.216.56.0/27")}
	upstream := AllowedUpstream{Source: netip.MustParseAddr("10.210.7.2"), Target: netip.MustParseAddrPort("10.216.56.2:8081")}
	other := AllowedUpstream{Source: netip.MustParseAddr("10.210.7.3"), Target: upstream.Target}
	sets := firewallSets(&nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}, &Private{
		Pairs:     [][2]netip.Prefix{pair, pair, {pair[1], pair[0]}},
		Upstreams: []AllowedUpstream{upstream, other, upstream},
	})
	if len(sets[0].elements) != 2 || len(sets[1].elements) != 2 {
		t.Fatalf("%d pairs and %d upstreams written", len(sets[0].elements), len(sets[1].elements))
	}
}

// An ended context sends nothing to the kernel, and says why.
func TestSetFirewallDoesNothingOnceItsContextEnded(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := SetFirewall(ctx, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("SetFirewall with an ended context: %v", err)
	}
}
