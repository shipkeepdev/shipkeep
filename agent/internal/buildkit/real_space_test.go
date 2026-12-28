//go:build integration

package buildkit

import (
	"context"
	"testing"
	"time"

	"github.com/moby/buildkit/client"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// What a build leaves behind goes when the server's disk is short of space (ADR 0030). This file is
// the last of the package's real tests, by its name: it empties the cache the others share.
func TestRealBuildKitGivesItsSpaceBack(t *testing.T) {
	build := realBuildKit(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	builder := Client{Address: build.address, CacheSecret: []byte("shipkeep real build test key 32b")}
	kept := func() (bytes int64) {
		daemon, err := client.New(ctx, build.address)
		if err != nil {
			t.Fatal(err)
		}
		defer daemon.Close() //nolint:errcheck // the test's own connection
		usage, err := daemon.DiskUsage(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, record := range usage {
			bytes += record.Size
		}
		return bytes
	}
	if _, err := builder.Build(ctx, Request{
		Repository: build.repository,
		Commit:     build.commit,
		Context:    "agent/internal/buildkit/testdata/app",
		Dockerfile: "Dockerfile",
		Target:     build.registry + "/it/space:" + build.commit[:12],
		Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
	}, func(string) {}); err != nil {
		t.Fatal(err)
	}
	before := kept()
	if before == 0 {
		t.Fatal("the builder keeps nothing of a build")
	}
	if err := builder.Prune(ctx); err != nil {
		t.Fatal(err)
	}
	if after := kept(); after > 1<<20 {
		t.Fatalf("the builder keeps %d bytes of %d", after, before)
	}
}
