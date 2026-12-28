//go:build integration

package builddisk

// The guard on a real disk, with the builder deploy/install.sh sets up. deploy/builder-test.sh fills
// the disk of a machine that is thrown away before each test, runs them one at a time, and sets
// SHIPKEEP_IT_FILLED with the variables of agent/internal/buildkit's real tests.

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/buildkit"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// buildOnAFilledDisk runs a build that writes until it is stopped, and answers its output and the
// least the disk had free.
func buildOnAFilledDisk(t *testing.T) (output string, least uint64, err error) {
	t.Helper()
	if os.Getenv("SHIPKEEP_IT_FILLED") == "" {
		t.Skip("the disk of this machine is not filled")
	}
	registry, commit := os.Getenv("SHIPKEEP_IT_BUILD_REGISTRY"), os.Getenv("SHIPKEEP_IT_BUILD_COMMIT")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	disk := Disk{Image: Image, Mount: Mount}
	var lowest atomic.Uint64
	lowest.Store(1 << 62)
	guard := Guard{
		Builder: buildkit.Client{Address: os.Getenv("SHIPKEEP_IT_BUILDKIT"), CacheSecret: []byte("shipkeep real build test key 32b")},
		Measure: func() (Use, error) {
			use, err := disk.Measure()
			if err == nil && use.Free < lowest.Load() {
				lowest.Store(use.Free)
			}
			return use, err
		},
	}
	var lines []string
	_, err = guard.Build(ctx, buildkit.Request{
		Repository: os.Getenv("SHIPKEEP_IT_BUILD_REPOSITORY"),
		Commit:     commit,
		Context:    "agent/internal/buildkit/testdata/large",
		Dockerfile: "Dockerfile",
		Target:     registry + "/it/large:" + commit[:12],
		Registry:   buildkit.Credentials{Host: registry, Username: "it", Password: secret.NewString("it-password")},
	}, func(line string) { lines = append(lines, line) })
	return strings.Join(lines, "\n"), lowest.Load(), err
}

func TestRealGuardRefusesABuildWithoutRoom(t *testing.T) {
	output, _, err := buildOnAFilledDisk(t)
	if !errors.Is(err, ErrNoRoom) || !strings.Contains(output, "and a build needs") || strings.Contains(output, "RUN dd") {
		t.Fatalf("%v\n%s", err, output)
	}
	t.Log(output)
}

func TestRealGuardStopsABuildThatFillsTheDisk(t *testing.T) {
	output, least, err := buildOnAFilledDisk(t)
	if !errors.Is(err, ErrNoRoom) || !strings.Contains(output, "RUN dd") || !strings.Contains(output, "The build was stopped") {
		t.Fatalf("%v\n%s", err, output)
	}
	use, err := Disk{Image: Image, Mount: Mount}.Measure()
	if err != nil {
		t.Fatal(err)
	}
	// It writes as fast as the disk goes, between two readings: the applications kept most of what
	// is theirs all the same.
	t.Logf("the disk had %s free at least, for a floor of %s", size(least), size(use.Floor()))
	if least < use.Floor()/2 {
		t.Fatalf("the disk went down to %s, for a floor of %s", size(least), size(use.Floor()))
	}
}
