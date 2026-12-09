package wireguard

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// fakeLink records what the mesh asks of the kernel.
type fakeLink struct {
	mu       sync.Mutex
	calls    []string
	present  bool
	conflict bool
	// conflictOn, when set, is the one network that conflicts.
	conflictOn netip.Prefix
	failUp     error
	failDown   error
	address    netip.Prefix
	peers      []Peer
	port       int
	seen       []Seen
}

func (l *fakeLink) record(call string) {
	l.calls = append(l.calls, call)
}

func (l *fakeLink) Conflicts(_ context.Context, network, mine netip.Prefix) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if mine.IsValid() {
		l.record("conflicts " + network.String() + " except " + mine.String())
		return l.conflict || network == l.conflictOn, nil
	}
	l.record("conflicts " + network.String())
	return l.conflict, nil
}

func (l *fakeLink) Up(_ context.Context, address, pool netip.Prefix) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if pool.IsValid() {
		l.record("up " + address.String() + " pool " + pool.String())
	} else {
		l.record("up " + address.String())
	}
	if l.failUp != nil {
		return l.failUp
	}
	l.present, l.address = true, address
	return nil
}

func (l *fakeLink) Configure(_ context.Context, _ Key, port int, peers []Peer) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.record("configure")
	l.port, l.peers = port, slices.Clone(peers)
	return nil
}

func (l *fakeLink) Seen(context.Context) ([]Seen, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.seen), nil
}

func (l *fakeLink) Present(context.Context) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.present, nil
}

func (l *fakeLink) Down(context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.record("down")
	if l.failDown != nil {
		return l.failDown
	}
	l.present = false
	return nil
}

// set changes the fake kernel under the lock the mesh's goroutine takes.
func (l *fakeLink) set(change func(*fakeLink)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	change(l)
}

func (l *fakeLink) take() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	calls := l.calls
	l.calls = nil
	return calls
}

// testMesh is a mesh with a key whose public half is ownKey's peer sets' own, a firewall that
// says what firewallOK holds, and a fake kernel.
func testMesh(t *testing.T) (*Mesh, *fakeLink, func(bool)) {
	t.Helper()
	dir := t.TempDir()
	key, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	firewallOK := true
	set := func(context.Context, *Private) error {
		mu.Lock()
		defer mu.Unlock()
		if firewallOK {
			return nil
		}
		return errors.New("no CAP_NET_ADMIN")
	}
	link := &fakeLink{}
	mesh := &Mesh{StateDir: dir, Key: key, Firewall: &Firewall{Set: set, Watch: unwatched}, Link: link}
	return mesh, link, func(ok bool) { mu.Lock(); firewallOK = ok; mu.Unlock() }
}

func apply(t *testing.T, mesh *Mesh, message *agentv1.ConfigurePeers) error {
	t.Helper()
	config, err := Validate(message, mesh.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	return mesh.Apply(t.Context(), message, config)
}

func TestMeshAppliesASetFirewallFirstAndKeepsIt(t *testing.T) {
	mesh, link, _ := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "configure"}) {
		t.Fatalf("calls %v", calls)
	}
	if mesh.Version() != 5 || link.port != ListenPort || len(link.peers) != 3 {
		t.Fatalf("version %d, port %d, %d peers", mesh.Version(), link.port, len(link.peers))
	}
	kept, _, err := LoadPeers(t.Context(), mesh.StateDir, mesh.PublicKey())
	if err != nil || !proto.Equal(kept, validPeers()) {
		t.Fatalf("the applied set was not kept: %v", err)
	}
}

func TestMeshNeverGoesBackToAnOlderSet(t *testing.T) {
	mesh, link, _ := testMesh(t)
	newer := validPeers()
	newer.Version = 9
	newer.Peers = newer.Peers[:1]
	if err := apply(t, mesh, newer); err != nil {
		t.Fatal(err)
	}
	link.take()
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	if calls := link.take(); len(calls) != 0 || mesh.Version() != 9 || len(link.peers) != 1 {
		t.Fatalf("an older set changed the mesh: %v, version %d", calls, mesh.Version())
	}
	// The same version again is applied: it brings back a mesh changed underneath.
	if err := apply(t, mesh, newer); err != nil || len(link.take()) != 3 {
		t.Fatalf("the same version was not applied again: %v", err)
	}
}

func TestMeshStaysDownWithoutItsFirewallOrWithAConflictingRange(t *testing.T) {
	mesh, link, firewall := testMesh(t)
	firewall(false)
	if err := apply(t, mesh, validPeers()); !errors.Is(err, ErrFirewall) {
		t.Fatalf("applied without a firewall: %v", err)
	}
	if calls := link.take(); !slices.Equal(calls, []string{"down"}) || mesh.Version() != 0 {
		t.Fatalf("calls %v, version %d", calls, mesh.Version())
	}
	firewall(true)
	link.conflict = true
	if err := apply(t, mesh, validPeers()); !errors.Is(err, ErrConflict) {
		t.Fatalf("applied over a conflicting network: %v", err)
	}
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "down"}) {
		t.Fatalf("calls %v", calls)
	}
	link.conflict = false
	link.failUp = errors.New("no WireGuard module")
	if err := apply(t, mesh, validPeers()); err == nil || mesh.Version() != 0 {
		t.Fatal("applied without the kernel's WireGuard")
	}
	if calls := link.take(); calls[len(calls)-1] != "down" {
		t.Fatalf("calls %v", calls)
	}
	// The set stays the target, kept on disk: the next check brings it up once the kernel can.
	if _, _, err := LoadPeers(t.Context(), mesh.StateDir, mesh.PublicKey()); err != nil {
		t.Fatalf("the target was not kept: %v", err)
	}
	link.set(func(l *fakeLink) { l.failUp = nil })
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "configure"}) || mesh.Version() != 5 {
		t.Fatalf("calls %v, version %d", calls, mesh.Version())
	}
}

// A set that cannot be kept on disk changes nothing: shipkeep0 and the disk keep the same set.
func TestMeshKeepsItsSetWhenANewOneCannotBeKept(t *testing.T) {
	mesh, link, _ := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	link.take()
	// The state directory becomes a file: nothing can be written in it.
	blocked := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	dir := mesh.StateDir
	mesh.StateDir = blocked
	newer := validPeers()
	newer.Version = 6
	newer.Peers = newer.GetPeers()[:1]
	if err := apply(t, mesh, newer); err == nil {
		t.Fatal("a set that could not be kept was applied")
	}
	if calls := link.take(); len(calls) != 0 || mesh.Version() != 5 || len(link.peers) != 3 {
		t.Fatalf("calls %v, version %d, %d peers", calls, mesh.Version(), len(link.peers))
	}
	mesh.StateDir = dir
	if kept, _, err := LoadPeers(t.Context(), dir, mesh.PublicKey()); err != nil || kept.GetVersion() != 5 {
		t.Fatalf("the disk no longer holds the running set: %v", err)
	}
}

// At start, a kept set the firewall does not let up yet stays the target, and comes up later.
func TestMeshBringsUpTheKeptSetOnceItCan(t *testing.T) {
	mesh, link, firewall := testMesh(t)
	if err := SavePeers(t.Context(), mesh.StateDir, validPeers()); err != nil {
		t.Fatal(err)
	}
	firewall(false)
	if err := mesh.Restore(t.Context()); !errors.Is(err, ErrFirewall) || mesh.Version() != 0 {
		t.Fatalf("restored without a firewall: %v, version %d", err, mesh.Version())
	}
	link.take()
	firewall(true)
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "configure"}) || mesh.Version() != 5 {
		t.Fatalf("calls %v, version %d", calls, mesh.Version())
	}
}

// A network the server gains after the mesh came up, in its range, takes shipkeep0 down.
func TestMeshGoesDownWhenItsRangeComesToOverlap(t *testing.T) {
	mesh, link, _ := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	link.take()
	link.set(func(l *fakeLink) { l.conflict = true })
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "down"}) || link.present || mesh.Version() != 0 {
		t.Fatalf("calls %v, present %v, version %d", calls, link.present, mesh.Version())
	}
}

// A removal that fails is tried again at every check, even while the firewall cannot be written,
// and the set that may still run is the one reported until it succeeds.
func TestMeshTriesARemovalAgainUntilItSucceeds(t *testing.T) {
	mesh, link, firewall := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	link.take()
	link.set(func(l *fakeLink) { l.failDown = errors.New("netlink busy") })
	firewall(false)
	for range 2 {
		mesh.check(t.Context())
		if calls := link.take(); !slices.Equal(calls, []string{"down"}) || mesh.Version() != 5 {
			t.Fatalf("calls %v, version %d", calls, mesh.Version())
		}
	}
	link.set(func(l *fakeLink) { l.failDown = nil })
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"down"}) || link.present || mesh.Version() != 0 {
		t.Fatalf("calls %v, present %v, version %d", calls, link.present, mesh.Version())
	}
	mesh.check(t.Context())
	if calls := link.take(); len(calls) != 0 {
		t.Fatalf("removed again: %v", calls)
	}
}

func TestMeshRestoresTheKeptSetAtStart(t *testing.T) {
	mesh, _, _ := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	// The agent starts again, the control plane out of reach.
	link := &fakeLink{}
	again := &Mesh{StateDir: mesh.StateDir, Key: mesh.Key, Firewall: &Firewall{Set: func(context.Context, *Private) error { return nil }, Watch: unwatched}, Link: link}
	if err := again.Restore(t.Context()); err != nil {
		t.Fatal(err)
	}
	if again.Version() != 5 || !link.present || len(link.peers) != 3 {
		t.Fatalf("version %d, present %v, %d peers", again.Version(), link.present, len(link.peers))
	}
	// A server that never had a set starts without one.
	empty, link, _ := testMesh(t)
	if err := empty.Restore(t.Context()); err != nil || empty.Version() != 0 || len(link.take()) != 0 {
		t.Fatalf("restored nothing into something: %v", err)
	}
}

func TestMeshRunTakesItDownWithoutFirewallAndBringsItBack(t *testing.T) {
	mesh, link, firewall := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	link.take()
	mesh.check(t.Context())
	// A healthy mesh is only checked: its address and routes put back, which changes nothing
	// when they are there, and no peer touched.
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24"}) {
		t.Fatalf("a healthy mesh was touched: %v", calls)
	}
	// Its address or routes cannot be put back: shipkeep0 goes, and comes back at a later check.
	link.mu.Lock()
	link.failUp = errors.New("netlink: no buffer space")
	link.mu.Unlock()
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "down"}) || link.present {
		t.Fatalf("routes that could not be put back: %v", calls)
	}
	link.mu.Lock()
	link.failUp = nil
	link.mu.Unlock()
	mesh.check(t.Context())
	if !link.present || mesh.Version() != 5 {
		t.Fatalf("not brought back: present %v, version %d", link.present, mesh.Version())
	}
	link.take()
	// The firewall cannot be written any more: shipkeep0 goes.
	firewall(false)
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"down"}) || link.present {
		t.Fatalf("calls %v", calls)
	}
	mesh.check(t.Context())
	if calls := link.take(); len(calls) != 0 {
		t.Fatalf("taken down twice: %v", calls)
	}
	// It can again: the held set comes back.
	firewall(true)
	mesh.check(t.Context())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "configure"}) {
		t.Fatalf("calls %v", calls)
	}
	// Someone removes shipkeep0: it comes back at the next check.
	if err := link.Down(t.Context()); err != nil {
		t.Fatal(err)
	}
	link.take()
	mesh.check(t.Context())
	if calls := link.take(); !strings.HasPrefix(strings.Join(calls, ","), "conflicts") || !link.present {
		t.Fatalf("calls %v", calls)
	}
}

// A control plane restored from a snapshot can issue a version again, for another set: that set
// replaces the node's.
func TestMeshReplacesItsSetWithAnotherAtTheSameVersion(t *testing.T) {
	mesh, link, _ := testMesh(t)
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	link.take()
	reissued := validPeers()
	reissued.Peers = reissued.GetPeers()[:2]
	if err := apply(t, mesh, reissued); err != nil {
		t.Fatal(err)
	}
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "up 10.210.3.7/24", "configure"}) {
		t.Fatalf("calls %v", calls)
	}
	if mesh.Version() != 5 || len(link.peers) != 2 {
		t.Fatalf("version %d, %d peers", mesh.Version(), len(link.peers))
	}
	kept, _, err := LoadPeers(t.Context(), mesh.StateDir, mesh.PublicKey())
	if err != nil || !proto.Equal(kept, reissued) {
		t.Fatalf("the reissued set was not kept: %v", err)
	}
}

// A notification about the firewall table makes Run check the mesh at once.
func TestMeshRunChecksAsSoonAsTheFirewallChanges(t *testing.T) {
	mesh, _, _ := testMesh(t)
	var sets counter
	changes := make(chan struct{}, 1)
	mesh.Firewall.Set = func(context.Context, *Private) error { sets.add(); return nil }
	mesh.Firewall.Watch = func(context.Context) (<-chan struct{}, error) { return changes, nil }
	mesh.Interval = time.Hour
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); mesh.Run(ctx) }()
	waitUntil(t, "the first check", func() bool { return sets.get() == 1 })
	changes <- struct{}{}
	waitUntil(t, "a check after the change", func() bool { return sets.get() == 2 })
	cancel()
	<-done
}

func TestMeshRunChecksUntilItsContextEnds(t *testing.T) {
	mesh, _, _ := testMesh(t)
	var mu sync.Mutex
	sets := 0
	mesh.Firewall.Set = func(context.Context, *Private) error { mu.Lock(); sets++; mu.Unlock(); return nil }
	mesh.Interval = time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); mesh.Run(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := sets
		mu.Unlock()
		if n >= 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the firewall was not written again")
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
}

func TestMeshWithoutAKeyStaysOut(t *testing.T) {
	link := &fakeLink{}
	mesh := &Mesh{StateDir: t.TempDir(), Firewall: &Firewall{Set: func(context.Context, *Private) error { return nil }, Watch: unwatched}, Link: link}
	config, err := Validate(validPeers(), ownKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := mesh.Apply(t.Context(), validPeers(), config); !errors.Is(err, errNoKey) || len(link.take()) != 0 {
		t.Fatalf("a node without a key joined: %v", err)
	}
}

// Endpoint discovery (ADR 0033): only peers heard from lately, with where they were heard from,
// and never an endpoint a set gave since the peer's latest handshake.
func TestMeshReportsThePeersItHeardFromLately(t *testing.T) {
	mesh, link, _ := testMesh(t)
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	// The set is applied two minutes before the report.
	mesh.clock = func() time.Time { return now.Add(-2 * time.Minute) }
	key := func(fill byte) [32]byte { return [32]byte(bytes.Repeat([]byte{fill}, 32)) }
	link.seen = []Seen{
		// The set gives this peer an endpoint; it handshook since, from where it is now.
		{PublicKey: key(2), Endpoint: netip.MustParseAddrPort("198.51.100.4:40123"), LastHandshake: now.Add(-time.Minute)},
		// No endpoint in the set: behind a NAT, heard from 30 seconds ago.
		{PublicKey: key(3), Endpoint: netip.MustParseAddrPort("198.51.100.5:40000"), LastHandshake: now.Add(-30 * time.Second)},
		// The set gave this peer its endpoint after its latest handshake: the kernel shows the
		// given endpoint, not one a packet came from.
		{PublicKey: key(4), Endpoint: netip.MustParseAddrPort("[2001:4860::8888]:40000"), LastHandshake: now.Add(-150 * time.Second)},
		{PublicKey: key(5), Endpoint: netip.MustParseAddrPort("198.51.100.6:51820"), LastHandshake: now.Add(-10 * time.Minute)},
		{PublicKey: key(6), LastHandshake: now.Add(-time.Minute)},
		{PublicKey: key(7), Endpoint: netip.MustParseAddrPort("[2001:db8::5]:51820")},
	}
	if seen := mesh.Seen(t.Context(), now); seen != nil {
		t.Fatalf("a mesh that is down reported %v", seen)
	}
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	seen := mesh.Seen(t.Context(), now)
	if len(seen) != 2 || seen[0].PublicKey != key(2) || seen[1].PublicKey != key(3) {
		t.Fatalf("seen %v", seen)
	}
	report := SeenReport(seen, gatewayRoom)
	if len(report) != 2 || report[0].GetPublicKey() != base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32)) ||
		report[0].GetEndpoint() != "198.51.100.5:40000" || !report[0].GetLastHandshake().AsTime().Equal(now.Add(-30*time.Second)) {
		t.Fatalf("report %v", report)
	}
}

// gatewayRoom is a budget no test reaches.
const gatewayRoom = 1 << 20

// The report keeps what fits in the room the containers leave, the peers heard from last first.
func TestSeenReportFitsItsBudget(t *testing.T) {
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	key := func(fill byte) [32]byte { return [32]byte(bytes.Repeat([]byte{fill}, 32)) }
	seen := []Seen{
		{PublicKey: key(2), Endpoint: netip.MustParseAddrPort("198.51.100.2:51820"), LastHandshake: now.Add(-90 * time.Second)},
		{PublicKey: key(3), Endpoint: netip.MustParseAddrPort("198.51.100.3:51820"), LastHandshake: now.Add(-10 * time.Second)},
		{PublicKey: key(4), Endpoint: netip.MustParseAddrPort("198.51.100.4:51820"), LastHandshake: now.Add(-50 * time.Second)},
	}
	all := SeenReport(seen, gatewayRoom)
	if len(all) != 3 || all[0].GetEndpoint() != "198.51.100.3:51820" || all[2].GetEndpoint() != "198.51.100.2:51820" {
		t.Fatalf("all %v", all)
	}
	whole := proto.Size(&agentv1.StateReport{WireguardPeers: all})
	if two := SeenReport(seen, whole-1); len(two) != 2 || two[1].GetEndpoint() != "198.51.100.4:51820" {
		t.Fatalf("one byte short: %v", two)
	}
	if got := proto.Size(&agentv1.StateReport{WireguardPeers: SeenReport(seen, whole)}); got != whole {
		t.Fatalf("an exact budget kept %d bytes of %d", got, whole)
	}
	if none := SeenReport(seen, 0); len(none) != 0 {
		t.Fatalf("no room: %v", none)
	}
}

// ADR 0034: with a container pool, the pool is checked for overlaps outside the node's own block,
// shipkeep0 routes it, and each peer gets its block.
func TestMeshRoutesTheContainerPool(t *testing.T) {
	mesh, link, _ := testMesh(t)
	if err := apply(t, mesh, pooledPeers()); err != nil {
		t.Fatal(err)
	}
	want := []string{"conflicts 10.210.3.0/24", "conflicts 10.216.0.0/13 except 10.216.56.0/21", "up 10.210.3.7/24 pool 10.216.0.0/13", "configure"}
	if calls := link.take(); !slices.Equal(calls, want) {
		t.Fatalf("calls %v", calls)
	}
	if len(link.peers) != 3 || link.peers[1].Block != netip.MustParsePrefix("10.216.72.0/21") {
		t.Fatalf("peers %+v", link.peers)
	}
	// A pool that comes to overlap a network of the server, while the range does not, is left out
	// (#654): the mesh runs the same set as if it had no pool, one allowed IP per peer, and the
	// private network is unready.
	link.set(func(l *fakeLink) { l.conflictOn = netip.MustParsePrefix("10.216.0.0/13") })
	mesh.check(context.Background())
	pool := []string{"conflicts 10.210.3.0/24", "conflicts 10.216.0.0/13 except 10.216.56.0/21"}
	if calls := link.take(); !slices.Equal(calls, append(slices.Clone(pool), append(slices.Clone(pool), "up 10.210.3.7/24", "configure")...)) {
		t.Fatalf("an overlapping pool was not left out: %v", calls)
	}
	if !mesh.PoolOverlaps() || mesh.Version() != 5 || !link.present || len(link.peers) != 3 {
		t.Fatalf("overlaps %v, version %d, present %v, %d peers", mesh.PoolOverlaps(), mesh.Version(), link.present, len(link.peers))
	}
	for _, peer := range link.peers {
		if peer.Block.IsValid() {
			t.Fatalf("a peer kept its block: %+v", peer)
		}
	}
	// The next checks keep it out, and put back the address and routes without it.
	mesh.check(context.Background())
	if calls := link.take(); !slices.Equal(calls, append(slices.Clone(pool), "up 10.210.3.7/24")) {
		t.Fatalf("calls while the pool overlaps: %v", calls)
	}
	// The overlap goes: the pool and the blocks come back.
	link.set(func(l *fakeLink) { l.conflictOn = netip.Prefix{} })
	mesh.check(context.Background())
	if calls := link.take(); !slices.Equal(calls, append(slices.Clone(pool), append(slices.Clone(pool), "up 10.210.3.7/24 pool 10.216.0.0/13", "configure")...)) {
		t.Fatalf("the pool did not come back: %v", calls)
	}
	if mesh.PoolOverlaps() || link.peers[1].Block != netip.MustParsePrefix("10.216.72.0/21") {
		t.Fatalf("overlaps %v, peers %+v", mesh.PoolOverlaps(), link.peers)
	}
	// The range overlapping a network still takes the mesh down (ADR 0033).
	link.set(func(l *fakeLink) { l.conflict = true })
	mesh.check(context.Background())
	if calls := link.take(); !slices.Equal(calls, []string{"conflicts 10.210.3.0/24", "down"}) || link.present {
		t.Fatalf("an overlapping range kept the mesh up: %v", calls)
	}
}

// #654: a set with a pool that already overlaps a network of the server is applied without it.
func TestMeshLeavesOutAPoolThatOverlapsWhenTheSetArrives(t *testing.T) {
	mesh, link, _ := testMesh(t)
	link.set(func(l *fakeLink) { l.conflictOn = netip.MustParsePrefix("10.216.0.0/13") })
	if err := apply(t, mesh, pooledPeers()); err != nil {
		t.Fatal(err)
	}
	want := []string{"conflicts 10.210.3.0/24", "conflicts 10.216.0.0/13 except 10.216.56.0/21", "up 10.210.3.7/24", "configure"}
	if calls := link.take(); !slices.Equal(calls, want) || !mesh.PoolOverlaps() || mesh.Version() != 5 {
		t.Fatalf("calls %v, overlaps %v, version %d", calls, mesh.PoolOverlaps(), mesh.Version())
	}
	// A set without a pool clears it.
	if err := apply(t, mesh, validPeers()); err != nil {
		t.Fatal(err)
	}
	if mesh.PoolOverlaps() {
		t.Fatal("a set without a pool still overlaps")
	}
}

// #654: once shipkeep0 is down for its range, the pool is no longer said to overlap: the private
// network reports the range, and a set without a pool, refused for the range too, clears nothing.
func TestMeshForgetsThePoolOverlapOnceDown(t *testing.T) {
	mesh, link, _ := testMesh(t)
	link.set(func(l *fakeLink) { l.conflictOn = netip.MustParsePrefix("10.216.0.0/13") })
	if err := apply(t, mesh, pooledPeers()); err != nil {
		t.Fatal(err)
	}
	if !mesh.PoolOverlaps() {
		t.Fatal("the pool was not left out")
	}
	link.set(func(l *fakeLink) { l.conflict = true })
	mesh.check(context.Background())
	if link.present || mesh.Version() != 0 {
		t.Fatalf("an overlapping range kept the mesh up: version %d", mesh.Version())
	}
	if mesh.PoolOverlaps() {
		t.Fatal("the pool still overlaps while no set runs")
	}
	if err := apply(t, mesh, validPeers()); err == nil || mesh.PoolOverlaps() {
		t.Fatalf("err %v, overlaps %v", err, mesh.PoolOverlaps())
	}
}
