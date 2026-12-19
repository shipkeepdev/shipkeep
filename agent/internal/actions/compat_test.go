package actions

import (
	"bufio"
	"encoding/base64"
	"os"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/caddy"
	"github.com/shipkeepdev/shipkeep/lib/agentproto"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// TestControlPlaneActionsPassAgentValidation plans every action the control plane's deployment
// pipeline sends (vectors written by apps/api agent-steps.spec.ts) with the agent's own handlers.
func TestControlPlaneActionsPassAgentValidation(t *testing.T) {
	// Network, pull, task, create, start, health, route, unroute, stop, remove, then maintenance on and off.
	planVectors(t, "testdata/control-plane-actions.txt", 12)
}

// TestDatabaseActionsPassAgentValidation does the same with what a managed database asks, on both
// kinds of network, then each other engine, and what a restore test asks of its own (vectors written by apps/api database-actions.spec.ts).
func TestDatabaseActionsPassAgentValidation(t *testing.T) {
	planVectors(t, "testdata/database-actions.txt", 43)
}

func planVectors(t *testing.T, path string, least int) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close() //nolint:errcheck // read-only test fixture
	// A server with a private network: routed networks plan too (ADR 0034).
	handlers := dockerHandlers(newFakeEngine(), confirmer{}, &fakeProber{}, nil, WithPrivateNetwork(&fakeNetwork{}), WithDatabases(nil))
	for kind, handler := range RouteHandlers(&fakeRouter{routes: map[string]caddy.Route{}}, fakeContainers{}, nil, nil) {
		handlers[kind] = handler
	}
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	count := 0
	for scanner.Scan() {
		_, encoded, ok := strings.Cut(scanner.Text(), " ")
		if !ok {
			t.Fatalf("malformed vector line %d", count+1)
		}
		raw, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		req := &agentv1.ActionRequest{}
		if err := proto.Unmarshal(raw, req); err != nil {
			t.Fatal(err)
		}
		kind := agentproto.ActionKind(req)
		handler, ok := handlers[kind]
		if !ok {
			t.Fatalf("no handler for %s", kind)
		}
		if _, err := handler.Plan(req); err != nil {
			t.Fatalf("agent rejects the control plane's %s: %v", kind, err)
		}
		count++
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if count < least {
		t.Fatalf("expected every action, got %d", count)
	}
}
