//go:build integration

package buildkit

// ADR 0030 against a real BuildKit daemon: a repository fetched over HTTPS at its commit, built
// with the Dockerfile frontend, pushed to a registry, and its digest answered. The CI job "Agent
// against Docker and Caddy" starts BuildKit and a registry, and passes:
//   - SHIPKEEP_IT_BUILDKIT: the daemon's address (unix:// or tcp://);
//   - SHIPKEEP_IT_BUILD_REGISTRY: the registry's host:port as BuildKit reaches it;
//   - SHIPKEEP_IT_BUILD_REGISTRY_URL: the registry's base URL as the test reaches it;
//   - SHIPKEEP_IT_BUILD_REPOSITORY and SHIPKEEP_IT_BUILD_COMMIT: this repository on GitHub, at a
//     commit that holds agent/internal/buildkit/testdata.
// Without them, the test is skipped.

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

type realBuild struct {
	address, registry, registryURL, repository, commit string
}

func realBuildKit(t *testing.T) realBuild {
	t.Helper()
	build := realBuild{
		address:     os.Getenv("SHIPKEEP_IT_BUILDKIT"),
		registry:    os.Getenv("SHIPKEEP_IT_BUILD_REGISTRY"),
		registryURL: os.Getenv("SHIPKEEP_IT_BUILD_REGISTRY_URL"),
		repository:  os.Getenv("SHIPKEEP_IT_BUILD_REPOSITORY"),
		commit:      os.Getenv("SHIPKEEP_IT_BUILD_COMMIT"),
	}
	if build.address == "" || build.registry == "" || build.registryURL == "" || build.repository == "" || build.commit == "" {
		t.Skip("no BuildKit daemon configured")
	}
	return build
}

// pushed checks that the registry holds the tag, at the digest the build answered.
func (b realBuild) pushed(ctx context.Context, t *testing.T, repository, tag, digest string) {
	t.Helper()
	if !digestFormat.MatchString(digest) {
		t.Fatalf("digest = %q", digest)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodHead, b.registryURL+"/v2/"+repository+"/manifests/"+tag, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Accept", "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("Docker-Content-Digest") != digest {
		t.Fatalf("registry: %d %s, build answered %s", response.StatusCode, response.Header.Get("Docker-Content-Digest"), digest)
	}
}

func TestRealBuildKitBuildsAndPushesARepositoryAtItsCommit(t *testing.T) {
	build := realBuildKit(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	target := build.registry + "/it/app:" + build.commit[:12]
	var lines []string
	digest, err := Client{Address: build.address, CacheSecret: []byte("shipkeep real build test key 32b")}.Build(ctx, Request{
		Repository: build.repository,
		Commit:     build.commit,
		Context:    "agent/internal/buildkit/testdata/app",
		Dockerfile: "Dockerfile",
		Args:       map[string]string{"GREETING": "hi"},
		Target:     target,
		Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
	}, func(line string) { lines = append(lines, line) })
	output := strings.Join(lines, "\n")
	if err != nil {
		t.Fatalf("build: %v\n%s", err, output)
	}
	// The step's output arrived, numbered, with the build argument applied.
	if !strings.Contains(output, "hi from the shipkeep build test") || !strings.HasPrefix(lines[0], "#1 ") {
		t.Fatalf("output:\n%s", output)
	}
	build.pushed(ctx, t, "it/app", build.commit[:12], digest)
}

// A Dockerfile of several images (`build.target`): the stage asked for is built and no other, in
// either case, the last one when none is asked for, and an unknown one is named in the error.
func TestRealBuildKitBuildsOneStage(t *testing.T) {
	build := realBuildKit(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	run := func(stage string) (string, string, error) {
		var lines []string
		digest, err := Client{Address: build.address, CacheSecret: []byte("shipkeep real build test key 32b")}.Build(ctx, Request{
			Repository: build.repository,
			Commit:     build.commit,
			Context:    "agent/internal/buildkit/testdata/stages",
			Dockerfile: "Dockerfile",
			Stage:      stage,
			Target:     build.registry + "/it/stages:" + build.commit[:12],
			Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
		}, func(line string) { lines = append(lines, line) })
		return digest, strings.Join(lines, "\n"), err
	}
	for stage, built := range map[string]string{"api": "api", "console": "console", "": "console"} {
		digest, output, err := run(stage)
		if err != nil {
			t.Fatalf("%q: %v\n%s", stage, err, output)
		}
		other := map[string]string{"api": "console", "console": "api"}[built]
		if !strings.Contains(output, "built the stage "+built) && !strings.Contains(output, "CACHED") || strings.Contains(output, "built the stage "+other) {
			t.Fatalf("%q:\n%s", stage, output)
		}
		build.pushed(ctx, t, "it/stages", build.commit[:12], digest)
	}
	if _, _, err := run("missing"); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Fatalf("an unknown stage: %v", err)
	}
}

// ADR 0030: a Node application without a Dockerfile, built by Railpack and by Nixpacks from the
// repository at its commit, and pushed. Railpack's copy of the repository is gone afterwards.
func TestRealBuildKitBuildsWithRailpackAndNixpacks(t *testing.T) {
	build := realBuildKit(t)
	for _, kind := range []struct {
		name string
		kind Kind
		step string
	}{
		{name: "railpack", kind: Railpack, step: "railpack prepare"},
		{name: "nixpacks", kind: Nixpacks, step: "nixpacks build"},
	} {
		t.Run(kind.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
			defer cancel()
			work := t.TempDir()
			repository := "it/" + kind.name
			var lines []string
			started := time.Now()
			client := Client{Address: build.address, WorkDir: filepath.Join(work, "builds"), CacheSecret: []byte("shipkeep real build test key 32b")}
			digest, err := client.Build(ctx, Request{
				Kind:       kind.kind,
				Repository: build.repository,
				Commit:     build.commit,
				Context:    "agent/internal/buildkit/testdata/node",
				Args:       map[string]string{"GREETING": "hi"},
				Target:     build.registry + "/" + repository + ":" + build.commit[:12],
				Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
			}, func(line string) { lines = append(lines, line) })
			output := strings.Join(lines, "\n")
			if err != nil {
				t.Fatalf("build: %v\n%s", err, output)
			}
			t.Logf("%s built in %s", kind.name, time.Since(started).Round(time.Second))
			if !strings.Contains(output, kind.step) {
				t.Fatalf("output:\n%s", output)
			}
			build.pushed(ctx, t, repository, build.commit[:12], digest)
			if entries, err := os.ReadDir(filepath.Join(work, "builds")); err == nil && len(entries) != 0 {
				t.Fatalf("the build left %d entries on disk", len(entries))
			}
		})
	}
}

// #544: a Dockerfile may name the official Dockerfile frontend, and no other. The CI daemon runs
// with the frontends deploy/install.sh allows.
func TestRealBuildKitRunsOnlyTheAllowedFrontends(t *testing.T) {
	build := realBuildKit(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	client := Client{Address: build.address, CacheSecret: []byte("shipkeep real build test key 32b")}
	request := func(dir string) Request {
		return Request{
			Repository: build.repository,
			Commit:     build.commit,
			Context:    "agent/internal/buildkit/testdata/" + dir,
			Dockerfile: "Dockerfile",
			Target:     build.registry + "/it/" + dir + ":" + build.commit[:12],
			Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
		}
	}
	var lines []string
	digest, err := client.Build(ctx, request("syntax-allowed"), func(line string) { lines = append(lines, line) })
	if err != nil {
		t.Fatalf("the official frontend was refused: %v\n%s", err, strings.Join(lines, "\n"))
	}
	build.pushed(ctx, t, "it/syntax-allowed", build.commit[:12], digest)
	lines = nil
	if _, err := client.Build(ctx, request("syntax-refused"), func(line string) { lines = append(lines, line) }); err == nil ||
		!strings.Contains(err.Error()+strings.Join(lines, "\n"), "is not an allowed gateway source") {
		t.Fatalf("another frontend was not refused: %v\n%s", err, strings.Join(lines, "\n"))
	}
}
