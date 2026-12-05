//go:build integration && linux

package wireguard

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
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
		// The kernel's copy reads back as the agent's: an intact table is left alone.
		if intact, err := firewallIntact(conn, nil); err != nil || !intact {
			t.Fatalf("%s: intact %v, %v", when, intact, err)
		}
	}
	// On a fresh server: no table yet.
	if err := SetFirewall(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	check("first setting")
	// Again: the same table, not a second copy of its rules.
	if err := SetFirewall(t.Context(), nil); err != nil {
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
	if intact, err := firewallIntact(conn, nil); err != nil || intact {
		t.Fatalf("a changed table reads as intact: %v, %v", intact, err)
	}
	if err := SetFirewall(t.Context(), nil); err != nil {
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
	if err := SetFirewall(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	check("after a deleted table")
}

// makeDormant does what `nft add table inet shipkeep_mesh { flags dormant; }` does: the table
// stays, with its rules, and stops filtering. google/nftables always sends a table's flags as 0,
// so the test writes the netlink batch itself, as the library's Flush does.
func makeDormant(t *testing.T) {
	t.Helper()
	conn, err := netlink.Dial(unix.NETLINK_NETFILTER, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	header := func(family byte, resID uint16) []byte {
		return binary.BigEndian.AppendUint16([]byte{family, unix.NFNETLINK_V0}, resID)
	}
	encoder := netlink.NewAttributeEncoder()
	encoder.ByteOrder = binary.BigEndian
	encoder.String(unix.NFTA_TABLE_NAME, FirewallTable)
	encoder.Uint32(unix.NFTA_TABLE_FLAGS, unix.NFT_TABLE_F_DORMANT)
	attributes, err := encoder.Encode()
	if err != nil {
		t.Fatal(err)
	}
	messages := []netlink.Message{
		{Header: netlink.Header{Type: netlink.HeaderType(unix.NFNL_MSG_BATCH_BEGIN), Flags: netlink.Request}, Data: header(unix.AF_UNSPEC, unix.NFNL_SUBSYS_NFTABLES)},
		{Header: netlink.Header{Type: netlink.HeaderType(unix.NFNL_SUBSYS_NFTABLES<<8 | unix.NFT_MSG_NEWTABLE), Flags: netlink.Request | netlink.Acknowledge}, Data: append(header(unix.NFPROTO_INET, 0), attributes...)},
		{Header: netlink.Header{Type: netlink.HeaderType(unix.NFNL_MSG_BATCH_END), Flags: netlink.Request}, Data: header(unix.AF_UNSPEC, unix.NFNL_SUBSYS_NFTABLES)},
	}
	if _, err := conn.SendMessages(messages); err != nil {
		t.Fatal(err)
	}
	// The kernel acknowledges the table's update, or says why not.
	if _, err := conn.Receive(); err != nil {
		t.Fatal(err)
	}
}

// The agent's keeper, with notifications and no periodic check within the test, puts the table
// back at once after each kind of change a root process can make, and its own writes never wake
// it again.
func TestRealFirewallComesBackAtOnceAfterEveryChangeAndNeverLoops(t *testing.T) {
	throwawayNamespace(t)
	conn, err := nftables.New()
	if err != nil {
		t.Fatal(err)
	}
	// Count the agent's writes: each adds the table again, active. The dormant update the test
	// makes adds it with its flag, and is not counted.
	var writes atomic.Int64
	watcher, err := nftables.New(nftables.AsLasting())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = watcher.CloseLasting() }()
	events, err := watcher.AddMonitor(nftables.NewMonitor(nftables.WithMonitorObject(nftables.MonitorObjectTables), nftables.WithMonitorEventBuffer(64)))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for event := range events {
			if table, ok := event.Data.(*nftables.Table); ok && event.Type == nftables.MonitorEventTypeNewTable && table.Name == FirewallTable && table.Flags == 0 {
				writes.Add(1)
			}
		}
	}()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	firewall := &Firewall{Interval: time.Hour}
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	defer func() { cancel(); <-done }()

	intactWithin := func(when string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			intact, err := firewallIntact(conn, nil)
			if err != nil {
				t.Fatal(err)
			}
			if intact {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: the table did not come back within 2 seconds", when)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	settled := func(when string) {
		t.Helper()
		intactWithin(when)
		time.Sleep(300 * time.Millisecond)
		before := writes.Load()
		time.Sleep(500 * time.Millisecond)
		if after := writes.Load(); after != before {
			t.Fatalf("%s: the table was written %d more times with nothing changed: a loop", when, after-before)
		}
	}
	settled("start")
	change := func(when string, do func()) {
		t.Helper()
		before := writes.Load()
		do()
		settled(when)
		if writes.Load() == before {
			t.Fatalf("%s: the agent did not write the table again", when)
		}
	}
	flush := func() {
		t.Helper()
		if err := conn.Flush(); err != nil {
			t.Fatal(err)
		}
	}

	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	change("after the table was deleted", func() {
		conn.DelTable(table)
		flush()
	})
	change("after an accept rule was inserted", func() {
		chains, err := conn.ListChainsOfTableFamily(nftables.TableFamilyINet)
		if err != nil {
			t.Fatal(err)
		}
		for _, chain := range chains {
			if chain.Table.Name == FirewallTable && chain.Name == "input" {
				conn.InsertRule(&nftables.Rule{Table: table, Chain: chain, Exprs: []expr.Any{&expr.Verdict{Kind: expr.VerdictAccept}}})
			}
		}
		flush()
	})
	change("after the table was made dormant", func() { makeDormant(t) })
	change("after flush ruleset", func() {
		conn.FlushRuleset()
		flush()
	})
}

// An element added by hand to a set of the private network goes at once, not at the next check
// (ADR 0034): an element event names no table, and still wakes the keeper.
func TestRealFirewallTakesBackAnElementAddedByHandAtOnce(t *testing.T) {
	throwawayNamespace(t)
	conn, err := nftables.New()
	if err != nil {
		t.Fatal(err)
	}
	private := &Private{
		Pool: netip.MustParsePrefix("10.216.0.0/13"), Block: netip.MustParsePrefix("10.216.56.0/21"),
		Pairs: [][2]netip.Prefix{
			{netip.MustParsePrefix("10.216.8.0/27"), netip.MustParsePrefix("10.216.56.0/27")},
			{netip.MustParsePrefix("10.216.56.0/27"), netip.MustParsePrefix("10.216.8.0/27")},
		},
		Upstreams: []AllowedUpstream{{Source: netip.MustParseAddr("10.210.7.2"), Target: netip.MustParseAddrPort("10.216.56.2:8081")}},
	}
	// Count the agent's writes, each of which adds the table again: its own elements, which wake
	// it too, must not make it write in a loop.
	var writes atomic.Int64
	watcher, err := nftables.New(nftables.AsLasting())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = watcher.CloseLasting() }()
	events, err := watcher.AddMonitor(nftables.NewMonitor(nftables.WithMonitorObject(nftables.MonitorObjectTables), nftables.WithMonitorEventBuffer(64)))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for event := range events {
			if table, ok := event.Data.(*nftables.Table); ok && event.Type == nftables.MonitorEventTypeNewTable && table.Name == FirewallTable {
				writes.Add(1)
			}
		}
	}()
	ctx, cancel := context.WithCancel(t.Context())
	firewall := &Firewall{Interval: time.Hour}
	if !firewall.SetPrivate(ctx, private) {
		_, reason := firewall.Ready()
		t.Fatalf("the table was not set: %v", reason)
	}
	done := make(chan struct{})
	go func() { defer close(done); firewall.Run(ctx) }()
	defer func() { cancel(); <-done }()
	// The watch starts with Run: give it a moment before the change.
	time.Sleep(200 * time.Millisecond)

	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	for _, added := range []struct {
		set     string
		element nftables.SetElement
	}{
		// staging on another node to prod here
		{pairsSet, nftables.SetElement{Key: []byte{10, 216, 8, 32, 10, 216, 56, 0}, KeyEnd: []byte{10, 216, 8, 63, 10, 216, 56, 31}}},
		// another node to an upstream no route of its names
		{upstreamsSet, nftables.SetElement{Key: []byte{10, 210, 7, 3, 10, 216, 56, 2, 0x1f, 0x91, 0, 0}}},
	} {
		set, err := conn.GetSetByName(table, added.set)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.SetAddElements(set, []nftables.SetElement{added.element}); err != nil {
			t.Fatal(err)
		}
		if err := conn.Flush(); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(2 * time.Second)
		for {
			intact, err := firewallIntact(conn, private)
			if err != nil {
				t.Fatal(err)
			}
			if intact {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("an element added by hand to %s stayed for 2 seconds", added.set)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	time.Sleep(300 * time.Millisecond)
	before := writes.Load()
	time.Sleep(500 * time.Millisecond)
	if after := writes.Load(); after != before {
		t.Fatalf("the table was written %d more times with nothing changed: a loop", after-before)
	}
}
