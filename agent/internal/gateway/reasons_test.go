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
	// Only the list counts, not a comment or another constant of the file.
	list := string(source)
	start := strings.Index(list, "export const AGENT_UNREADY_REASONS")
	end := -1
	if start >= 0 {
		end = strings.Index(list[start:], "]);")
	}
	if end < 0 {
		t.Fatalf("no AGENT_UNREADY_REASONS list in %s", path)
	}
	// The entries are the lines that start with a quote: an entry commented out does not count.
	found := false
	for _, line := range strings.Split(list[start:start+end], "\n") {
		line = strings.TrimSpace(line)
		if line == "'"+NoPrivateNetwork+"'," || line == `"`+NoPrivateNetwork+`",` {
			found = true
		}
	}
	if !found {
		t.Fatalf("AGENT_UNREADY_REASONS in %s lacks %q", path, NoPrivateNetwork)
	}
}
