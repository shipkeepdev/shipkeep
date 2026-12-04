//go:build linux

package wireguard

import (
	"bytes"
	"context"
	"errors"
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
// tables, Docker's for example, do not.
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
		{"set elements", batch(&nftables.MonitorEvent{Type: nftables.MonitorEventTypeNewSetElem, Data: []nftables.SetElement{}}), false},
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

// An ended context sends nothing to the kernel, and says why.
func TestSetFirewallDoesNothingOnceItsContextEnded(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := SetFirewall(ctx, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("SetFirewall with an ended context: %v", err)
	}
}
