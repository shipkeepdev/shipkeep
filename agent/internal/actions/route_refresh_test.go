package actions

import (
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/caddy"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

var routeKey = caddy.RouteID("api-prod")

func at(address string) map[string]string { return map[string]string{"sk-acme": address} }

func stoppedContainer(address string) fakeContainers {
	stopped := runningContainer(true, at(address))
	stopped.State.Running = false
	return fakeContainers{"sk-api-1": stopped}
}

// routedTo is a route the agent applied to dials, with weights when given.
func routedTo(dials []string, weights ...int) caddy.Route {
	upstreams := make([]caddy.Upstream, 0, len(dials))
	for _, dial := range dials {
		upstreams = append(upstreams, caddy.Upstream{Dial: dial})
	}
	return caddy.Route{ID: routeKey, Handle: []caddy.Handler{proxyHandler(upstreams, weights, len(weights) > 0)}}
}

// recordedRoute is a router holding route, and the record the agent keeps of it.
func recordedRoute(route caddy.Route, record journal.RouteRecord) (*fakeRouter, *fakeRecords) {
	records := &fakeRecords{routes: map[string]journal.RouteRecord{routeKey: record}}
	router := &fakeRouter{routes: map[string]caddy.Route{routeKey: route}, book: &RouteBook{Store: records}}
	return router, records
}

// oneContainer is the record of a route to sk-api-1 that the agent applied at 172.18.0.5.
func oneContainer() journal.RouteRecord {
	return journal.RouteRecord{
		Upstreams: []journal.RouteUpstream{{Container: "sk-api-1", Port: 8080, Weight: 1}},
		Written:   [][]string{{"172.18.0.5:8080"}},
	}
}

// asked is a route as its record keeps it.
func asked(t *testing.T, route *agentv1.Route) []byte {
	t.Helper()
	encoded, err := proto.MarshalOptions{Deterministic: true}.Marshal(route)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func refresh(t *testing.T, router *fakeRouter, containers Containers) error {
	t.Helper()
	return RouteRefresher{Router: router, Containers: containers, Book: router.book}.Refresh(context.Background())
}

func dialsOf(router *fakeRouter) []string {
	router.mu.Lock()
	defer router.mu.Unlock()
	return dials(router.routes[routeKey])
}

func TestRoutesRecordTheirContainersBeforeCaddyGetsThem(t *testing.T) {
	records := &fakeRecords{}
	router := &fakeRouter{routes: map[string]caddy.Route{}, book: &RouteBook{Store: records}, containers: fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.5")),
	}}
	var slept []time.Duration
	route := validRoute("")
	route.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080, Weight: 3}, {Address: "10.210.0.4:8080"}}
	// The record is written ahead: when Caddy gets the route, it is already there.
	router.onWrite = func() {
		if record := records.record(routeKey); len(record.Written) != 1 {
			t.Errorf("Caddy written before the record: %+v", record)
		}
	}
	if !succeeded(routeRequest(t, router, &slept, upsert(route))) {
		t.Fatal("route not applied")
	}
	want := journal.RouteRecord{
		Upstreams: []journal.RouteUpstream{{Container: "sk-api-1", Port: 8080, Weight: 3}, {Address: "10.210.0.4:8080", Weight: 1}},
		Written:   [][]string{{"172.18.0.5:8080", "10.210.0.4:8080"}},
		Route:     asked(t, route),
	}
	if got := records.record(routeKey); !reflect.DeepEqual(got, want) {
		t.Fatalf("recorded %+v, want %+v", got, want)
	}
	router.onWrite = nil
	// The maintenance page is recorded too, with nothing to follow, so that it can be written
	// again (#904).
	maintenance := validRoute("")
	maintenance.Upstreams, maintenance.Maintenance = nil, true
	want = journal.RouteRecord{Upstreams: []journal.RouteUpstream{}, Written: [][]string{{}}, Route: asked(t, maintenance)}
	if !succeeded(routeRequest(t, router, &slept, upsert(maintenance))) || !reflect.DeepEqual(records.record(routeKey), want) {
		t.Fatalf("the maintenance page recorded as %+v", records.record(routeKey))
	}
	if !succeeded(routeRequest(t, router, &slept, upsert(route))) || len(records.routes) != 1 || len(records.record(routeKey).Upstreams) != 2 {
		t.Fatal("route not recorded again")
	}
	remove := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveRoute{RemoveRoute: &agentv1.RemoveRoute{RouteId: "api-prod"}}}
	if !succeeded(routeRequest(t, router, &slept, remove)) || len(records.routes) != 0 {
		t.Fatalf("a removed route kept its record: %v", records.routes)
	}
}

// A route Caddy refused keeps the old one in place, which holds none of the recorded dials: the
// refresh leaves it alone instead of giving it the new route's upstreams.
func TestARefusedRouteIsNotCompletedByTheRefresh(t *testing.T) {
	router, records := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
	router.containers = fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.5")),
		"sk-api-2": runningContainer(true, at("172.18.0.6")),
	}
	router.failUpsert = true
	route := validRoute("")
	route.Upstreams = []*agentv1.Upstream{{Container: "sk-api-2", Port: 8080}}
	var slept []time.Duration
	if succeeded(routeRequest(t, router, &slept, upsert(route))) {
		t.Fatal("refused route reported applied")
	}
	if err := refresh(t, router, router.containers); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.5:8080"}) {
		t.Fatalf("the refresh changed the route Caddy kept: %v (record %+v)", got, records.record(routeKey))
	}
	// The record describes the route Caddy kept again, so that route still follows its container.
	if record := records.record(routeKey); !reflect.DeepEqual(record, oneContainer()) {
		t.Fatalf("record after a refused upsert: %+v, want the one before it", record)
	}
	if err := refresh(t, router, fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.9:8080"}) {
		t.Fatalf("the route Caddy kept no longer follows its container: %v", got)
	}

	// A refused first route leaves no record behind.
	router.routes, records.routes = map[string]caddy.Route{}, map[string]journal.RouteRecord{}
	if succeeded(routeRequest(t, router, &slept, upsert(route))) {
		t.Fatal("refused route reported applied")
	}
	if len(records.routes) != 0 {
		t.Fatalf("a refused first route kept a record: %v", records.routes)
	}
}

// The same addresses in another order still carry their own weights: the refresh compares the
// weights Caddy holds, not only the dials.
func TestRouteRefresherRewritesWeightsThatMovedWithTheirAddresses(t *testing.T) {
	record := journal.RouteRecord{
		Upstreams: []journal.RouteUpstream{
			{Container: "sk-api-1", Port: 8080, Weight: 99},
			{Container: "sk-api-2", Port: 8080, Weight: 1},
			{Container: "sk-api-3", Port: 8080, Weight: 1},
		},
		// sk-api-2 was down: the route holds sk-api-1 and sk-api-3.
		Written: [][]string{{"172.18.0.5:8080", "172.18.0.7:8080"}},
	}
	router, _ := recordedRoute(routedTo([]string{"172.18.0.5:8080", "172.18.0.7:8080"}, 99, 1), record)
	// sk-api-1 is gone, and sk-api-2 came back at the address sk-api-1 had.
	stopped := runningContainer(true, at("172.18.0.9"))
	stopped.State.Running = false
	containers := fakeContainers{
		"sk-api-1": stopped,
		"sk-api-2": runningContainer(true, at("172.18.0.5")),
		"sk-api-3": runningContainer(true, at("172.18.0.7")),
	}
	if err := refresh(t, router, containers); err != nil {
		t.Fatal(err)
	}
	router.mu.Lock()
	handler := router.routes[routeKey].Handle[0]
	router.mu.Unlock()
	if got := installedWeights(handler); !slices.Equal(got, []int{1, 1}) {
		t.Fatalf("weights %v: sk-api-2 serves the first address with sk-api-1's weight", got)
	}
}

func TestARouteKeepsItsRecordUntilCaddyRemovesIt(t *testing.T) {
	router, records := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
	router.failRemove = true
	remove := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveRoute{RemoveRoute: &agentv1.RemoveRoute{RouteId: "api-prod"}}}
	var slept []time.Duration
	if succeeded(routeRequest(t, router, &slept, remove)) {
		t.Fatal("failed removal reported done")
	}
	if _, kept := records.routes[routeKey]; !kept {
		t.Fatal("record forgotten while Caddy still holds the route")
	}
	// The route stays, and keeps following its container.
	if err := refresh(t, router, fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.9:8080"}) {
		t.Fatalf("route not followed after a failed removal: %v", got)
	}
}

// A container that came back at another address gets its traffic back; a route written by
// anything but the agent is left alone (ADR 0017, PLAN M1.6).
func TestRouteRefresherFollowsAContainerThatMoved(t *testing.T) {
	moved := fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}
	router, records := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
	if err := refresh(t, router, moved); err != nil {
		t.Fatal(err)
	}
	if got, record := dialsOf(router), records.record(routeKey); !slices.Equal(got, []string{"172.18.0.9:8080"}) || !reflect.DeepEqual(record.Written, [][]string{{"172.18.0.9:8080"}}) {
		t.Fatalf("route not moved: %v, recorded %+v", got, record)
	}

	// Not a list the agent wrote: left to whoever wrote it.
	router, _ = recordedRoute(routedTo([]string{"172.18.0.7:8080"}), oneContainer())
	if err := refresh(t, router, moved); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.7:8080"}) {
		t.Fatalf("a route the agent did not write was overwritten: %v", got)
	}
}

// Two replicas exchange their addresses across a restart: each keeps its weight.
func TestRouteRefresherFollowsReplicasThatSwappedAddresses(t *testing.T) {
	record := journal.RouteRecord{
		Upstreams: []journal.RouteUpstream{{Container: "sk-api-1", Port: 8080, Weight: 99}, {Container: "sk-api-2", Port: 8080, Weight: 1}},
		Written:   [][]string{{"172.18.0.5:8080", "172.18.0.9:8080"}},
	}
	router, _ := recordedRoute(routedTo([]string{"172.18.0.5:8080", "172.18.0.9:8080"}, 99, 1), record)
	swapped := fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.9")),
		"sk-api-2": runningContainer(true, at("172.18.0.5")),
	}
	if err := refresh(t, router, swapped); err != nil {
		t.Fatal(err)
	}
	want := routedTo([]string{"172.18.0.9:8080", "172.18.0.5:8080"}, 99, 1)
	if got := router.routes[routeKey]; !reflect.DeepEqual(got.Handle, want.Handle) {
		t.Fatalf("swap not followed: %+v", got.Handle)
	}
}

// A container that does not run gets no traffic: its old address may be another container's now.
// With none left, the route answers 503, and it proxies again once the container runs.
func TestRouteRefresherSendsNothingToAStoppedContainer(t *testing.T) {
	record := journal.RouteRecord{
		Upstreams: []journal.RouteUpstream{{Container: "sk-api-1", Port: 8080, Weight: 1}, {Container: "sk-api-2", Port: 8080, Weight: 1}},
		Written:   [][]string{{"172.18.0.5:8080", "172.18.0.6:8080"}},
	}
	router, _ := recordedRoute(routedTo([]string{"172.18.0.5:8080", "172.18.0.6:8080"}), record)
	containers := fakeContainers{"sk-api-2": runningContainer(true, at("172.18.0.6"))}
	if err := refresh(t, router, containers); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.6:8080"}) {
		t.Fatalf("traffic still sent to the stopped container's address: %v", got)
	}
	// Neither runs; one is not even managed any more under that name.
	containers = stoppedContainer("172.18.0.5")
	containers["sk-api-2"] = runningContainer(false, at("172.18.0.6"))
	if err := refresh(t, router, containers); err != nil {
		t.Fatal(err)
	}
	if handler := router.routes[routeKey].Handle[0]; !caddy.IsUnavailable(handler) {
		t.Fatalf("a route with no running container still proxies: %+v", handler)
	}
	containers = fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.8"))}
	if err := refresh(t, router, containers); err != nil {
		t.Fatal(err)
	}
	if got := router.routes[routeKey].Handle[0]; got.Handler != "reverse_proxy" || !slices.Equal(dialsOf(router), []string{"172.18.0.8:8080"}) {
		t.Fatalf("route not back on its running container: %+v", got)
	}
}

// When Docker does not answer, nothing is dropped on a guess.
func TestRouteRefresherChangesNothingWithoutDocker(t *testing.T) {
	router, _ := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
	if err := refresh(t, router, downContainers{}); err == nil {
		t.Fatal("no error reported")
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.5:8080"}) {
		t.Fatalf("route changed without Docker: %v", got)
	}
	// Two upstreams that would share an address: the route is left as it is.
	record := oneContainer()
	record.Upstreams = append(record.Upstreams, journal.RouteUpstream{Address: "172.18.0.9:8080", Weight: 1})
	record.Written = [][]string{{"172.18.0.5:8080", "172.18.0.9:8080"}}
	router, _ = recordedRoute(routedTo([]string{"172.18.0.5:8080", "172.18.0.9:8080"}), record)
	if err := refresh(t, router, fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}); err == nil {
		t.Fatal("duplicate address not reported")
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.5:8080", "172.18.0.9:8080"}) {
		t.Fatalf("route given a duplicate address: %v", got)
	}
}

// Whichever write fails, the next passes bring the route and its record back together, and the
// route keeps following its container.
func TestRouteRefresherRecoversFromAFailedWrite(t *testing.T) {
	moved := func(address string) fakeContainers {
		return fakeContainers{"sk-api-1": runningContainer(true, at(address))}
	}
	cases := map[string]func(*fakeRouter, *fakeRecords){
		"the record written ahead": func(_ *fakeRouter, records *fakeRecords) { records.failSet = []bool{true} },
		"the write to Caddy":       func(router *fakeRouter, _ *fakeRecords) { router.failUpdate = true },
		"the record after it":      func(_ *fakeRouter, records *fakeRecords) { records.failSet = []bool{false, true} },
	}
	for name, fail := range cases {
		t.Run(name, func(t *testing.T) {
			router, records := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
			fail(router, records)
			if err := refresh(t, router, moved("172.18.0.9")); err == nil {
				t.Fatal("failure not reported")
			}
			router.failUpdate = false
			if err := refresh(t, router, moved("172.18.0.9")); err != nil {
				t.Fatal(err)
			}
			if got, record := dialsOf(router), records.record(routeKey); !slices.Equal(got, []string{"172.18.0.9:8080"}) || !reflect.DeepEqual(record.Written, [][]string{{"172.18.0.9:8080"}}) {
				t.Fatalf("not recovered: route %v, record %+v", got, record)
			}
			// It moves again later: the record still matches the route.
			if err := refresh(t, router, moved("172.18.0.3")); err != nil {
				t.Fatal(err)
			}
			if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.3:8080"}) {
				t.Fatalf("route no longer followed: %v", got)
			}
		})
	}
}

// The route actions and the refresher write a route and its record under one lock, so that an
// action never lands between the refresh's route write and its record write.
func TestRouteWritesAndTheirRecordsShareOneLock(t *testing.T) {
	router, _ := recordedRoute(routedTo([]string{"172.18.0.5:8080"}), oneContainer())
	router.containers = fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}
	writes := 0
	router.onWrite = func() {
		writes++
		if router.book.mu.TryLock() {
			router.book.mu.Unlock()
			t.Error("a route was written without the book's lock")
		}
	}
	if err := refresh(t, router, router.containers); err != nil {
		t.Fatal(err)
	}
	route := validRoute("")
	route.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080}}
	var slept []time.Duration
	if !succeeded(routeRequest(t, router, &slept, upsert(route))) {
		t.Fatal("route not applied")
	}
	remove := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveRoute{RemoveRoute: &agentv1.RemoveRoute{RouteId: "api-prod"}}}
	if !succeeded(routeRequest(t, router, &slept, remove)) {
		t.Fatal("route not removed")
	}
	if writes < 3 {
		t.Fatalf("only %d writes seen", writes)
	}
}

// lostRoutes applies routes through the action, then empties the router as Caddy is after losing
// its saved configuration: no Shipkeep server, no route, no host without TLS (#904). It returns the
// routes as Caddy had them.
func lostRoutes(t *testing.T, router *fakeRouter, routes ...*agentv1.Route) map[string]caddy.Route {
	t.Helper()
	var slept []time.Duration
	for _, route := range routes {
		if !succeeded(routeRequest(t, router, &slept, upsert(route))) {
			t.Fatalf("route %s not applied", route.GetRouteId())
		}
	}
	router.mu.Lock()
	defer router.mu.Unlock()
	applied := router.routes
	router.routes, router.plain, router.server = map[string]caddy.Route{}, nil, false
	return applied
}

// A route Caddy lost with its saved configuration is written again from its record within one
// pass, without the control plane: proxying to its container where it runs now, with its weights
// and TLS setting, or as the maintenance page (#904, CLAUDE.md rule 10).
func TestARouteCaddyLostIsWrittenAgainFromItsRecord(t *testing.T) {
	records := &fakeRecords{}
	router := &fakeRouter{routes: map[string]caddy.Route{}, book: &RouteBook{Store: records}, containers: fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.5")),
	}}
	weighted := validRoute("")
	weighted.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080, Weight: 3}, {Address: "10.210.0.4:8080"}}
	plain := &agentv1.Route{RouteId: "docs", Hosts: []string{"docs.acme.example.com"}, TlsMode: agentv1.TlsMode_TLS_MODE_OFF,
		Upstreams: []*agentv1.Upstream{{Address: "10.210.0.7:3000"}}}
	maintenance := &agentv1.Route{RouteId: "shop", Hosts: []string{"shop.acme.example.com"}, Maintenance: true}
	applied := lostRoutes(t, router, weighted, plain, maintenance)

	// sk-api-1 came back at another address meanwhile.
	moved := fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.9"))}
	if err := refresh(t, router, moved); err != nil {
		t.Fatal(err)
	}
	if !router.server {
		t.Fatal("the Shipkeep server was not created again")
	}
	want := routedTo([]string{"172.18.0.9:8080", "10.210.0.4:8080"}, 3, 1)
	if got := router.routes[routeKey]; !reflect.DeepEqual(got.Handle, want.Handle) || !reflect.DeepEqual(got.Match, applied[routeKey].Match) {
		t.Fatalf("route to the container restored as %#v, want handle %#v", got, want.Handle)
	}
	if record := records.record(routeKey); !reflect.DeepEqual(record.Written, [][]string{{"172.18.0.9:8080", "10.210.0.4:8080"}}) {
		t.Fatalf("record after the restore: %+v", record)
	}
	for _, id := range []string{caddy.RouteID("docs"), caddy.RouteID("shop")} {
		if got := router.routes[id]; !reflect.DeepEqual(got, applied[id]) {
			t.Errorf("%s restored as %+v, want %+v", id, got, applied[id])
		}
	}
	if !slices.Equal(router.plain, []string{"docs.acme.example.com"}) {
		t.Errorf("hosts without TLS after the restore: %v", router.plain)
	}
	// The next pass finds them all there and writes nothing.
	writes := 0
	router.onWrite = func() { writes++ }
	if err := refresh(t, router, moved); err != nil {
		t.Fatal(err)
	}
	router.mu.Lock()
	defer router.mu.Unlock()
	if len(router.routes) != 3 {
		t.Fatalf("routes after a second pass: %v", slices.Collect(maps.Keys(router.routes)))
	}
	if writes != 3 {
		t.Fatalf("%d writes on the second pass, want the 3 reads of UpdateRoute only", writes)
	}
}

// A restored route sends nothing to a container that does not run: it answers 503 until the
// container runs again, as any refreshed route does.
func TestARestoredRouteSendsNothingToAStoppedContainer(t *testing.T) {
	records := &fakeRecords{}
	router := &fakeRouter{routes: map[string]caddy.Route{}, book: &RouteBook{Store: records}, containers: fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.5")),
	}}
	route := validRoute("")
	route.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080}}
	lostRoutes(t, router, route)
	if err := refresh(t, router, stoppedContainer("172.18.0.5")); err != nil {
		t.Fatal(err)
	}
	if got := router.routes[routeKey]; len(got.Handle) != 1 || !caddy.IsUnavailable(got.Handle[0]) {
		t.Fatalf("restored route with its container stopped: %+v", got.Handle)
	}
	if err := refresh(t, router, fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.8"))}); err != nil {
		t.Fatal(err)
	}
	if got := dialsOf(router); !slices.Equal(got, []string{"172.18.0.8:8080"}) {
		t.Fatalf("restored route not back on its container: %v", got)
	}
}

// What the refresher writes again passes the route action's checks: a record without the route
// as asked (agents up to 0.1.0-beta.6), one that does not decode or validate, one for another id
// and one that takes a reserved host are never written. A record that cannot be updated stops the
// write.
func TestOnlyAValidRecordedRouteIsWrittenAgain(t *testing.T) {
	good := validRoute("")
	good.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080}}
	traversal := validRoute("")
	traversal.Upstreams = []*agentv1.Upstream{{Container: "../sk-api-1", Port: 8080}}
	injected := validRoute("172.18.0.5:8080")
	injected.Hosts = []string{"api.acme.example.com\"},{\"host\":[\"*"}
	other := validRoute("172.18.0.5:8080")
	other.RouteId = "other-app"
	reserved := validRoute("172.18.0.5:8080")
	reserved.Hosts = []string{"*.shipkeep.example.com"}
	running := fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.5"))}
	cases := map[string]struct {
		route    []byte
		failSet  []bool
		reported bool
	}{
		"no route as asked":   {},
		"not a route":         {route: []byte{0xff, 0xff, 0xff}, reported: true},
		"path traversal":      {route: asked(t, traversal), reported: true},
		"injected host":       {route: asked(t, injected), reported: true},
		"another id":          {route: asked(t, other), reported: true},
		"reserved host":       {route: asked(t, reserved), reported: true},
		"record not updated":  {route: asked(t, good), failSet: []bool{true}, reported: true},
		"oversized host list": {route: asked(t, &agentv1.Route{RouteId: "api-prod", Hosts: slices.Repeat([]string{"a.example.com"}, 33), Maintenance: true}), reported: true},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			record := oneContainer()
			record.Route = c.route
			records := &fakeRecords{routes: map[string]journal.RouteRecord{routeKey: record}, failSet: c.failSet}
			router := &fakeRouter{routes: map[string]caddy.Route{}, book: &RouteBook{Store: records}}
			err := RouteRefresher{Router: router, Containers: running, Book: router.book, Reserved: []string{"cp.shipkeep.example.com"}}.Refresh(context.Background())
			if (err != nil) != c.reported {
				t.Fatalf("error %v, reported %v", err, c.reported)
			}
			if len(router.routes) != 0 {
				t.Fatalf("written: %+v", router.routes)
			}
		})
	}
}

// A record written by an agent up to 0.1.0-beta.6 has no route as asked. The refresh takes it from
// the route Caddy holds when that is exactly what the route action writes, so that the route comes
// back if Caddy loses it later; a route that holds anything else is not taken as asked.
func TestAnOlderRecordTakesItsRouteFromCaddy(t *testing.T) {
	held := routedTo([]string{"172.18.0.5:8080"})
	held.Match, held.Terminal = []caddy.Match{caddy.HostMatch([]string{"api.acme.example.com"}, caddy.HTTPS)}, true
	router, records := recordedRoute(held, oneContainer())
	running := fakeContainers{"sk-api-1": runningContainer(true, at("172.18.0.5"))}
	if err := refresh(t, router, running); err != nil {
		t.Fatal(err)
	}
	var route agentv1.Route
	if err := proto.Unmarshal(records.record(routeKey).Route, &route); err != nil {
		t.Fatal(err)
	}
	if route.GetRouteId() != "api-prod" || !slices.Equal(route.GetHosts(), []string{"api.acme.example.com"}) || route.GetTlsMode() != agentv1.TlsMode_TLS_MODE_AUTO_HTTP ||
		len(route.GetUpstreams()) != 1 || route.GetUpstreams()[0].GetContainer() != "sk-api-1" || route.GetUpstreams()[0].GetPort() != 8080 {
		t.Fatalf("taken as asked: %v", &route)
	}
	// Caddy loses it: it comes back as it was.
	router.mu.Lock()
	router.routes, router.server = map[string]caddy.Route{}, false
	router.mu.Unlock()
	if err := refresh(t, router, running); err != nil {
		t.Fatal(err)
	}
	if got := router.routes[routeKey]; !reflect.DeepEqual(got, held) {
		t.Fatalf("restored as %+v, want %+v", got, held)
	}

	for name, match := range map[string]caddy.Match{
		"no host bound":   {Host: []string{"api.acme.example.com"}, Protocol: caddy.HTTPS},
		"a path":          {Host: []string{"api.acme.example.com"}, Path: []string{"/admin"}, Protocol: caddy.HTTPS, HeaderRegexp: caddy.HostMatch(nil, "").HeaderRegexp},
		"an invalid host": caddy.HostMatch([]string{"api acme"}, caddy.HTTPS),
		// The typed match is the action's, but Caddy holds a method restriction too.
		"an unknown field": caddy.HostMatch([]string{"api.acme.example.com"}, caddy.HTTPS),
	} {
		other := held
		other.Match = []caddy.Match{match}
		router, records := recordedRoute(other, oneContainer())
		if name == "an unknown field" {
			router.raw = map[string]json.RawMessage{routeKey: json.RawMessage(`{"@id":"sk-route-api-prod","match":[{"host":["api.acme.example.com"],"header_regexp":{"Host":{"pattern":"^[^:]+(:443|:80)?$"}},"protocol":"https","method":["GET"]}],"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"172.18.0.5:8080"}]}],"terminal":true}`)}
		}
		if err := refresh(t, router, running); err != nil {
			t.Fatal(err)
		}
		if got := records.record(routeKey).Route; got != nil {
			t.Errorf("%s: taken as asked", name)
		}
	}
}

// A removal that Caddy finished, cut short before the record was forgotten, is never undone by the
// refresh: the record notes the removal before Caddy is written.
func TestARouteBeingRemovedIsNeverWrittenAgain(t *testing.T) {
	records := &fakeRecords{}
	router := &fakeRouter{routes: map[string]caddy.Route{}, book: &RouteBook{Store: records}, containers: fakeContainers{
		"sk-api-1": runningContainer(true, at("172.18.0.5")),
	}}
	route := validRoute("")
	route.Upstreams = []*agentv1.Upstream{{Container: "sk-api-1", Port: 8080}}
	lostRoutes(t, router, route)
	router.server = true
	// The removal noted, then the agent stopped: Caddy no longer has the route, the record stays.
	router.onWrite = func() {
		if !records.record(routeKey).Removing {
			t.Error("Caddy written before the removal was noted")
		}
	}
	router.routes[routeKey] = routedTo([]string{"172.18.0.5:8080"})
	router.failRemove = true
	remove := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveRoute{RemoveRoute: &agentv1.RemoveRoute{RouteId: "api-prod"}}}
	var slept []time.Duration
	if succeeded(routeRequest(t, router, &slept, remove)) {
		t.Fatal("a failed removal reported done")
	}
	router.onWrite = nil
	if got := records.record(routeKey); !got.Removing {
		t.Fatalf("record after the removal began: %+v", got)
	}
	delete(router.routes, routeKey)
	if err := refresh(t, router, router.containers); err != nil {
		t.Fatal(err)
	}
	if _, back := router.routes[routeKey]; back {
		t.Fatal("a route being removed was written again")
	}
	// A new UpsertRoute asks for it again: it is recorded anew, and written again if lost.
	if !succeeded(routeRequest(t, router, &slept, upsert(route))) || records.record(routeKey).Removing {
		t.Fatalf("record after a new upsert: %+v", records.record(routeKey))
	}
}
