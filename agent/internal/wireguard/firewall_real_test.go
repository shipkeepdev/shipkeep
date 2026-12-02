//go:build integration && linux

package wireguard

import (
	"net"
	"os"
	"testing"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
)

// throwawayNamespace skips unless the test runs as root in a network namespace made for it: with
// SHIPKEEP_IT_NETNS=1, and nothing in it but the loopback interface (`unshare --net`, or a
// container without a network). It never changes the firewall of a real machine.
func throwawayNamespace(t *testing.T) {
	t.Helper()
	if os.Getenv("SHIPKEEP_IT_NETNS") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a network namespace of its own: SHIPKEEP_IT_NETNS=1 unshare --net")
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	if len(interfaces) != 1 || interfaces[0].Name != "lo" {
		t.Fatalf("refusing to run: this network namespace has %d interfaces, not only lo", len(interfaces))
	}
}

func meshRules(t *testing.T, conn *nftables.Conn) map[string]int {
	t.Helper()
	tables, err := conn.ListTablesOfFamily(nftables.TableFamilyINet)
	if err != nil {
		t.Fatal(err)
	}
	var table *nftables.Table
	for _, candidate := range tables {
		if candidate.Name == FirewallTable {
			table = candidate
		}
	}
	if table == nil {
		return nil
	}
	chains, err := conn.ListChainsOfTableFamily(nftables.TableFamilyINet)
	if err != nil {
		t.Fatal(err)
	}
	rules := map[string]int{}
	for _, chain := range chains {
		if chain.Table.Name != FirewallTable {
			continue
		}
		if chain.Policy == nil || *chain.Policy != nftables.ChainPolicyAccept || chain.Hooknum == nil {
			t.Fatalf("chain %s is not a base chain that accepts by default", chain.Name)
		}
		got, err := conn.GetRules(table, chain)
		if err != nil {
			t.Fatal(err)
		}
		rules[chain.Name] = len(got)
	}
	return rules
}

func TestRealFirewallIsSetWholeAndComesBackAfterAChange(t *testing.T) {
	throwawayNamespace(t)
	conn, err := nftables.New()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]int{"input": 3, "forward": 2}
	check := func(when string) {
		t.Helper()
		got := meshRules(t, conn)
		if len(got) != len(want) || got["input"] != want["input"] || got["forward"] != want["forward"] {
			t.Fatalf("%s: rules per chain %v, want %v", when, got, want)
		}
	}
	// On a fresh server: no table yet.
	if err := SetFirewall(); err != nil {
		t.Fatal(err)
	}
	check("first setting")
	// Again: the same table, not a second copy of its rules.
	if err := SetFirewall(); err != nil {
		t.Fatal(err)
	}
	check("second setting")

	// Someone adds a rule that accepts everything on shipkeep0, in the agent's table.
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	chains, err := conn.ListChainsOfTableFamily(nftables.TableFamilyINet)
	if err != nil {
		t.Fatal(err)
	}
	for _, chain := range chains {
		if chain.Table.Name == FirewallTable && chain.Name == "input" {
			conn.InsertRule(&nftables.Rule{Table: table, Chain: chain, Exprs: []expr.Any{&expr.Verdict{Kind: expr.VerdictAccept}}})
		}
	}
	if err := conn.Flush(); err != nil {
		t.Fatal(err)
	}
	if got := meshRules(t, conn); got["input"] != 4 {
		t.Fatalf("the change did not land: %v", got)
	}
	if err := SetFirewall(); err != nil {
		t.Fatal(err)
	}
	check("after a changed table")

	// Someone deletes the table.
	conn.DelTable(table)
	if err := conn.Flush(); err != nil {
		t.Fatal(err)
	}
	if got := meshRules(t, conn); got != nil {
		t.Fatalf("the table is still there: %v", got)
	}
	if err := SetFirewall(); err != nil {
		t.Fatal(err)
	}
	check("after a deleted table")
}
