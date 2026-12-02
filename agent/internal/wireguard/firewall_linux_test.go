//go:build linux

package wireguard

import (
	"bytes"
	"testing"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
)

// The rules decide for shipkeep0 alone, and close it: replies and ping in, nothing else in,
// nothing forwarded either way.
func TestFirewallRulesOpenOnlyRepliesAndPingOnTheMeshInterface(t *testing.T) {
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	chains := firewallChains(table)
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
