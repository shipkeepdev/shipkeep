//go:build linux

package wireguard

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

// SetFirewall makes the table inet shipkeep_mesh hold the mesh's rules. A table that already
// holds exactly them is left alone, so the agent's own writes never wake it up again. Any other
// table, missing, changed, dormant or with a chain or rule added, is replaced in one netlink
// transaction: no packet ever meets a missing or half-written table. It needs CAP_NET_ADMIN.
// When ctx ends, a request waiting for the kernel's answer stops, and the transaction is not sent.
func SetFirewall(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	conn, err := nftables.New(nftables.AsLasting())
	if err != nil {
		return fmt.Errorf("open netlink for the mesh firewall: %w", err)
	}
	defer func() { _ = conn.CloseLasting() }()
	// Closing the connection ends the request under way.
	stop := context.AfterFunc(ctx, func() { _ = conn.CloseLasting() })
	defer stop()
	if intact, err := firewallIntact(conn); err == nil && intact {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	writeFirewall(conn)
	if err := conn.Flush(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return fmt.Errorf("set the mesh firewall: %w", ctxErr)
		}
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	return nil
}

// firewallIntact reports whether the table is there, active, and holds the mesh's chains and
// rules and nothing else. Rules are compared in their netlink form, as the kernel holds them.
func firewallIntact(conn *nftables.Conn) (bool, error) {
	tables, err := conn.ListTablesOfFamily(nftables.TableFamilyINet)
	if err != nil {
		return false, fmt.Errorf("list nftables tables: %w", err)
	}
	var table *nftables.Table
	for _, candidate := range tables {
		if candidate.Name == FirewallTable {
			table = candidate
		}
	}
	if table == nil || table.Flags != 0 {
		return false, nil
	}
	chains, err := conn.ListChainsOfTableFamily(nftables.TableFamilyINet)
	if err != nil {
		return false, fmt.Errorf("list nftables chains: %w", err)
	}
	live := map[string]*nftables.Chain{}
	for _, chain := range chains {
		if chain.Table.Name == FirewallTable {
			live[chain.Name] = chain
		}
	}
	wanted := firewallChains(table)
	if len(live) != len(wanted) {
		return false, nil
	}
	for _, want := range wanted {
		chain, ok := live[want.chain.Name]
		if !ok || !sameChain(chain, want.chain) {
			return false, nil
		}
		rules, err := conn.GetRules(table, chain)
		if err != nil {
			return false, fmt.Errorf("list the rules of chain %s: %w", chain.Name, err)
		}
		if len(rules) != len(want.rules) {
			return false, nil
		}
		for index, rule := range rules {
			if !sameExprs(rule.Exprs, want.rules[index]) {
				return false, nil
			}
		}
	}
	return true, nil
}

func sameChain(live, want *nftables.Chain) bool {
	return live.Type == want.Type && live.Device == want.Device &&
		live.Hooknum != nil && *live.Hooknum == *want.Hooknum &&
		live.Priority != nil && *live.Priority == *want.Priority &&
		live.Policy != nil && *live.Policy == *want.Policy
}

func sameExprs(live, want []expr.Any) bool {
	if len(live) != len(want) {
		return false
	}
	family := byte(nftables.TableFamilyINet)
	for index := range want {
		liveBytes, liveErr := expr.Marshal(family, live[index])
		wantBytes, wantErr := expr.Marshal(family, want[index])
		if liveErr != nil || wantErr != nil || !bytes.Equal(liveBytes, wantBytes) {
			return false
		}
	}
	return true
}

// WatchFirewall reports on the returned channel, from nftables' netlink notifications, every
// change to the table inet shipkeep_mesh, the agent's own writes included: SetFirewall tells
// them apart by leaving an intact table alone. The channel is closed when ctx ends, or when the
// kernel dropped notifications because they came faster than they were read; the caller then
// sets the table and watches again.
func WatchFirewall(ctx context.Context) (<-chan struct{}, error) {
	conn, err := nftables.New(nftables.AsLasting())
	if err != nil {
		return nil, fmt.Errorf("open netlink for the mesh firewall's changes: %w", err)
	}
	monitor := nftables.NewMonitor(
		nftables.WithMonitorObject(nftables.MonitorObjectRuleset),
		nftables.WithMonitorEventBuffer(16),
	)
	batches, err := conn.AddGenerationalMonitor(monitor)
	if err != nil {
		_ = conn.CloseLasting()
		return nil, fmt.Errorf("watch the mesh firewall: %w", err)
	}
	changes := make(chan struct{}, 1)
	go func() {
		defer close(changes)
		// Closing the socket ends the monitor, which then closes batches.
		stop := context.AfterFunc(ctx, func() { _ = conn.CloseLasting() })
		defer stop()
		defer func() { _ = conn.CloseLasting() }()
		for batch := range batches {
			if ctx.Err() == nil && touchesFirewall(batch) {
				select {
				case changes <- struct{}{}:
				default:
				}
			}
		}
	}()
	return changes, nil
}

// touchesFirewall reports whether a transaction changed the mesh's table, or may have: an event
// that could not be read, or notifications lost, count as a change.
func touchesFirewall(batch *nftables.MonitorEvents) bool {
	if batch.GeneratedBy != nil && batch.GeneratedBy.Type == nftables.MonitorEventTypeOOB {
		return true
	}
	for _, event := range batch.Changes {
		if event.Error != nil || event.Type == nftables.MonitorEventTypeOOB {
			return true
		}
		var table *nftables.Table
		switch data := event.Data.(type) {
		case *nftables.Table:
			table = data
		case *nftables.Chain:
			table = data.Table
		case *nftables.Rule:
			table = data.Table
		case *nftables.Set:
			table = data.Table
		}
		if table != nil && table.Name == FirewallTable && table.Family == nftables.TableFamilyINet {
			return true
		}
	}
	return false
}

// writeFirewall queues the table: added first, so that deleting it is valid whether or not it
// exists, then deleted, then written again with its chains.
func writeFirewall(conn *nftables.Conn) {
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	conn.AddTable(table)
	conn.DelTable(table)
	conn.AddTable(table)
	for _, chain := range firewallChains(table) {
		conn.AddChain(chain.chain)
		for _, exprs := range chain.rules {
			conn.AddRule(&nftables.Rule{Table: table, Chain: chain.chain, Exprs: exprs})
		}
	}
}

type firewallChain struct {
	chain *nftables.Chain
	rules [][]expr.Any
}

// firewallChains is what crosses shipkeep0 (ADR 0033): replies to connections the server opened
// and ICMP echo come in, nothing else does, and nothing is forwarded from or to it. The chains
// accept by default: they decide for shipkeep0 alone, and a drop here is final whatever another
// table accepts.
func firewallChains(table *nftables.Table) []firewallChain {
	accept := nftables.ChainPolicyAccept
	chain := func(name string, hook *nftables.ChainHook) *nftables.Chain {
		return &nftables.Chain{Name: name, Table: table, Type: nftables.ChainTypeFilter, Hooknum: hook, Priority: nftables.ChainPriorityFilter, Policy: &accept}
	}
	return []firewallChain{
		{chain("input", nftables.ChainHookInput), [][]expr.Any{
			join(onInterface(expr.MetaKeyIIFNAME), established(), verdict(expr.VerdictAccept)),
			join(onInterface(expr.MetaKeyIIFNAME), echoRequest(), verdict(expr.VerdictAccept)),
			join(onInterface(expr.MetaKeyIIFNAME), verdict(expr.VerdictDrop)),
		}},
		{chain("forward", nftables.ChainHookForward), [][]expr.Any{
			join(onInterface(expr.MetaKeyIIFNAME), verdict(expr.VerdictDrop)),
			join(onInterface(expr.MetaKeyOIFNAME), verdict(expr.VerdictDrop)),
		}},
	}
}

func join(parts ...[]expr.Any) []expr.Any {
	var all []expr.Any
	for _, part := range parts {
		all = append(all, part...)
	}
	return all
}

// onInterface matches packets coming in on (iifname) or going out through (oifname) shipkeep0.
func onInterface(key expr.MetaKey) []expr.Any {
	name := make([]byte, unix.IFNAMSIZ)
	copy(name, Interface)
	return []expr.Any{
		&expr.Meta{Key: key, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: name},
	}
}

// established matches `ct state established,related`.
func established() []expr.Any {
	mask := binary.NativeEndian.AppendUint32(nil, expr.CtStateBitESTABLISHED|expr.CtStateBitRELATED)
	return []expr.Any{
		&expr.Ct{Register: 1, Key: expr.CtKeySTATE},
		&expr.Bitwise{SourceRegister: 1, DestRegister: 1, Len: 4, Mask: mask, Xor: make([]byte, 4)},
		&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: make([]byte, 4)},
	}
}

// echoRequest matches `icmp type echo-request`, IPv4 only: the mesh has no IPv6.
func echoRequest() []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyL4PROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{unix.IPPROTO_ICMP}},
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseTransportHeader, Offset: 0, Len: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{icmpEchoRequest}},
	}
}

// icmpEchoRequest is the ICMP type of a ping (RFC 792).
const icmpEchoRequest = 8

func verdict(kind expr.VerdictKind) []expr.Any {
	return []expr.Any{&expr.Verdict{Kind: kind}}
}
