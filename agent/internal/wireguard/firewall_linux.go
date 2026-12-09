//go:build linux

package wireguard

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net/netip"
	"slices"

	"github.com/google/nftables"
	"github.com/google/nftables/expr"
	"golang.org/x/sys/unix"
)

// SetFirewall makes the table inet shipkeep_mesh hold the mesh's rules, and those of the private
// network when private is not nil (ADR 0034). A table that already
// holds exactly them is left alone, so the agent's own writes never wake it up again. Any other
// table, missing, changed, dormant or with a chain or rule added, is replaced in one netlink
// transaction: no packet ever meets a missing or half-written table. It needs CAP_NET_ADMIN.
// When ctx ends, a request waiting for the kernel's answer stops, and the transaction is not sent.
func SetFirewall(ctx context.Context, private *Private) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	if err := private.check(); err != nil {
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
	if intact, err := firewallIntact(conn, private); err == nil && intact {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	if err := writeFirewall(conn, private); err != nil {
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	if err := conn.Flush(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return fmt.Errorf("set the mesh firewall: %w", ctxErr)
		}
		return fmt.Errorf("set the mesh firewall: %w", err)
	}
	return nil
}

// firewallIntact reports whether the table is there, active, and holds the mesh's sets, their
// elements, chains and rules and nothing else. Rules are compared in their netlink form, as the
// kernel holds them.
func firewallIntact(conn *nftables.Conn, private *Private) (bool, error) {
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
	if intact, err := setsIntact(conn, table, private); err != nil || !intact {
		return false, err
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
	wanted := firewallChains(table, private, nil)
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
		// A lookup names its set; the id the kernel reports is not the one the agent wrote with.
		if liveLookup, ok := live[index].(*expr.Lookup); ok {
			wantLookup, ok := want[index].(*expr.Lookup)
			if !ok || liveLookup.SourceRegister != wantLookup.SourceRegister || liveLookup.DestRegister != wantLookup.DestRegister ||
				liveLookup.IsDestRegSet != wantLookup.IsDestRegSet || liveLookup.SetName != wantLookup.SetName || liveLookup.Invert != wantLookup.Invert {
				return false
			}
			continue
		}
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
		// An element event names no table (google/nftables drops it): it may be one of the
		// private network's sets, so it counts. Reading the table again costs little.
		if event.Type == nftables.MonitorEventTypeNewSetElem || event.Type == nftables.MonitorEventTypeDelSetElem {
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
// exists, then deleted, then written again with its sets and chains.
func writeFirewall(conn *nftables.Conn, private *Private) error {
	table := &nftables.Table{Family: nftables.TableFamilyINet, Name: FirewallTable}
	conn.AddTable(table)
	conn.DelTable(table)
	conn.AddTable(table)
	// Rules find a set added in the same transaction by its id.
	sets := map[string]*nftables.Set{}
	for _, set := range firewallSets(table, private) {
		if err := conn.AddSet(set.set, set.elements); err != nil {
			return fmt.Errorf("queue the set %s: %w", set.set.Name, err)
		}
		sets[set.set.Name] = set.set
	}
	for _, chain := range firewallChains(table, private, sets) {
		conn.AddChain(chain.chain)
		for _, exprs := range chain.rules {
			conn.AddRule(&nftables.Rule{Table: table, Chain: chain.chain, Exprs: exprs})
		}
	}
	return nil
}

// The private network's sets (ADR 0034).
const (
	pairsSet     = "pairs"
	upstreamsSet = "upstreams"
)

var (
	pairsType     = nftables.MustConcatSetType(nftables.TypeIPAddr, nftables.TypeIPAddr)
	upstreamsType = nftables.MustConcatSetType(nftables.TypeIPAddr, nftables.TypeIPAddr, nftables.TypeInetService)
)

type firewallSet struct {
	set      *nftables.Set
	elements []nftables.SetElement
	// held are the keys of elements, so an element listed twice is written once.
	held map[string]bool
}

// firewallSets are the private network's sets, none without one: the subnets of one environment
// paired both ways, as ranges, and the local upstreams as address and port. An element listed
// twice is written once, as the kernel holds it, so the table still reads as intact.
func firewallSets(table *nftables.Table, private *Private) []firewallSet {
	if private == nil {
		return nil
	}
	pairs := firewallSet{set: &nftables.Set{Table: table, Name: pairsSet, KeyType: pairsType, Interval: true, Concatenation: true}}
	for _, pair := range private.Pairs {
		pairs.add(nftables.SetElement{
			Key:    slices.Concat(pair[0].Masked().Addr().AsSlice(), pair[1].Masked().Addr().AsSlice()),
			KeyEnd: slices.Concat(lastOf(pair[0]).AsSlice(), lastOf(pair[1]).AsSlice()),
		})
	}
	upstreams := firewallSet{set: &nftables.Set{Table: table, Name: upstreamsSet, KeyType: upstreamsType, Concatenation: true}}
	for _, upstream := range private.Upstreams {
		// A concatenation pads each field to 4 bytes: the port, in network order, then two zeros.
		port := binary.BigEndian.AppendUint16(nil, upstream.Target.Port())
		upstreams.add(nftables.SetElement{Key: slices.Concat(upstream.Source.AsSlice(), upstream.Target.Addr().AsSlice(), port, []byte{0, 0})})
	}
	return []firewallSet{pairs, upstreams}
}

// add appends element unless the set already has it. Keys have a fixed length per set, so the
// key and its end, put together, name the element.
func (s *firewallSet) add(element nftables.SetElement) {
	key := string(slices.Concat(element.Key, element.KeyEnd))
	if s.held[key] {
		return
	}
	if s.held == nil {
		s.held = map[string]bool{}
	}
	s.held[key] = true
	s.elements = append(s.elements, element)
}

// lastOf is the last address of an IPv4 prefix.
func lastOf(prefix netip.Prefix) netip.Addr {
	first := prefix.Masked().Addr().As4()
	var last [4]byte
	binary.BigEndian.PutUint32(last[:], binary.BigEndian.Uint32(first[:])|(uint32(1)<<(32-prefix.Bits())-1))
	return netip.AddrFrom4(last)
}

// setsIntact reports whether the table holds exactly the private network's sets and elements.
func setsIntact(conn *nftables.Conn, table *nftables.Table, private *Private) (bool, error) {
	live, err := conn.GetSets(table)
	if err != nil {
		return false, fmt.Errorf("list the mesh firewall's sets: %w", err)
	}
	wanted := firewallSets(table, private)
	if len(live) != len(wanted) {
		return false, nil
	}
	for _, want := range wanted {
		index := slices.IndexFunc(live, func(set *nftables.Set) bool { return set.Name == want.set.Name })
		if index < 0 {
			return false, nil
		}
		set := live[index]
		if set.KeyType.Bytes != want.set.KeyType.Bytes || set.Interval != want.set.Interval || set.Concatenation != want.set.Concatenation {
			return false, nil
		}
		elements, err := conn.GetSetElements(set)
		if err != nil {
			return false, fmt.Errorf("list the elements of set %s: %w", set.Name, err)
		}
		if !sameElements(elements, want.elements) {
			return false, nil
		}
	}
	return true, nil
}

func sameElements(live, want []nftables.SetElement) bool {
	key := func(element nftables.SetElement) []byte { return slices.Concat(element.Key, element.KeyEnd) }
	liveKeys := make([][]byte, 0, len(live))
	for _, element := range live {
		liveKeys = append(liveKeys, key(element))
	}
	wantKeys := make([][]byte, 0, len(want))
	for _, element := range want {
		wantKeys = append(wantKeys, key(element))
	}
	slices.SortFunc(liveKeys, bytes.Compare)
	slices.SortFunc(wantKeys, bytes.Compare)
	return slices.EqualFunc(liveKeys, wantKeys, bytes.Equal)
}

type firewallChain struct {
	chain *nftables.Chain
	rules [][]expr.Any
}

// firewallChains is what crosses shipkeep0 (ADR 0033): replies to connections the server opened
// and ICMP echo come in, nothing else does, and nothing is forwarded from or to it. The chains
// accept by default: they decide for shipkeep0 alone, and a drop here is final whatever another
// table accepts.
//
// With a private network (ADR 0034), the forward chain also lets through, before its drops, the
// pairs of one environment's subnets and, from each node, the local upstreams its routes name. A
// prerouting chain drops a forged source towards the container pool and marks the first packet of
// what crosses for Docker, and a nat chain masquerades what the node's containers send elsewhere.
// sets gives the ids of the sets written in the same transaction; nil leaves them out.
func firewallChains(table *nftables.Table, private *Private, sets map[string]*nftables.Set) []firewallChain {
	accept := nftables.ChainPolicyAccept
	chain := func(name string, kind nftables.ChainType, hook *nftables.ChainHook, priority *nftables.ChainPriority) *nftables.Chain {
		return &nftables.Chain{Name: name, Table: table, Type: kind, Hooknum: hook, Priority: priority, Policy: &accept}
	}
	filter := func(name string, hook *nftables.ChainHook) *nftables.Chain {
		return chain(name, nftables.ChainTypeFilter, hook, nftables.ChainPriorityFilter)
	}
	lookup := func(name string) *expr.Lookup {
		set := &expr.Lookup{SourceRegister: 1, SetName: name}
		if live, ok := sets[name]; ok {
			set.SetID = live.ID
		}
		return set
	}
	in, out := onInterface(expr.MetaKeyIIFNAME), onInterface(expr.MetaKeyOIFNAME)
	var forward [][]expr.Any
	if private != nil {
		pairs := join(isIPv4(), addresses(), []expr.Any{lookup(pairsSet)})
		forward = append(forward, join(in, established(), verdict(expr.VerdictAccept)), join(in, pairs, verdict(expr.VerdictAccept)))
		forward = append(forward, join(in, isIPv4(), upstream(lookup(upstreamsSet)), verdict(expr.VerdictAccept)))
		forward = append(forward, join(out, established(), verdict(expr.VerdictAccept)), join(out, pairs, verdict(expr.VerdictAccept)))
	}
	forward = append(forward, join(in, verdict(expr.VerdictDrop)), join(out, verdict(expr.VerdictDrop)))
	chains := []firewallChain{
		{filter("input", nftables.ChainHookInput), [][]expr.Any{
			join(in, established(), verdict(expr.VerdictAccept)),
			join(in, echoRequest(), verdict(expr.VerdictAccept)),
			join(in, verdict(expr.VerdictDrop)),
		}},
		{filter("forward", nftables.ChainHookForward), forward},
	}
	if private == nil {
		return chains
	}
	var prerouting [][]expr.Any
	if private.Pool.IsValid() {
		// A container that forges another environment's address does not get past its own bridge:
		// the source must route back through the interface it came in on.
		prerouting = append(prerouting, join(notOnInterface(expr.MetaKeyIIFNAME, Interface), notOnInterface(expr.MetaKeyIIFNAME, "lo"),
			isIPv4(), addressIn(destinationOffset, private.Pool, expr.CmpOpEq), reversePathMissing(), verdict(expr.VerdictDrop)))
	}
	prerouting = append(prerouting, join(in, isNew(), isIPv4(), addresses(), []expr.Any{lookup(pairsSet)}, markAccepted()))
	prerouting = append(prerouting, join(in, isNew(), isIPv4(), upstream(lookup(upstreamsSet)), markAccepted()))
	chains = append(chains, firewallChain{chain("prerouting", nftables.ChainTypeFilter, nftables.ChainHookPrerouting, nftables.ChainPriorityMangle), prerouting})
	if private.Block.IsValid() {
		chains = append(chains, firewallChain{chain("postrouting", nftables.ChainTypeNAT, nftables.ChainHookPostrouting, nftables.ChainPriorityNATSource), [][]expr.Any{
			join(isIPv4(), addressIn(sourceOffset, private.Block, expr.CmpOpEq), notOnInterface(expr.MetaKeyOIFNAME, Interface),
				addressIn(destinationOffset, private.Block, expr.CmpOpNeq), []expr.Any{&expr.Masq{}}),
		}})
	}
	return chains
}

// Offsets of the source and destination addresses in an IPv4 header.
const (
	sourceOffset      = 12
	destinationOffset = 16
)

// isIPv4 matches IPv4 packets: an inet table sees IPv6 too, whose header has other offsets.
func isIPv4() []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyNFPROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{unix.NFPROTO_IPV4}},
	}
}

// addressIn matches the address at offset inside prefix (CmpOpEq) or outside it (CmpOpNeq).
func addressIn(offset uint32, prefix netip.Prefix, op expr.CmpOp) []expr.Any {
	bits := binary.BigEndian.AppendUint32(nil, ^(uint32(1)<<(32-prefix.Bits()) - 1))
	return []expr.Any{
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: offset, Len: 4},
		&expr.Bitwise{SourceRegister: 1, DestRegister: 1, Len: 4, Mask: bits, Xor: make([]byte, 4)},
		&expr.Cmp{Op: op, Register: 1, Data: prefix.Masked().Addr().AsSlice()},
	}
}

// addresses loads `ip saddr . ip daddr` for a lookup: the source in register 1, the destination
// in the next 32-bit register.
func addresses() []expr.Any {
	return []expr.Any{
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: sourceOffset, Len: 4},
		&expr.Payload{DestRegister: 9, Base: expr.PayloadBaseNetworkHeader, Offset: destinationOffset, Len: 4},
	}
}

// upstream matches `ip saddr . ip daddr . tcp dport` in set: the node that dials, and the local
// container it may reach.
func upstream(set *expr.Lookup) []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyL4PROTO, Register: 1},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: []byte{unix.IPPROTO_TCP}},
		&expr.Payload{DestRegister: 1, Base: expr.PayloadBaseNetworkHeader, Offset: sourceOffset, Len: 4},
		&expr.Payload{DestRegister: 9, Base: expr.PayloadBaseNetworkHeader, Offset: destinationOffset, Len: 4},
		&expr.Payload{DestRegister: 10, Base: expr.PayloadBaseTransportHeader, Offset: 2, Len: 2},
		set,
	}
}

// isNew matches `ct state new`.
func isNew() []expr.Any {
	mask := binary.NativeEndian.AppendUint32(nil, expr.CtStateBitNEW)
	return []expr.Any{
		&expr.Ct{Register: 1, Key: expr.CtKeySTATE},
		&expr.Bitwise{SourceRegister: 1, DestRegister: 1, Len: 4, Mask: mask, Xor: make([]byte, 4)},
		&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: make([]byte, 4)},
	}
}

// markAccepted is `meta mark set meta mark or AcceptMark`: the other bits of the mark stay.
func markAccepted() []expr.Any {
	return []expr.Any{
		&expr.Meta{Key: expr.MetaKeyMARK, Register: 1},
		&expr.Bitwise{SourceRegister: 1, DestRegister: 1, Len: 4,
			Mask: binary.NativeEndian.AppendUint32(nil, ^uint32(AcceptMark)), Xor: binary.NativeEndian.AppendUint32(nil, AcceptMark)},
		&expr.Meta{Key: expr.MetaKeyMARK, SourceRegister: true, Register: 1},
	}
}

// reversePathMissing matches `fib saddr . iif oif missing`: no route back to the source through
// the interface the packet came in on.
func reversePathMissing() []expr.Any {
	return []expr.Any{
		&expr.Fib{Register: 1, FlagSADDR: true, FlagIIF: true, ResultOIF: true},
		&expr.Cmp{Op: expr.CmpOpEq, Register: 1, Data: make([]byte, 4)},
	}
}

// notOnInterface matches packets not coming in on (iifname) or not going out through (oifname)
// the interface name.
func notOnInterface(key expr.MetaKey, name string) []expr.Any {
	padded := make([]byte, unix.IFNAMSIZ)
	copy(padded, name)
	return []expr.Any{
		&expr.Meta{Key: key, Register: 1},
		&expr.Cmp{Op: expr.CmpOpNeq, Register: 1, Data: padded},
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
