//go:build linux

package wireguard

import (
	"encoding/binary"
	"fmt"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

// SetFirewall replaces the table inet shipkeep_mesh with the mesh's rules, in one netlink
// transaction: no packet ever meets a missing or half-written table, and a table changed by hand
// comes back whole. It needs CAP_NET_ADMIN.
func SetFirewall() error {
	conn, err := nftables.New()
	if err != nil {
		return fmt.Errorf("open netlink for the mesh firewall: %w", err)
	}
	writeFirewall(conn)
	if err := conn.Flush(); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	return nil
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
