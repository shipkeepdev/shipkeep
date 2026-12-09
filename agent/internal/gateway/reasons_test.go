package gateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The control plane records an unready text only when it knows it (ADR 0034): NoPrivateNetwork
// must be in its list. This runs in the Go job, on every pull request.
func TestTheControlPlaneKnowsNoPrivateNetwork(t *testing.T) {
	path := filepath.Join("..", "..", "..", "apps", "api", "src", "modules", "fleet", "domain", "private-network.ts")
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(source), "'"+NoPrivateNetwork+"'") && !strings.Contains(string(source), `"`+NoPrivateNetwork+`"`) {
		t.Fatalf("AGENT_UNREADY_REASONS in %s lacks %q", path, NoPrivateNetwork)
	}
}
