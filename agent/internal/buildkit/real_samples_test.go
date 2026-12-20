//go:build integration

package buildkit

// #215's acceptance against a real BuildKit daemon, set up as real_buildkit_test.go says:
// applications in each language the plan names, and Dockerfiles that reach for the host.

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// A Python, a Go and a PHP application without a Dockerfile, each built by Railpack and by
// Nixpacks from the repository at its commit, and pushed (Node is in real_buildkit_test.go).
func TestRealBuildKitBuildsEachLanguage(t *testing.T) {
	build := realBuildKit(t)
	for _, language := range []string{"python", "go", "php"} {
		for _, builder := range []struct {
			name string
			kind Kind
		}{{"railpack", Railpack}, {"nixpacks", Nixpacks}} {
			t.Run(language+"/"+builder.name, func(t *testing.T) {
				t.Parallel()
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
				defer cancel()
				repository := "it/" + language + "-" + builder.name
				client := Client{Address: build.address, WorkDir: filepath.Join(t.TempDir(), "builds"), CacheSecret: []byte("shipkeep real build test key 32b")}
				var lines []string
				started := time.Now()
				digest, err := client.Build(ctx, Request{
					Kind:       builder.kind,
					Repository: build.repository,
					Commit:     build.commit,
					Context:    "agent/internal/buildkit/testdata/" + language,
					Target:     build.registry + "/" + repository + ":" + build.commit[:12],
					Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
				}, func(line string) { lines = append(lines, line) })
				if err != nil {
					t.Fatalf("build: %v\n%s", err, strings.Join(lines, "\n"))
				}
				t.Logf("%s built in %s", language+"/"+builder.name, time.Since(started).Round(time.Second))
				build.pushed(ctx, t, repository, build.commit[:12], digest)
			})
		}
	}
}

// A Dockerfile that reaches for the host gets nothing: a build the agent sends asks for no
// entitlement, so a step on the host's network or a privileged one is refused, and a bind mount
// reads the repository, never the host's Docker socket. Nothing such a step would print ran.
func TestRealBuildKitKeepsADockerfileOffTheHost(t *testing.T) {
	build := realBuildKit(t)
	for _, c := range []struct {
		dockerfile string
		refusals   []string
	}{
		{"network.Dockerfile", []string{"network.host is not allowed"}},
		{"privileged.Dockerfile", []string{"security.insecure is not allowed"}},
		// The bind mount's source is looked up in the build context, the repository, where it is
		// missing: BuildKit fails to checksum that path of the context.
		{"socket.Dockerfile", []string{"failed to calculate checksum of ref", `"/var/run/docker.sock": not found`}},
	} {
		t.Run(c.dockerfile, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			client := Client{Address: build.address, CacheSecret: []byte("shipkeep real build test key 32b")}
			var lines []string
			_, err := client.Build(ctx, Request{
				Repository: build.repository,
				Commit:     build.commit,
				Context:    "agent/internal/buildkit/testdata/escape",
				Dockerfile: c.dockerfile,
				Target:     build.registry + "/it/escape:" + build.commit[:12],
				Registry:   Credentials{Host: build.registry, Username: "it", Password: secret.NewString("it-password")},
			}, func(line string) { lines = append(lines, line) })
			output := strings.Join(lines, "\n")
			if err == nil || strings.Contains(output, "reached the host") {
				t.Fatalf("error: %v\noutput:\n%s", err, output)
			}
			for _, refusal := range c.refusals {
				if !strings.Contains(err.Error(), refusal) {
					t.Fatalf("error %q does not say %q\noutput:\n%s", err, refusal, output)
				}
			}
			t.Logf("refused: %v", err)
		})
	}
}

// escape builds one of testdata/escape's Dockerfiles and answers what its steps printed, without the
// number of the step. The commands of the steps themselves start with their place, "[2/3] RUN …".
func (b realBuild) escape(t *testing.T, dockerfile string, args map[string]string) ([]string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	client := Client{Address: b.address, CacheSecret: []byte("shipkeep real build test key 32b")}
	var lines []string
	_, err := client.Build(ctx, Request{
		Repository: b.repository,
		Commit:     b.commit,
		Context:    "agent/internal/buildkit/testdata/escape",
		Dockerfile: dockerfile,
		Args:       args,
		Target:     b.registry + "/it/escape:" + strings.ToLower(strings.TrimSuffix(dockerfile, ".Dockerfile")),
		Registry:   Credentials{Host: b.registry, Username: "it", Password: secret.NewString("it-password")},
	}, func(line string) {
		_, text, _ := strings.Cut(line, " ")
		lines = append(lines, text)
	})
	return lines, err
}

// A step that looks for the server finds only its own container (#849): not the Docker socket, not
// a file everyone on the server may read, through its own root or that of any process it sees, and
// no disk behind a device node it makes.
func TestRealBuildKitShowsAStepNothingOfTheHost(t *testing.T) {
	build := realBuildKit(t)
	const readable = "/etc/os-release"
	if _, err := os.Stat(readable); err != nil {
		t.Fatalf("the server has no such file to look for: %v", err)
	}
	// A name of its own for each run: BuildKit would answer a step it already ran from its cache.
	canary := "/canary-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	lines, err := build.escape(t, "host.Dockerfile", map[string]string{
		"PATHS":  "/var/run/docker.sock /run/docker.sock " + readable,
		"CANARY": canary,
	})
	output := strings.Join(lines, "\n")
	if err != nil {
		t.Fatalf("build: %v\n%s", err, output)
	}
	disks := 0
	for _, line := range lines {
		if strings.HasPrefix(line, "tried disk ") {
			disks++
		}
		if found, ok := strings.CutPrefix(line, "found "); ok && !strings.HasSuffix(found, canary) {
			t.Errorf("a step reached %s", found)
		}
	}
	// Through its own root and through a process's, whatever its number.
	if !slices.Contains(lines, "found "+canary) || !slices.ContainsFunc(lines, func(line string) bool {
		return strings.HasPrefix(line, "found /proc/") && strings.HasSuffix(line, "/root"+canary)
	}) {
		t.Errorf("the step did not look: it did not find %s", canary)
	}
	if disks == 0 {
		t.Error("the step saw no disk to try")
	}
	if t.Failed() {
		t.Logf("output:\n%s", output)
	}
}

// A step reaches no private address (ADR 0030): neither the server's own, on any of its interfaces,
// nor another machine's. Only the builder deploy/install.sh installs has the rule that says so, so
// the test runs where SHIPKEEP_IT_BUILD_NEIGHBOURS names that builder's neighbours: URLs on private
// addresses that the server itself reaches.
func TestRealBuildKitKeepsAStepOffPrivateAddresses(t *testing.T) {
	build := realBuildKit(t)
	refused := strings.Fields(os.Getenv("SHIPKEEP_IT_BUILD_NEIGHBOURS"))
	if len(refused) == 0 {
		t.Skip("not the builder the installer sets up")
	}
	const answer = "reached the private network"
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{ReadHeaderTimeout: time.Minute, Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, answer)
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	bound, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		t.Fatalf("listening on %v", listener.Addr())
	}
	port := strconv.Itoa(bound.Port)
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, address := range addresses {
		if network, ok := address.(*net.IPNet); ok && (network.IP.To4() != nil || !network.IP.IsLinkLocalUnicast()) {
			refused = append(refused, "http://"+net.JoinHostPort(network.IP.String(), port)+"/")
		}
	}
	// Each answers the server itself: what stops a step is the rule, not a service that is down.
	for _, url := range refused {
		if body, err := get(t, url); err != nil || !strings.Contains(body, answer) {
			t.Fatalf("the server does not reach %s itself: %v %q", url, err, body)
		}
	}
	// The gateway of slirp4netns, which leads to the server's loopback unless rootlesskit is given
	// --disable-host-loopback.
	refused = append(refused, "http://"+net.JoinHostPort("10.0.2.2", port)+"/")
	allowed := build.registryURL + "/v2/"
	lines, err := build.escape(t, "private.Dockerfile", map[string]string{"ALLOWED": allowed, "REFUSED": strings.Join(refused, " ")})
	output := strings.Join(lines, "\n")
	if err != nil {
		t.Fatalf("build: %v\n%s", err, output)
	}
	if !slices.Contains(lines, "answered "+allowed) {
		t.Fatalf("the step has no network:\n%s", output)
	}
	for _, url := range refused {
		// wget's own error: a step that reached the address would print the answer instead.
		if !slices.ContainsFunc(lines, func(line string) bool { return strings.HasPrefix(line, "tried "+url+": wget: ") }) {
			t.Errorf("a step was not refused %s", url)
		}
	}
	if t.Failed() || strings.Contains(output, answer) {
		t.Fatalf("output:\n%s", output)
	}
}

func get(t *testing.T, url string) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil) //nolint:gosec // the test's own servers
	if err != nil {
		return "", fmt.Errorf("request: %w", err)
	}
	response, err := http.DefaultClient.Do(request) //nolint:gosec // as above
	if err != nil {
		return "", fmt.Errorf("get: %w", err)
	}
	defer response.Body.Close() //nolint:errcheck // a test server's answer, read whole
	body, err := io.ReadAll(io.LimitReader(response.Body, 1024))
	if err != nil {
		return "", fmt.Errorf("read: %w", err)
	}
	return string(body), nil
}
