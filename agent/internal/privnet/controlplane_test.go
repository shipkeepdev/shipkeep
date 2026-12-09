package privnet

import (
	"bufio"
	"encoding/base64"
	"net/netip"
	"os"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// TestControlPlaneSetsPassValidation checks the private network sets the control plane builds for
// an organization (vectors written by apps/api private-network-sets.spec.ts) against Validate,
// each with the WireGuard address of the server it is for: a set the agent refused would leave
// that server on its previous one.
func TestControlPlaneSetsPassValidation(t *testing.T) {
	file, err := os.Open("testdata/control-plane-sets.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close() //nolint:errcheck // read-only test fixture
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	sets, environments, remotes, names := 0, 0, 0, 0
	for scanner.Scan() {
		address, encoded, ok := strings.Cut(scanner.Text(), " ")
		if !ok {
			t.Fatalf("malformed vector line %d", sets+1)
		}
		meshAddress, err := netip.ParseAddr(address)
		if err != nil {
			t.Fatalf("vector line %d: %v", sets+1, err)
		}
		raw, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		message := &agentv1.ConfigurePrivateNetwork{}
		if err := proto.Unmarshal(raw, message); err != nil {
			t.Fatal(err)
		}
		config, err := Validate(message, meshAddress)
		if err != nil {
			t.Fatalf("the agent at %s refuses the control plane's set: %v", address, err)
		}
		for _, environment := range config.Environments {
			environments++
			remotes += len(environment.Remote)
			names += len(environment.Names)
		}
		sets++
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	// Several servers, each with environments that live on the others and have names.
	if sets < 4 || environments < 8 || remotes < 8 || names < 8 {
		t.Fatalf("vectors too thin: %d sets, %d environments, %d remote subnets, %d names", sets, environments, remotes, names)
	}
}
