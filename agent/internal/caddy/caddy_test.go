package caddy

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAdmin keeps the server config and routes by id, enough to exercise the client's calls.
type fakeAdmin struct {
	mu     sync.Mutex
	apps   bool
	server bool
	routes map[string]json.RawMessage
	// order lists route ids as Caddy keeps them; ids set directly in routes come after, sorted.
	order    []string
	skip     []string
	requests []string
	// gate, when set, holds the first request "METHOD path" named gated until it is closed; reached is
	// closed when that request arrives.
	gated         string
	gate, reached chan struct{}
	// failRoutes makes Caddy refuse every route write.
	failRoutes bool
	// metrics is the request metrics setting, when a test sets one.
	metrics string
	// fields are the Shipkeep server's fields other than routes and automatic_https.
	fields map[string]json.RawMessage
	// stale makes Caddy refuse that many server writes with 412, as after a change in between.
	stale int
	// noETag makes Caddy answer the server without an ETag, as one that predates them.
	noETag bool
	// between is a route another writer adds when a server write is refused with 412.
	between json.RawMessage
	// written is the body of the last server write.
	written []byte
}

const serverPath = "/config/apps/http/servers/" + Server

// serverJSON is the Shipkeep server as Caddy answers it: its fields, routes and hosts without TLS.
func (f *fakeAdmin) serverJSON() []byte {
	object := map[string]any{}
	for name, value := range f.fields {
		object[name] = value
	}
	if f.fields == nil {
		object["listen"] = []string{":443"}
	}
	ids := f.ordered()
	if len(ids) > 0 {
		routes := make([]json.RawMessage, 0, len(ids))
		for _, id := range ids {
			routes = append(routes, f.routes[id])
		}
		object["routes"] = routes
	}
	if f.skip != nil {
		object["automatic_https"] = map[string][]string{"skip": f.skip}
	}
	body, _ := json.Marshal(object)
	return body
}

// etag is the ETag Caddy answers for the server: its path and a hash of its configuration.
func (f *fakeAdmin) etag() string {
	sum := sha256.Sum256(f.serverJSON())
	return fmt.Sprintf(`"%s %x"`, serverPath, sum[:8])
}

// writeServer stores a server write, as Caddy replaces the whole value at the path.
func (f *fakeAdmin) writeServer(body []byte) {
	var object map[string]json.RawMessage
	_ = json.Unmarshal(body, &object)
	var list []json.RawMessage
	_ = json.Unmarshal(object["routes"], &list)
	f.routes, f.order = map[string]json.RawMessage{}, []string{}
	for _, raw := range list {
		var route Route
		_ = json.Unmarshal(raw, &route)
		f.routes[route.ID] = raw
		f.order = append(f.order, route.ID)
	}
	f.skip = nil
	if raw, ok := object["automatic_https"]; ok {
		var automatic automaticHTTPS
		_ = json.Unmarshal(raw, &automatic)
		f.skip = automatic.Skip
		if f.skip == nil {
			f.skip = []string{}
		}
	}
	delete(object, "routes")
	delete(object, "automatic_https")
	f.fields = object
}

func (f *fakeAdmin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	gated := f.gate != nil && r.Method+" "+r.URL.Path == f.gated
	gate, reached := f.gate, f.reached
	if gated {
		// Once: the same request made again afterwards goes through.
		f.gated = ""
	}
	f.mu.Unlock()
	if gated {
		close(reached)
		<-gate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, r.Method+" "+r.URL.Path)
	body, _ := io.ReadAll(r.Body)
	routeWrite := (r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/routes")) ||
		(r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/id/")) ||
		(r.Method == http.MethodPatch && r.URL.Path == "/config/apps/http/servers/"+Server+"/routes")
	switch {
	case (routeWrite || (r.Method == http.MethodPatch && r.URL.Path == serverPath)) && f.failRoutes:
		http.Error(w, "private config detail", http.StatusBadRequest)
	case r.Method == http.MethodGet && r.URL.Path == serverPath && f.server:
		if !f.noETag {
			w.Header().Set("Etag", f.etag())
		}
		_, _ = w.Write(f.serverJSON())
	case r.Method == http.MethodPatch && r.URL.Path == serverPath && f.server:
		if f.stale > 0 || r.Header.Get("If-Match") != f.etag() {
			f.stale = max(f.stale-1, 0)
			if f.between != nil {
				var route Route
				_ = json.Unmarshal(f.between, &route)
				f.routes[route.ID], f.between = f.between, nil
			}
			http.Error(w, `{"error":"If-Match header did not match current config hash"}`, http.StatusPreconditionFailed)
			return
		}
		f.written = body
		f.writeServer(body)
	case (r.Method == http.MethodPut || r.Method == http.MethodPatch) && r.URL.Path == "/config/apps/http/servers/"+Server+"/automatic_https":
		var value automaticHTTPS
		_ = json.Unmarshal(body, &value)
		f.skip = value.Skip
		if f.skip == nil {
			f.skip = []string{}
		}
	case r.Method == http.MethodGet && r.URL.Path == "/config":
		_, _ = w.Write([]byte(`{"admin":{"listen":"unix//run/caddy.sock"}}`))
	case r.Method == http.MethodGet && r.URL.Path == "/config/apps":
		writeExists(w, f.apps)
	case r.Method == http.MethodGet && r.URL.Path == "/config/apps/http/servers/"+Server+"/routes" && f.server:
		ids := f.ordered()
		list := make([]json.RawMessage, 0, len(ids))
		for _, id := range ids {
			list = append(list, f.routes[id])
		}
		_ = json.NewEncoder(w).Encode(list)
	case r.Method == http.MethodGet && r.URL.Path == "/config/apps/http/servers/"+Server+"/automatic_https" && f.skip != nil:
		_ = json.NewEncoder(w).Encode(map[string][]string{"skip": f.skip})
	case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/id/") && strings.HasSuffix(r.URL.Path, "/match"):
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/id/"), "/match")
		var route map[string]json.RawMessage
		if err := json.Unmarshal(f.routes[id], &route); err != nil {
			http.Error(w, "unknown object ID", http.StatusNotFound)
			return
		}
		route["match"] = body
		f.routes[id], _ = json.Marshal(route)
	case f.metrics != "" && r.Method == http.MethodGet && r.URL.Path == "/config/apps/http/metrics":
		_, _ = w.Write([]byte(f.metrics))
	case f.metrics != "" && r.Method == http.MethodPost && r.URL.Path == "/config/apps/http/metrics/per_host":
		f.metrics = `{"per_host":` + strings.TrimSpace(string(body)) + `}`
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/config/apps/http"):
		if !f.apps {
			// As Caddy does for a path below a missing parent.
			http.Error(w, `{"error":"invalid traversal path at: config/apps/http"}`, http.StatusBadRequest)
			return
		}
		writeExists(w, f.server && !strings.HasSuffix(r.URL.Path, "automatic_https"))
	case r.Method == http.MethodPut && r.URL.Path == "/config/apps":
		f.apps, f.server = true, true
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/id/"):
		route, ok := f.routes[strings.TrimPrefix(r.URL.Path, "/id/")]
		if !ok {
			http.Error(w, `{"error":"unknown object ID"}`, http.StatusNotFound)
			return
		}
		_, _ = w.Write(route)
	case r.Method == http.MethodPatch && r.URL.Path == "/config/apps/http/servers/"+Server+"/routes" && f.server:
		// Caddy replaces the whole list at once.
		var list []json.RawMessage
		_ = json.Unmarshal(body, &list)
		f.routes, f.order = map[string]json.RawMessage{}, []string{}
		for _, raw := range list {
			var route Route
			_ = json.Unmarshal(raw, &route)
			f.routes[route.ID] = raw
			f.order = append(f.order, route.ID)
		}
	case r.Method == http.MethodPut && r.URL.Path == "/config/apps/http/servers/"+Server+"/routes/0" && f.server:
		// Caddy inserts before the index.
		var route Route
		_ = json.Unmarshal(body, &route)
		f.order = append([]string{route.ID}, slices.DeleteFunc(f.ordered(), func(id string) bool { return id == route.ID })...)
		f.routes[route.ID] = body
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/routes"),
		r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/id/"):
		var route Route
		_ = json.Unmarshal(body, &route)
		if _, known := f.routes[route.ID]; !known {
			f.order = append(f.ordered(), route.ID)
		}
		f.routes[route.ID] = body
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/id/"):
		id := strings.TrimPrefix(r.URL.Path, "/id/")
		if _, ok := f.routes[id]; !ok {
			http.Error(w, "private config detail", http.StatusNotFound)
			return
		}
		delete(f.routes, id)
		f.order = slices.DeleteFunc(f.ordered(), func(other string) bool { return other == id })
	case r.Method == http.MethodPut || r.Method == http.MethodPatch:
	default:
		http.Error(w, "private config detail", http.StatusBadRequest)
	}
}

// ordered returns the route ids in Caddy's order: those written through the API first, then any a
// test placed directly in routes, sorted.
func (f *fakeAdmin) ordered() []string {
	ids := slices.DeleteFunc(slices.Clone(f.order), func(id string) bool { _, ok := f.routes[id]; return !ok })
	for _, id := range slices.Sorted(maps.Keys(f.routes)) {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids
}

func writeExists(w http.ResponseWriter, exists bool) {
	if exists {
		_, _ = w.Write([]byte(`{}`))
		return
	}
	_, _ = w.Write([]byte(`null`))
}

func admin(t *testing.T) (*Client, *fakeAdmin) {
	t.Helper()
	dir, err := os.MkdirTemp("", "sk-caddy")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	path := filepath.Join(dir, "admin.sock")
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "unix", path)
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeAdmin{routes: map[string]json.RawMessage{}}
	server := &http.Server{Handler: fake} //nolint:gosec // test server on a private socket
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	client, err := New(path)
	if err != nil {
		t.Fatal(err)
	}
	return client, fake
}

func TestClientBootstrapsWithoutLoadAndUpsertsById(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	route := Route{ID: RouteID("api"), Match: []Match{{Host: []string{"a.example.com"}}}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.2:80"}}}}, Terminal: true}
	if err := client.UpsertRoute(ctx, route); err != nil {
		t.Fatal(err)
	}
	route.Handle[0].Upstreams[0].Dial = "10.0.0.3:80"
	if err := client.UpsertRoute(ctx, route); err != nil {
		t.Fatal(err)
	}
	stored, ok, err := client.Route(ctx, RouteID("api"))
	if err != nil || !ok || stored.Handle[0].Upstreams[0].Dial != "10.0.0.3:80" {
		t.Fatalf("route not replaced: %+v %v %v", stored, ok, err)
	}
	if err := client.RemoveRoute(ctx, RouteID("api"), nil); err != nil {
		t.Fatal(err)
	}
	if _, present, _ := client.Route(ctx, RouteID("api")); present {
		t.Fatal("the route was not removed")
	}
	writes := len(fake.requests)
	if err := client.RemoveRoute(ctx, RouteID("api"), nil); err != nil {
		t.Fatalf("removing a missing route failed: %v", err)
	}
	for _, request := range fake.requests[writes:] {
		if !strings.HasPrefix(request, "GET ") {
			t.Fatalf("removing a missing route wrote: %s", request)
		}
	}
	for _, request := range fake.requests {
		if strings.Contains(request, "/load") {
			t.Fatal("client used /load, which would reset the admin endpoint")
		}
	}
	if !strings.Contains(strings.Join(fake.requests, ","), "PATCH /id/sk-route-api") {
		t.Fatalf("second upsert did not patch by id: %v", fake.requests)
	}
}

// UpdateRoute writes only what change returns, and only when it asks to (ADR 0017).
func TestUpdateRouteRewritesARouteUnderTheLock(t *testing.T) {
	client, _ := admin(t)
	ctx := context.Background()
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	route := Route{ID: RouteID("api"), Match: []Match{{Host: []string{"a.example.com"}}}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.2:80"}}}}, Terminal: true}
	if err := client.UpsertRoute(ctx, route); err != nil {
		t.Fatal(err)
	}
	if err := client.UpdateRoute(ctx, RouteID("api"), func(r Route) (Route, bool) {
		r.Handle[0].Upstreams[0].Dial = "10.0.0.9:80"
		return r, false
	}); err != nil {
		t.Fatal(err)
	}
	if stored, _, _ := client.Route(ctx, RouteID("api")); stored.Handle[0].Upstreams[0].Dial != "10.0.0.2:80" {
		t.Fatalf("written although change said not to: %+v", stored)
	}
	if err := client.UpdateRoute(ctx, RouteID("api"), func(r Route) (Route, bool) {
		r.Handle[0].Upstreams[0].Dial = "10.0.0.9:80"
		return r, true
	}); err != nil {
		t.Fatal(err)
	}
	if stored, _, _ := client.Route(ctx, RouteID("api")); stored.Handle[0].Upstreams[0].Dial != "10.0.0.9:80" {
		t.Fatalf("not rewritten: %+v", stored)
	}
	called := false
	if err := client.UpdateRoute(ctx, RouteID("missing"), func(r Route) (Route, bool) { called = true; return r, true }); err != nil || called {
		t.Fatalf("an absent route was changed: %v %v", called, err)
	}
}

func TestClientHidesCaddyErrors(t *testing.T) {
	client, _ := admin(t)
	err := client.do(context.Background(), http.MethodPost, "/unknown", map[string]string{})
	if err == nil || strings.Contains(err.Error(), "private config detail") {
		t.Fatalf("caddy text leaked: %v", err)
	}
	if _, err := New("relative.sock"); err == nil {
		t.Fatal("accepted a relative socket path")
	}
}

func TestClientKeepsABadRequestAnErrorOutsideBootstrap(t *testing.T) {
	client, _ := admin(t)
	ctx := context.Background()
	// The server does not exist yet: reading below it is Caddy's 400. A write that needs the server
	// fails on it; it never passes for a write that succeeded.
	route := Route{ID: RouteID("a"), Match: []Match{HostMatch([]string{"a.example.com"}, HTTPS)}, Handle: []Handler{}, Terminal: true}
	if err := client.ApplyRoute(ctx, route, nil, nil); !errors.Is(err, errUnreachablePath) {
		t.Fatalf("a 400 from Caddy was not kept as one: %v", err)
	}
	// A removal has nothing to remove there: no route, no hosts without TLS.
	if err := client.RemoveRoute(ctx, RouteID("a"), []string{"a.example.com"}); err != nil {
		t.Fatalf("removal without the http app: %v", err)
	}
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestEnsureServerSecuresRoutesOlderAgentsWrote(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	fake.apps, fake.server = true, true
	fake.skip = []string{"plain.example.com"}
	// Routes as agents up to 0.1.0-alpha.3 stored them, a TLS-off route, a route already secured
	// but without the Host bound of ADR 0024, and a route that is not Shipkeep's.
	fake.routes[RouteID("old")] = json.RawMessage(`{"@id":"sk-route-old","match":[{"host":["a.example.com","*.b.example.com"]}],"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.0.0.2:80"}],"health_checks":{"active":{"uri":"/"}}}],"terminal":true}`)
	fake.routes[RouteID("plain")] = json.RawMessage(`{"@id":"sk-route-plain","match":[{"host":["plain.example.com"]}],"handle":[],"terminal":true}`)
	fake.routes[RouteID("new")] = json.RawMessage(`{"@id":"sk-route-new","match":[{"host":["c.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	fake.routes["control-plane"] = json.RawMessage(`{"@id":"control-plane","match":[{"host":["d.example.com"]}],"handle":[],"terminal":true}`)
	before := map[string]string{}
	for id, route := range fake.routes {
		before[id] = string(route)
	}
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	var old struct {
		Match  []Match           `json:"match"`
		Handle []json.RawMessage `json:"handle"`
	}
	if err := json.Unmarshal(fake.routes[RouteID("old")], &old); err != nil {
		t.Fatal(err)
	}
	if len(old.Match) != 1 || old.Match[0].Protocol != HTTPS || !old.Match[0].bounded() || !slices.Equal(old.Match[0].Host, []string{"a.example.com", "*.b.example.com"}) {
		t.Fatalf("old route not limited to HTTPS with bounded hosts: %+v", old.Match)
	}
	// Only the match changed: fields the agent does not model are kept.
	if len(old.Handle) != 1 || !strings.Contains(string(old.Handle[0]), "health_checks") {
		t.Fatalf("securing the route rewrote its handler: %s", fake.routes[RouteID("old")])
	}
	// The TLS-off route stays on plain HTTP, the secured one keeps HTTPS: both only gain the bound.
	for id, protocol := range map[string]string{RouteID("plain"): "", RouteID("new"): HTTPS} {
		var route Route
		if err := json.Unmarshal(fake.routes[id], &route); err != nil {
			t.Fatal(err)
		}
		if len(route.Match) != 1 || route.Match[0].Protocol != protocol || !route.Match[0].bounded() {
			t.Fatalf("route %s: %s", id, fake.routes[id])
		}
	}
	if string(fake.routes["control-plane"]) != before["control-plane"] {
		t.Fatalf("a route that is not Shipkeep's changed: %s", fake.routes["control-plane"])
	}
	// Every route secured in one write of the server: one load (#438).
	writes := 0
	for _, request := range fake.requests {
		if strings.HasPrefix(request, "PATCH") || strings.HasPrefix(request, "PUT") {
			writes++
			if request != "PATCH "+serverPath {
				t.Fatalf("securing wrote %s", request)
			}
		}
	}
	if writes != 1 {
		t.Fatalf("securing took %d writes: %v", writes, fake.requests)
	}
	// A second pass changes nothing.
	fake.requests = nil
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	for _, request := range fake.requests {
		if strings.HasPrefix(request, "PATCH") || strings.HasPrefix(request, "PUT") {
			t.Fatalf("second pass wrote to Caddy: %v", fake.requests)
		}
	}
}

// A wildcard route lets clients choose the host label of per-host metrics (ADR 0024): they are
// turned off before the route is written, never after.
func TestTurnsPerHostMetricsOffBeforeAWildcardRoute(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	fake.metrics = `{"per_host":true}`
	fake.mu.Unlock()
	if err := client.UpsertRoute(ctx, Route{ID: RouteID("exact"), Match: []Match{HostMatch([]string{"a.example.com"}, HTTPS)}}); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	if fake.metrics != `{"per_host":true}` {
		t.Fatalf("an exact route turned metrics off: %s", fake.metrics)
	}
	fake.requests = nil
	fake.mu.Unlock()
	if err := client.UpsertRoute(ctx, Route{ID: RouteID("wild"), Match: []Match{HostMatch([]string{"*.example.com"}, HTTPS)}}); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	off := slices.Index(fake.requests, "POST /config/apps/http/metrics/per_host")
	written := slices.Index(fake.requests, "POST /config/apps/http/servers/"+Server+"/routes")
	if fake.metrics != `{"per_host":false}` || off < 0 || written < off {
		t.Fatalf("metrics %s, requests %v", fake.metrics, fake.requests)
	}
}

func TestSecureRoutesCreatesNothingWithoutTheServer(t *testing.T) {
	client, fake := admin(t)
	if err := client.SecureRoutes(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, request := range fake.requests {
		if !strings.HasPrefix(request, "GET") {
			t.Fatalf("SecureRoutes wrote to Caddy without a Shipkeep server: %v", fake.requests)
		}
	}
	fake.apps, fake.server = true, true
	fake.routes[RouteID("old")] = json.RawMessage(`{"@id":"sk-route-old","match":[{"host":["a.example.com"]}],"handle":[],"terminal":true}`)
	if err := client.SecureRoutes(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(fake.routes[RouteID("old")]), `"protocol":"https"`) {
		t.Fatalf("SecureRoutes did not secure an old route: %s", fake.routes[RouteID("old")])
	}
}

// hold makes the fake hold the request "METHOD path" until the returned release runs, and
// returns a channel closed when that request arrives. Release runs at cleanup too, before the
// server's Close, so that a failed test never leaves a handler waiting.
func hold(t *testing.T, fake *fakeAdmin, request string) (<-chan struct{}, func()) {
	t.Helper()
	fake.mu.Lock()
	fake.gated, fake.gate, fake.reached = request, make(chan struct{}), make(chan struct{})
	gate, reached := fake.gate, fake.reached
	fake.mu.Unlock()
	var once sync.Once
	release := func() { once.Do(func() { close(gate) }) }
	t.Cleanup(release)
	return reached, release
}

// within waits for a result, at most five seconds.
func within(t *testing.T, results <-chan error, what string) error {
	t.Helper()
	select {
	case err := <-results:
		return err
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not finish", what)
		return nil
	}
}

func TestSecuringOldRoutesWaitsForNoUpsert(t *testing.T) {
	// The securing reads the server and writes its routes back: an upsert of the same route in
	// between would be overwritten with the old hosts.
	client, fake := admin(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	fake.mu.Lock()
	fake.apps, fake.server = true, true
	fake.routes[RouteID("old")] = json.RawMessage(`{"@id":"sk-route-old","match":[{"host":["old.example.com"]}],"handle":[],"terminal":true}`)
	fake.mu.Unlock()
	reached, release := hold(t, fake, "GET "+serverPath)
	secured := make(chan error, 1)
	go func() { secured <- client.SecureRoutes(ctx) }()
	select {
	case <-reached:
	case err := <-secured:
		t.Fatalf("the securing ended before reading the server: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("the securing never listed the routes")
	}
	upserted := make(chan error, 1)
	go func() {
		upserted <- client.UpsertRoute(ctx, Route{ID: RouteID("old"), Match: []Match{{Host: []string{"new.example.com"}, Protocol: HTTPS}}, Handle: []Handler{}, Terminal: true})
	}()
	select {
	case err := <-upserted:
		t.Fatalf("the upsert ran while the securing held the route: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	if err := within(t, secured, "the securing"); err != nil {
		t.Fatal(err)
	}
	if err := within(t, upserted, "the upsert"); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	var stored Route
	if err := json.Unmarshal(fake.routes[RouteID("old")], &stored); err != nil {
		t.Fatal(err)
	}
	if len(stored.Match) != 1 || !slices.Equal(stored.Match[0].Host, []string{"new.example.com"}) || stored.Match[0].Protocol != HTTPS {
		t.Fatalf("the upsert was lost: %s", fake.routes[RouteID("old")])
	}
}

func TestApplyRouteIsOneUnitForTheSecuring(t *testing.T) {
	// Switching a route to TLS off changes the route and adds its host to the skip list. The
	// securing must not run while the write is under way: it would see the host under automatic
	// HTTPS and limit the new route to HTTPS, leaving a skipped host behind an HTTPS-only route.
	client, fake := admin(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	fake.apps, fake.server = true, true
	fake.routes[RouteID("app")] = json.RawMessage(`{"@id":"sk-route-app","match":[{"host":["app.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	reached, release := hold(t, fake, "PATCH "+serverPath)
	plain := Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}}}, Handle: []Handler{}, Terminal: true}
	applied := make(chan error, 1)
	go func() { applied <- client.ApplyRoute(ctx, plain, []string{"app.example.com"}, nil) }()
	select {
	case <-reached:
	case err := <-applied:
		t.Fatalf("the route change ended before its write: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("the route change never wrote")
	}
	// Exactly during the write: a securing started now must wait for the whole change.
	secured := make(chan error, 1)
	go func() { secured <- client.SecureRoutes(ctx) }()
	select {
	case err := <-secured:
		t.Fatalf("the securing ran in the middle of a route change: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	if err := within(t, applied, "the route change"); err != nil {
		t.Fatal(err)
	}
	if err := within(t, secured, "the securing"); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if !slices.Contains(fake.skip, "app.example.com") || strings.Contains(string(fake.routes[RouteID("app")]), "protocol") {
		t.Fatalf("TLS-off route secured anyway: skip %v, route %s", fake.skip, fake.routes[RouteID("app")])
	}
}

// #438: each configuration load closes the idle connections of the previous one, so a route switch
// is one write of the server, the route and the hosts without TLS together, and so is a removal.
// The server's other fields are kept.
func TestARouteSwitchIsOneWrite(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	fake.apps, fake.server, fake.skip = true, true, []string{"old.example.com"}
	fake.fields = map[string]json.RawMessage{"listen": json.RawMessage(`[":80",":443"]`), "logs": json.RawMessage(`{"default_logger_name":"sk"}`)}
	fake.routes[RouteID("app")] = json.RawMessage(`{"@id":"sk-route-app","match":[{"host":["old.example.com"]}],"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.0.0.2:80"}],"flush_interval":-1}],"terminal":true}`)
	fake.routes[RouteID("other")] = json.RawMessage(`{"@id":"sk-route-other","match":[{"host":["other.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	fake.order = []string{RouteID("app"), RouteID("other")}
	writes := func(from int) []string {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		var out []string
		for _, request := range fake.requests[from:] {
			if !strings.HasPrefix(request, "GET ") {
				out = append(out, request)
			}
		}
		return out
	}
	before := len(fake.requests)
	switched := Route{ID: RouteID("app"), Match: []Match{{Host: []string{"new.example.com"}}}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.3:80"}}}}, Terminal: true}
	if err := client.ApplyRoute(ctx, switched, []string{"new.example.com"}, []string{"old.example.com"}); err != nil {
		t.Fatal(err)
	}
	if got := writes(before); !slices.Equal(got, []string{"PATCH " + serverPath}) {
		t.Fatalf("a route switch wrote %v", got)
	}
	fake.mu.Lock()
	if !slices.Equal(fake.skip, []string{"new.example.com"}) || !slices.Equal(fake.ordered(), []string{RouteID("app"), RouteID("other")}) ||
		!strings.Contains(string(fake.routes[RouteID("app")]), "10.0.0.3:80") || string(fake.fields["logs"]) != `{"default_logger_name":"sk"}` {
		t.Fatalf("after the switch: skip %v, order %v, route %s, fields %v", fake.skip, fake.ordered(), fake.routes[RouteID("app")], fake.fields)
	}
	fake.mu.Unlock()

	before = len(fake.requests)
	if err := client.RemoveRoute(ctx, RouteID("app"), []string{"new.example.com"}); err != nil {
		t.Fatal(err)
	}
	if got := writes(before); !slices.Equal(got, []string{"PATCH " + serverPath}) {
		t.Fatalf("a removal wrote %v", got)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.skip) != 0 || !slices.Equal(fake.ordered(), []string{RouteID("other")}) || string(fake.fields["listen"]) != `[":80",":443"]` {
		t.Fatalf("after the removal: skip %v, order %v, fields %v", fake.skip, fake.ordered(), fake.fields)
	}
}

// A write refused because the configuration changed after it was read (If-Match, 412) is made
// again from a new read, a bounded number of times; nothing is half written.
func TestAServerWriteIsMadeAgainAfterAChangeInBetween(t *testing.T) {
	ctx := context.Background()
	route := Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}}}, Handle: []Handler{}, Terminal: true}
	client, fake := admin(t)
	fake.apps, fake.server, fake.stale = true, true, 1
	// The change in between: another writer adds a route, which the write made again must keep.
	fake.between = json.RawMessage(`{"@id":"sk-route-other","match":[{"host":["other.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	if err := client.ApplyRoute(ctx, route, []string{"app.example.com"}, nil); err != nil {
		t.Fatalf("after one change in between: %v", err)
	}
	if !slices.Equal(fake.skip, []string{"app.example.com"}) || fake.routes[RouteID("app")] == nil {
		t.Fatalf("not written: skip %v, routes %v", fake.skip, fake.routes)
	}
	if fake.routes[RouteID("other")] == nil {
		t.Fatalf("the route written in between was lost: %v", fake.ordered())
	}
	client, fake = admin(t)
	fake.apps, fake.server, fake.stale = true, true, serverWrites
	if err := client.ApplyRoute(ctx, route, []string{"app.example.com"}, nil); err == nil {
		t.Fatal("a write refused every time reported success")
	}
	if fake.skip != nil || len(fake.routes) != 0 || fake.stale != 0 {
		t.Fatalf("changed or tried more than %d times: skip %v, routes %v, refusals left %d", serverWrites, fake.skip, fake.routes, fake.stale)
	}
}

func TestAFailedApplyRouteLeavesItsHostsReachable(t *testing.T) {
	ctx := context.Background()
	for _, change := range []struct {
		name        string
		before      string
		skip        []string
		after       Route
		add, remove []string
	}{
		{
			name:   "automatic HTTPS to TLS off",
			before: `{"@id":"sk-route-app","match":[{"host":["app.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`,
			skip:   []string{},
			after:  Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}}}, Handle: []Handler{}, Terminal: true},
			add:    []string{"app.example.com"},
		},
		{
			name:   "TLS off to automatic HTTPS",
			before: `{"@id":"sk-route-app","match":[{"host":["app.example.com"]}],"handle":[],"terminal":true}`,
			skip:   []string{"app.example.com"},
			after:  Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}, Protocol: HTTPS}}, Handle: []Handler{}, Terminal: true},
			remove: []string{"app.example.com"},
		},
	} {
		client, fake := admin(t)
		fake.apps, fake.server, fake.skip = true, true, change.skip
		fake.routes[RouteID("app")] = json.RawMessage(change.before)
		fake.failRoutes = true
		if err := client.ApplyRoute(ctx, change.after, change.add, change.remove); err == nil {
			t.Fatalf("%s: a refused route reported success", change.name)
		}
		// The old route stays; a host under automatic HTTPS needs nothing more, a skipped host has
		// no certificate and needs a route that answers plain HTTP.
		var stored Route
		if err := json.Unmarshal(fake.routes[RouteID("app")], &stored); err != nil {
			t.Fatal(err)
		}
		if slices.Contains(fake.skip, "app.example.com") && stored.Match[0].Protocol != "" {
			t.Fatalf("%s: skipped host behind an HTTPS-only route: skip %v, route %s", change.name, fake.skip, fake.routes[RouteID("app")])
		}
		// One write: a refused one leaves the previous configuration whole.
		if !slices.Equal(fake.skip, change.skip) || string(fake.routes[RouteID("app")]) != change.before {
			t.Fatalf("%s: a refused write changed the configuration: skip %v, route %s", change.name, fake.skip, fake.routes[RouteID("app")])
		}
	}
}

func TestTLSHostsListsHTTPSNamesOnly(t *testing.T) {
	client, _ := admin(t)
	ctx := context.Background()
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	for id, match := range map[string]Match{
		"b":     {Host: []string{"b.example.com", "a.example.com"}, Protocol: HTTPS},
		"plain": {Host: []string{"plain.example.com"}},
		"wild":  {Host: []string{"*.example.com"}, Protocol: HTTPS},
		"dup":   {Host: []string{"a.example.com"}, Protocol: HTTPS},
	} {
		route := Route{ID: RouteID(id), Match: []Match{match}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.2:80"}}}}, Terminal: true}
		if err := client.UpsertRoute(ctx, route); err != nil {
			t.Fatal(err)
		}
	}
	hosts, err := client.TLSHosts(ctx)
	if err != nil || !slices.Equal(hosts, []string{"a.example.com", "b.example.com"}) {
		t.Fatalf("hosts = %v, %v", hosts, err)
	}
}

func TestRoutesListsTheShipkeepServerRoutesInOrder(t *testing.T) {
	client, _ := admin(t)
	ctx := context.Background()
	// No server yet: Caddy answers 400 below it, which means no route, not a failure.
	if routes, err := client.Routes(ctx); err != nil || len(routes) != 0 {
		t.Fatalf("routes without a server = %v, %v", routes, err)
	}
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"b", "a"} {
		route := Route{ID: RouteID(id), Match: []Match{HostMatch([]string{id + ".example.com"}, HTTPS)}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.2:80"}}}}, Terminal: true}
		if err := client.UpsertRoute(ctx, route); err != nil {
			t.Fatal(err)
		}
	}
	routes, err := client.Routes(ctx)
	if err != nil || len(routes) != 2 || routes[0].ID != RouteID("b") || routes[1].ID != RouteID("a") {
		t.Fatalf("routes = %v, %v", routes, err)
	}
	if name, ok := RouteName(routes[1].ID); !ok || name != "a" {
		t.Fatalf("RouteName(%q) = %q, %v", routes[1].ID, name, ok)
	}
	if _, ok := RouteName("shipkeep-control-plane"); ok {
		t.Fatal("an id without the route prefix was read as a Shipkeep route")
	}
}

// #566 review: a route write never leaves the server past maxServer, so the next write can read it;
// a write that shrinks it, a removal, always goes.
func TestARouteWriteNeverGrowsTheServerPastItsBudget(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server = true, true
	fake.routes[RouteID("old")] = json.RawMessage(`{"@id":"sk-route-old","match":[{"host":["old.example.com"]}],"handle":[],"terminal":true}`)
	// The server's other fields, all but 200 bytes of the budget.
	padding, _ := json.Marshal(strings.Repeat("x", maxServer-200))
	fake.fields = map[string]json.RawMessage{"listen": json.RawMessage(`[":443"]`), "padding": padding}
	big := Route{ID: RouteID("big"), Match: []Match{{Host: []string{strings.Repeat("a", 60) + ".example.com", strings.Repeat("b", 60) + ".example.com", strings.Repeat("c", 60) + ".example.com"}}}, Handle: []Handler{}, Terminal: true}
	before := len(fake.requests)
	if err := client.ApplyRoute(ctx, big, nil, nil); !errors.Is(err, errServerTooLarge) {
		t.Fatalf("a write past the budget: %v", err)
	}
	for _, request := range fake.requests[before:] {
		if !strings.HasPrefix(request, "GET ") {
			t.Fatalf("a refused write wrote %s", request)
		}
	}
	if _, ok := fake.routes[RouteID("big")]; ok {
		t.Fatal("the route past the budget was written")
	}
	// A removal shrinks the server: it goes, over the budget too.
	padding, _ = json.Marshal(strings.Repeat("x", maxServer+1000))
	fake.fields["padding"] = padding
	if err := client.RemoveRoute(ctx, RouteID("old"), nil); err != nil {
		t.Fatalf("a removal over the budget: %v", err)
	}
	if _, ok := fake.routes[RouteID("old")]; ok {
		t.Fatal("not removed")
	}
}

// #566 review: a server past what a write reads, left by an older agent, still has its routes
// removed: the route alone, then its hosts without TLS.
func TestARouteIsRemovedFromAServerTooLargeToRead(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server, fake.skip = true, true, []string{"app.example.com", "other.example.com"}
	fake.routes[RouteID("app")] = json.RawMessage(`{"@id":"sk-route-app","match":[{"host":["app.example.com"]}],"handle":[],"terminal":true}`)
	padding, _ := json.Marshal(strings.Repeat("x", maxBody))
	fake.fields = map[string]json.RawMessage{"listen": json.RawMessage(`[":443"]`), "padding": padding}
	// Adding to it is refused: it cannot be read.
	if err := client.ApplyRoute(ctx, Route{ID: RouteID("new"), Match: []Match{{Host: []string{"new.example.com"}}}, Handle: []Handler{}, Terminal: true}, nil, nil); !errors.Is(err, errTooLarge) {
		t.Fatalf("a write to an unreadable server: %v", err)
	}
	before := len(fake.requests)
	if err := client.RemoveRoute(ctx, RouteID("app"), []string{"app.example.com"}); err != nil {
		t.Fatalf("a removal from an unreadable server: %v", err)
	}
	if _, ok := fake.routes[RouteID("app")]; ok || !slices.Equal(fake.skip, []string{"other.example.com"}) {
		t.Fatalf("routes %v, skip %v", fake.ordered(), fake.skip)
	}
	if !slices.Contains(fake.requests[before:], "DELETE /id/"+RouteID("app")) || !slices.Contains(fake.requests[before:], "PATCH /config/apps/http/servers/"+Server+"/automatic_https") {
		t.Fatalf("requests %v", fake.requests[before:])
	}
	// A route already gone, with nothing to take out: nothing is written, nothing fails.
	before = len(fake.requests)
	if err := client.RemoveRoute(ctx, RouteID("app"), nil); err != nil {
		t.Fatal(err)
	}
	if got := fake.requests[before:]; slices.ContainsFunc(got, func(r string) bool { return strings.HasPrefix(r, "PATCH ") }) {
		t.Fatalf("wrote %v", got)
	}
}

// #438's one load per route change has one exception (SPEC 3.2): the first route with a wildcard
// host while per-host metrics are on turns them off first, a write of its own. Later wildcard routes
// are one write again.
func TestAWildcardRouteCostsOneMoreLoadOnlyWhilePerHostMetricsAreOn(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server, fake.metrics = true, true, `{"per_host":true}`
	writes := func(from int) []string {
		var out []string
		for _, request := range fake.requests[from:] {
			if !strings.HasPrefix(request, "GET ") {
				out = append(out, request)
			}
		}
		return out
	}
	wild := func(name string) Route {
		return Route{ID: RouteID(name), Match: []Match{HostMatch([]string{"*." + name + ".example.com"}, HTTPS)}, Handle: []Handler{}, Terminal: true}
	}
	before := len(fake.requests)
	if err := client.ApplyRoute(ctx, wild("one"), nil, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(before); !slices.Equal(got, []string{"POST /config/apps/http/metrics/per_host", "PATCH " + serverPath}) {
		t.Fatalf("the first wildcard route wrote %v", got)
	}
	before = len(fake.requests)
	if err := client.ApplyRoute(ctx, wild("two"), nil, nil); err != nil {
		t.Fatal(err)
	}
	if got := writes(before); !slices.Equal(got, []string{"PATCH " + serverPath}) || fake.metrics != `{"per_host":false}` {
		t.Fatalf("the next wildcard route wrote %v, metrics %s", got, fake.metrics)
	}
}

func TestServerWriteKeepsAnEmptyRouteList(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	fake.apps, fake.server = true, true
	fake.routes[RouteID("last")] = json.RawMessage(`{"@id":"sk-route-last","match":[{"host":["a.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	if err := client.RemoveRoute(ctx, RouteID("last"), nil); err != nil {
		t.Fatal(err)
	}
	var written map[string]json.RawMessage
	if err := json.Unmarshal(fake.written, &written); err != nil {
		t.Fatal(err)
	}
	// Caddy appends a POST to the routes path (UpsertRoute) only to an existing list.
	if string(written["routes"]) != "[]" {
		t.Fatalf("routes written as %s, want an empty list", written["routes"])
	}
}

func TestServerWriteRefusedWithoutAnETag(t *testing.T) {
	client, fake := admin(t)
	ctx := context.Background()
	fake.apps, fake.server, fake.noETag = true, true, true
	err := client.ApplyRoute(ctx, Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}, Protocol: HTTPS}}}, nil, nil)
	if !errors.Is(err, errNoETag) {
		t.Fatalf("err %v, want errNoETag", err)
	}
	for _, request := range fake.requests {
		if request == "PATCH "+serverPath {
			t.Fatal("the server was written without If-Match")
		}
	}
}

// #566 review: updates of the routes already there use the room past maxServer, so that a
// replica's new address is never refused; only a server past maxBody, unreadable, is. An update
// reads its route alone, and one that does not grow it is written in place. A server that is gone
// holds no route to update or remove.
func TestUpdatesUseTheRoomPastTheBudget(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server = true, true
	fake.routes[RouteID("app")] = json.RawMessage(`{"@id":"sk-route-app","match":[` + mustJSON(t, HostMatch([]string{"app.example.com"}, HTTPS)) + `],"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"10.0.0.9:8080"}]}],"terminal":true}`)
	padding, _ := json.Marshal(strings.Repeat("x", maxServer+1000))
	fake.fields = map[string]json.RawMessage{"listen": json.RawMessage(`[":443"]`), "padding": padding}
	dial := func(address string) func(Route) (Route, bool) {
		return func(route Route) (Route, bool) {
			route.Handle = []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: address}}}}
			return route, true
		}
	}
	// A new address one byte longer, on a server over the budget: written.
	if err := client.UpdateRoute(ctx, RouteID("app"), dial("10.0.0.10:8080")); err != nil {
		t.Fatalf("a refresh over the budget: %v", err)
	}
	if !strings.Contains(string(fake.routes[RouteID("app")]), "10.0.0.10:8080") {
		t.Fatalf("not updated: %s", fake.routes[RouteID("app")])
	}
	// Back to a shorter one: in place, by its id, without reading the whole server.
	before := len(fake.requests)
	if err := client.UpdateRoute(ctx, RouteID("app"), dial("10.0.0.9:8080")); err != nil {
		t.Fatal(err)
	}
	if got := fake.requests[before:]; !slices.Equal(got, []string{"GET /id/" + RouteID("app"), "PATCH /id/" + RouteID("app")}) {
		t.Fatalf("requests %v", got)
	}
	// Nothing to change: one read of the route.
	before = len(fake.requests)
	if err := client.UpdateRoute(ctx, RouteID("app"), func(route Route) (Route, bool) { return route, false }); err != nil {
		t.Fatal(err)
	}
	if got := fake.requests[before:]; !slices.Equal(got, []string{"GET /id/" + RouteID("app")}) {
		t.Fatalf("requests %v", got)
	}
	// A server that a grown route would leave past maxBody, unreadable: refused, nothing written.
	padding, _ = json.Marshal(strings.Repeat("x", maxBody-300))
	fake.fields["padding"] = padding
	before = len(fake.requests)
	err := client.UpdateRoute(ctx, RouteID("app"), func(route Route) (Route, bool) {
		route.Match = []Match{HostMatch([]string{strings.Repeat("a", 60) + ".example.com", strings.Repeat("b", 60) + ".example.com", strings.Repeat("c", 60) + ".example.com"}, HTTPS)}
		return route, true
	})
	if !errors.Is(err, errServerTooLarge) {
		t.Fatalf("an update past maxBody: %v", err)
	}
	for _, request := range fake.requests[before:] {
		if !strings.HasPrefix(request, "GET ") {
			t.Fatalf("a refused update wrote %s", request)
		}
	}
	// The Shipkeep server is gone: nothing to update or remove, and nothing fails.
	fake.server, fake.routes = false, map[string]json.RawMessage{}
	called := false
	if err := client.UpdateRoute(ctx, RouteID("app"), func(route Route) (Route, bool) { called = true; return route, true }); err != nil || called {
		t.Fatalf("update without the server: %v, called %v", err, called)
	}
	if err := client.RemoveRoute(ctx, RouteID("app"), []string{"app.example.com"}); err != nil {
		t.Fatalf("removal without the server: %v", err)
	}
}

// #566 review: securing the routes an older agent wrote is a repair, not a route write: it goes on
// a server that agent left past the budget, as long as the result can still be read.
func TestRepairsGoOnAServerOverTheBudget(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server = true, true
	fake.routes[RouteID("old")] = json.RawMessage(`{"@id":"sk-route-old","match":[{"host":["old.example.com"]}],"handle":[],"terminal":true}`)
	padding, _ := json.Marshal(strings.Repeat("x", maxServer+1000))
	fake.fields = map[string]json.RawMessage{"listen": json.RawMessage(`[":443"]`), "padding": padding}
	if err := client.EnsureServer(ctx); err != nil {
		t.Fatalf("securing on a server over the budget: %v", err)
	}
	var old Route
	if err := json.Unmarshal(fake.routes[RouteID("old")], &old); err != nil {
		t.Fatal(err)
	}
	if len(old.Match) != 1 || !old.Match[0].bounded() || old.Match[0].Protocol != HTTPS {
		t.Fatalf("not secured: %s", fake.routes[RouteID("old")])
	}
	// A route write is still refused there.
	if err := client.ApplyRoute(ctx, Route{ID: RouteID("new"), Match: []Match{HostMatch([]string{"new.example.com"}, HTTPS)}, Handle: []Handler{}, Terminal: true}, nil, nil); !errors.Is(err, errServerTooLarge) {
		t.Fatalf("a route write over the budget: %v", err)
	}
}

// #566 review: an update that makes a route unsafe for per-host metrics turns them off first, as
// ApplyRoute does.
func TestUpdateRouteTurnsPerHostMetricsOffFirst(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server = true, true
	fake.metrics = `{"per_host":true}`
	fake.routes[RouteID("app")] = json.RawMessage(`{"@id":"sk-route-app","match":[` + mustJSON(t, HostMatch([]string{"app.example.com"}, HTTPS)) + `],"handle":[],"terminal":true}`)
	calls := 0
	err := client.UpdateRoute(ctx, RouteID("app"), func(route Route) (Route, bool) {
		calls++
		route.Match = []Match{HostMatch([]string{"*.example.com"}, HTTPS)}
		return route, true
	})
	if err != nil {
		t.Fatal(err)
	}
	off := slices.Index(fake.requests, "POST /config/apps/http/metrics/per_host")
	written := slices.Index(fake.requests, "PATCH /id/"+RouteID("app"))
	if fake.metrics != `{"per_host":false}` || off < 0 || written < off {
		t.Fatalf("metrics %s, requests %v", fake.metrics, fake.requests)
	}
	var stored Route
	if err := json.Unmarshal(fake.routes[RouteID("app")], &stored); err != nil || stored.Match[0].Host[0] != "*.example.com" {
		t.Fatalf("not updated: %s (%v)", fake.routes[RouteID("app")], err)
	}
	if calls != 1 {
		t.Fatalf("change called %d times, want 1", calls)
	}
}

// #566 review: a change with nothing to write needs no ETag.
func TestNothingToWriteNeedsNoETag(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server, fake.noETag = true, true, true
	if err := client.RemoveRoute(ctx, RouteID("gone"), nil); err != nil {
		t.Fatalf("removing a route already gone: %v", err)
	}
	if err := client.UpdateRoute(ctx, RouteID("gone"), func(route Route) (Route, bool) { return route, true }); err != nil {
		t.Fatalf("updating an absent route: %v", err)
	}
	if err := client.SecureRoutes(ctx); err != nil {
		t.Fatalf("securing nothing: %v", err)
	}
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// #566 review: a level above the server missing (Caddy's 400) holds no route to update either.
func TestUpdateRouteLeavesAnAbsentRouteAloneWithoutTheHTTPApp(t *testing.T) {
	client, _ := admin(t)
	called := false
	if err := client.UpdateRoute(context.Background(), RouteID("app"), func(route Route) (Route, bool) { called = true; return route, true }); err != nil || called {
		t.Fatalf("update without the http app: %v, called %v", err, called)
	}
}

// #904: a route Caddy lost is written again in one write of the server, with its hosts without
// TLS, after ready; one that is there is left as it is, and a failed ready writes nothing.
func TestRestoreRouteWritesOnlyAnAbsentRoute(t *testing.T) {
	ctx := context.Background()
	client, fake := admin(t)
	fake.apps, fake.server = true, true
	fake.routes[RouteID("other")] = json.RawMessage(`{"@id":"sk-route-other","match":[{"host":["other.example.com"],"protocol":"https"}],"handle":[],"terminal":true}`)
	fake.order = []string{RouteID("other")}
	route := Route{ID: RouteID("app"), Match: []Match{{Host: []string{"app.example.com"}}}, Handle: []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.3:80"}}}}, Terminal: true}
	failed := errors.New("journal: disk I/O error")
	if wrote, err := client.RestoreRoute(ctx, route, []string{"app.example.com"}, nil, func() error { return failed }); wrote || !errors.Is(err, failed) {
		t.Fatalf("a failed ready: wrote %v, %v", wrote, err)
	}
	if fake.routes[RouteID("app")] != nil || fake.skip != nil {
		t.Fatalf("written although ready failed: %v, skip %v", fake.ordered(), fake.skip)
	}
	readies := 0
	before := len(fake.requests)
	wrote, err := client.RestoreRoute(ctx, route, []string{"app.example.com"}, nil, func() error { readies++; return nil })
	if err != nil || !wrote || readies != 1 {
		t.Fatalf("restore: wrote %v, %v, ready ran %d times", wrote, err, readies)
	}
	writes := []string{}
	for _, request := range fake.requests[before:] {
		if !strings.HasPrefix(request, "GET ") {
			writes = append(writes, request)
		}
	}
	if !slices.Equal(writes, []string{"PATCH " + serverPath}) {
		t.Fatalf("a restore wrote %v", writes)
	}
	if !slices.Equal(fake.ordered(), []string{RouteID("other"), RouteID("app")}) || !slices.Equal(fake.skip, []string{"app.example.com"}) ||
		!strings.Contains(string(fake.routes[RouteID("app")]), "10.0.0.3:80") {
		t.Fatalf("after the restore: order %v, skip %v, route %s", fake.ordered(), fake.skip, fake.routes[RouteID("app")])
	}
	// There now: never written over, whatever it holds.
	moved := route
	moved.Handle = []Handler{{Handler: "reverse_proxy", Upstreams: []Upstream{{Dial: "10.0.0.9:80"}}}}
	if wrote, err := client.RestoreRoute(ctx, moved, nil, nil, func() error { readies++; return nil }); err != nil || wrote || readies != 1 {
		t.Fatalf("a route that is there: wrote %v, %v, ready ran %d times", wrote, err, readies)
	}
	if !strings.Contains(string(fake.routes[RouteID("app")]), "10.0.0.3:80") {
		t.Fatalf("a route that is there was written over: %s", fake.routes[RouteID("app")])
	}
	// Without the Shipkeep server, nothing is created here: the refresher ensures it first.
	client, _ = admin(t)
	if wrote, err := client.RestoreRoute(ctx, route, nil, nil, func() error { return nil }); wrote || err == nil {
		t.Fatalf("without the server: wrote %v, %v", wrote, err)
	}
}
