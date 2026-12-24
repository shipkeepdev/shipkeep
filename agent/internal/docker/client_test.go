package docker

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// fakeDaemon serves a few Engine API endpoints on a Unix socket.
func fakeDaemon(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	dir, err := os.MkdirTemp("", "sk-docker") // short path: Unix socket paths are length-limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	path := filepath.Join(dir, "docker.sock")
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "unix", path)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler} //nolint:gosec // test server on a private socket
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	client, err := New("unix://" + path)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestClientMatchesNetworkNamesExactly(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+apiVersion+"/networks" {
			http.NotFound(w, r)
			return
		}
		// The daemon's name filter is a substring match: both names come back.
		_ = json.NewEncoder(w).Encode([]Network{{ID: "1", Name: "sk-app-old"}, {ID: "2", Name: "sk-app", Labels: map[string]string{ManagedLabel: "true"}}})
	})
	network, err := client.NetworkByName(context.Background(), "sk-app")
	if err != nil || network.ID != "2" {
		t.Fatalf("got %v, %v", network, err)
	}
	if _, err := client.NetworkByName(context.Background(), "sk-ap"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("prefix matched: %v", err)
	}
}

// ADR 0034: a routed network carries its subnet, its gateway and the routed IPv4 gateway mode; a
// plain one leaves both to Docker.
func TestClientCreatesRoutedNetworks(t *testing.T) {
	var bodies []map[string]any
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+apiVersion+"/networks/create" {
			http.NotFound(w, r)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": "n1"})
	})
	subnet := netip.MustParsePrefix("10.216.8.0/27")
	if _, err := client.CreateNetwork(context.Background(), NetworkSpec{Name: "sk-env-prod", Labels: map[string]string{ManagedLabel: "true"}, Subnet: subnet, Gateway: subnet.Addr().Next()}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateNetwork(context.Background(), NetworkSpec{Name: "sk-plain"}); err != nil {
		t.Fatal(err)
	}
	routed, _ := json.Marshal(bodies[0])
	want := `"IPAM":{"Config":[{"Gateway":"10.216.8.1","Subnet":"10.216.8.0/27"}],"Driver":"default"}`
	if !strings.Contains(string(routed), want) || !strings.Contains(string(routed), `"Options":{"`+GatewayModeIPv4+`":"routed","`+enableIPv6+`":"false"}`) {
		t.Fatalf("routed body = %s", routed)
	}
	if _, ok := bodies[1]["IPAM"]; ok {
		t.Fatalf("plain body has IPAM: %v", bodies[1])
	}
	if plain, _ := json.Marshal(bodies[1]["Options"]); string(plain) != `{"`+GatewayModeIPv4+`":"nat"}` {
		t.Fatalf("plain body options = %s", plain)
	}
	network := Network{Options: map[string]string{GatewayModeIPv4: "routed"}}
	network.IPAM.Config = []IPAMConfig{{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}}
	gateway := subnet.Addr().Next()
	if !network.Routed(subnet, gateway) ||
		network.Routed(netip.MustParsePrefix("10.216.8.32/27"), gateway) ||
		network.Routed(subnet, gateway.Next()) {
		t.Fatal("Routed does not compare subnet and gateway")
	}
	// No range, or a second one (IPv6 that Docker added): not the network the agent made.
	for _, ranges := range [][]IPAMConfig{nil, {{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}, {Subnet: "fd36:43c6:adbd::/64", Gateway: "fd36:43c6:adbd::1"}}} {
		network.IPAM.Config = ranges
		if network.Routed(subnet, gateway) {
			t.Fatalf("routed with ranges %v", ranges)
		}
	}
	network.IPAM.Config = []IPAMConfig{{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}}
	network.Internal = true
	if network.Routed(subnet, gateway) {
		t.Fatal("an internal network counted as routed")
	}
	network.Internal = false
	// NAT, named or as Docker's default without the option.
	for _, mode := range []string{"nat", ""} {
		if mode == "" {
			delete(network.Options, GatewayModeIPv4)
		} else {
			network.Options[GatewayModeIPv4] = mode
		}
		if network.Routed(subnet, gateway) {
			t.Fatalf("a network with gateway mode %q counted as routed", mode)
		}
	}
}

func TestClientReportsStatusWithoutDaemonText(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/volumes/sk-missing"):
			http.NotFound(w, r)
		case strings.HasSuffix(r.URL.Path, "/images/create"):
			if r.URL.Query().Get("fromImage") != "registry.internal/app" || r.URL.Query().Get("tag") != "sha256:abc" || r.Header.Get("X-Registry-Auth") == "" {
				http.Error(w, "bad pull", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte("{\"status\":\"Pulling\"}\n{\"error\":\"private registry detail\"}\n"))
		default:
			http.Error(w, "secret path /var/lib/docker", http.StatusInternalServerError)
		}
	})
	ctx := context.Background()
	if _, err := client.Volume(ctx, "sk-missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing volume: %v", err)
	}
	err := client.CreateVolume(ctx, "sk-data", nil)
	if err == nil || strings.Contains(err.Error(), "/var/lib/docker") {
		t.Fatalf("daemon text leaked: %v", err)
	}
	err = client.PullImage(ctx, "registry.internal/app", "sha256:abc", &Auth{Server: "registry.internal", Username: "u", Password: secret.NewString("p")})
	if err == nil || strings.Contains(err.Error(), "private registry detail") {
		t.Fatalf("pull error not detected or leaked: %v", err)
	}
}

func TestClientRefusesNonUnixHosts(t *testing.T) {
	for _, host := range []string{"tcp://127.0.0.1:2375", "unix://", "unix://relative.sock", "http://docker"} {
		if _, err := New(host); err == nil {
			t.Fatalf("accepted %q", host)
		}
	}
}

// A failed pull is named from a closed list of causes. The daemon's message decides the cause and
// is then dropped: it can hold hosts, paths, tokens or credentials.
func TestPullNamesItsCauseWithoutTheDaemonText(t *testing.T) {
	digest := "sha256:" + strings.Repeat("ab12", 16)
	cases := []struct{ message, cause string }{
		// containerd image store
		{`failed to resolve reference "registry.example.com/acme/app@` + digest + `": pull access denied, repository does not exist or may require authorization: authorization failed: no basic auth credentials`, CauseRegistryDenied},
		{`failed to resolve reference "docker.io/acme/app@` + digest + `": failed to authorize: failed to fetch oauth token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Aacme%2Fapp%3Apull&service=registry.docker.io: 401 Unauthorized`, CauseRegistryDenied},
		{`failed to resolve reference "ghcr.io/acme/app@` + digest + `": ghcr.io/acme/app@` + digest + `: not found`, CauseImageNotFound},
		// A registry that will not say whether the repository is missing or private: a refusal first,
		// because the credentials are what the reader can check.
		{`unauthorized: repository acme/app not found or access denied`, CauseRegistryDenied},
		// Word for word what Docker 29.10 answered on the installation rig (containerd image store).
		{`failed to resolve reference "registry.example.com/acme/private-whoami@` + digest + `": failed to do request: Head "https://registry.example.com/v2/acme/private-whoami/manifests/` + digest + `": tls: failed to verify certificate: x509: certificate signed by unknown authority`, CauseRegistryUntrusted},
		{`unknown: failed to resolve reference "registry.example.com/acme/private-whoami@` + digest + `": unexpected status from HEAD request to https://registry.example.com/v2/acme/private-whoami/manifests/` + digest + `: 401 Unauthorized`, CauseRegistryDenied},
		{`failed to resolve reference "registry.example.com/acme/app@` + digest + `": failed to do request: Head "https://registry.example.com/v2/acme/app/manifests/` + digest + `": dial tcp 203.0.113.5:443: connect: connection refused`, CauseRegistryUnreachable},
		// The token service of the registry cannot be reached: Docker wraps it in "failed to authorize",
		// but nothing was refused.
		{`failed to resolve reference "registry.example.com/acme/app@` + digest + `": failed to authorize: failed to fetch anonymous token: Get "https://auth.example.com/token?scope=repository%3Aacme%2Fapp%3Apull": dial tcp: lookup auth.example.com on 127.0.0.53:53: no such host`, CauseRegistryUnreachable},
		{`failed to authorize: failed to fetch oauth token: Post "https://auth.example.com/token": dial tcp 203.0.113.5:443: i/o timeout`, CauseRegistryUnreachable},
		// classic image store
		{`unauthorized: incorrect username or password`, CauseRegistryDenied},
		{`pull access denied for acme/app, repository does not exist or may require 'docker login': denied: requested access to the resource is denied`, CauseRegistryDenied},
		{`manifest for acme/app@` + digest + ` not found: manifest unknown: manifest unknown`, CauseImageNotFound},
		// A digest is hexadecimal: digits such as 401 or 403 in it say nothing about the cause.
		{`manifest for acme/app@sha256:` + strings.Repeat("4014", 16) + ` not found: manifest unknown`, CauseImageNotFound},
		{`Get "https://registry.example.com/v2/": dial tcp: lookup registry.example.com on 127.0.0.53:53: no such host`, CauseRegistryUnreachable},
		{`Get "https://registry.example.com/v2/": dial tcp 203.0.113.5:443: connect: connection refused`, CauseRegistryUnreachable},
		{`Get "https://registry.example.com/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)`, CauseRegistryUnreachable},
		{`Get "https://registry.example.com/v2/": tls: failed to verify certificate: x509: certificate signed by unknown authority`, CauseRegistryUntrusted},
		{`failed to register layer: write /var/lib/docker/overlay2/abc/diff/app: no space left on device`, CauseDiskFull},
		// A full disk also cuts the download short: it is still a full disk, not a network failure.
		{`failed to copy: write /var/lib/containerd/io.containerd.content.v1.content/ingest/x/data: no space left on device: unexpected EOF`, CauseDiskFull},
		// And an untrusted certificate is not a registry that cannot be reached.
		{`Get "https://registry.example.com/v2/": tls: failed to verify certificate: x509: certificate has expired or is not yet valid: connection reset by peer`, CauseRegistryUntrusted},
		// A pull limit. Docker reports the token service's as "failed to authorize", and nothing was
		// refused for good: the credentials are not what the reader must check.
		{`toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit`, CauseRegistryRateLimited},
		{`failed to resolve reference "docker.io/acme/app@` + digest + `": unexpected status from HEAD request to https://registry.example.com/v2/acme/app/manifests/` + digest + `: 429 Too Many Requests`, CauseRegistryRateLimited},
		{`failed to resolve reference "docker.io/acme/app@` + digest + `": failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Aacme%2Fapp%3Apull&service=registry.docker.io: 429 Too Many Requests`, CauseRegistryRateLimited},
		// The registry, its token service or its storage answers with an error of its own.
		{`received unexpected HTTP status: 503 Service Unavailable`, CauseRegistryUnavailable},
		{`failed to resolve reference "docker.io/acme/app@` + digest + `": unexpected status from HEAD request to https://registry.example.com/v2/acme/app/manifests/` + digest + `: 502 Bad Gateway`, CauseRegistryUnavailable},
		{`failed to resolve reference "docker.io/acme/app@` + digest + `": failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Aacme%2Fapp%3Apull&service=registry.docker.io: 504 Gateway Time-out`, CauseRegistryUnavailable},
		{`failed to copy: httpReadSeeker: failed open: unexpected status code https://registry.example.com/v2/acme/app/blobs/` + digest + `: 520 <none>`, CauseRegistryUnavailable},
		// A refusal that names a port or a digest in 5xx digits is still a refusal.
		{`failed to resolve reference "registry.example.com:5000/acme/app@sha256:` + strings.Repeat("5031", 16) + `": unexpected status from HEAD request to https://registry.example.com:5000/v2/acme/app/manifests/sha256:` + strings.Repeat("5031", 16) + `: 403 Forbidden`, CauseRegistryDenied},
		{`something nobody has seen yet, with https://deploy:sk_test_fake_registry_password@registry.example.com/v2/ in it`, ""},
		{strings.Repeat("x", 1<<20), ""},
	}
	leaks := []string{"registry.example.com", "auth.docker.io", "auth.example.com", "/var/lib", "acme", "sk_test_fake", "sha256", "127.0.0.53", "203.0.113.5", "xxx"}
	for _, inStream := range []bool{true, false} {
		for _, tc := range cases {
			client := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
				if inStream {
					_, _ = w.Write([]byte("{\"status\":\"Pulling\"}\n"))
					_ = json.NewEncoder(w).Encode(map[string]string{"error": tc.message})
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": tc.message})
			})
			err := client.PullImage(context.Background(), "registry.example.com/acme/app", digest, nil)
			var pull *PullError
			if !errors.As(err, &pull) {
				t.Fatalf("stream=%t %.60q: not a pull error: %v", inStream, tc.message, err)
			}
			if pull.Cause() != tc.cause {
				t.Fatalf("stream=%t %.60q: cause %q, want %q", inStream, tc.message, pull.Cause(), tc.cause)
			}
			for _, leak := range leaks {
				if strings.Contains(err.Error(), leak) {
					t.Fatalf("stream=%t %.60q: daemon text leaked into %q", inStream, tc.message, err.Error())
				}
			}
		}
	}
}

// The daemon answers 404 both for a missing image and for one it may not see: without a message
// that says more, it is a missing image.
func TestPullOfAMissingImageWithoutAMessage(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) { http.NotFound(w, nil) })
	err := client.PullImage(context.Background(), "acme/app", "sha256:abc", nil)
	var pull *PullError
	if !errors.As(err, &pull) || pull.Cause() != CauseImageNotFound {
		t.Fatalf("got %v", err)
	}
}

// The proxy settings come from GET /info, as the daemon applies them (ADR 0023).
func TestClientReadsTheDaemonProxies(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/"+apiVersion+"/info" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"ID":"x","HttpProxy":"http://127.0.0.1:7480","HttpsProxy":"http://127.0.0.1:7480","NoProxy":"","Name":"node"}`))
	})
	proxies, err := client.Proxies(context.Background())
	if err != nil || proxies != (Proxies{HTTP: "http://127.0.0.1:7480", HTTPS: "http://127.0.0.1:7480"}) {
		t.Fatalf("got %+v, %v", proxies, err)
	}
	failing := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"message":"boom"}`, http.StatusInternalServerError)
	})
	if _, err := failing.Proxies(context.Background()); err == nil {
		t.Fatal("a failing daemon gave proxy settings")
	}
}

func TestClientReadsTheCgroupDriver(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/"+apiVersion+"/info" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"ID":"x","CgroupDriver":"systemd","CgroupVersion":"2"}`))
	})
	if driver, err := client.CgroupDriver(context.Background()); err != nil || driver != "systemd" {
		t.Fatalf("got %q, %v", driver, err)
	}
	failing := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"message":"boom"}`, http.StatusInternalServerError)
	})
	if _, err := failing.CgroupDriver(context.Background()); err == nil {
		t.Fatal("a failing daemon gave a cgroup driver")
	}
}

// A stale routed bridge is found by Shipkeep's label and removed by its full id only: a name, a
// prefix or a path never reaches DELETE.
func TestClientListsManagedNetworksAndRemovesThemByID(t *testing.T) {
	id := strings.Repeat("ab", 32)
	var deleted []string
	var filter string
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/"+apiVersion+"/networks":
			filter = r.URL.Query().Get("filters")
			_ = json.NewEncoder(w).Encode([]Network{{ID: id, Name: "sk-env-old-routed"}})
		case r.Method == http.MethodDelete:
			deleted = append(deleted, r.URL.EscapedPath())
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})
	networks, err := client.ManagedNetworks(context.Background())
	if err != nil || len(networks) != 1 || networks[0].ID != id || filter != `{"label":["`+ManagedLabel+`=true"]}` {
		t.Fatalf("got %v, %v, filter %q", networks, err, filter)
	}
	if err := client.RemoveNetwork(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "sk-env-old-routed", id[:12], id + "0", strings.ToUpper(id), "../containers/" + id[:50], id[:63] + "/"} {
		if err := client.RemoveNetwork(context.Background(), bad); !errors.Is(err, errNetworkID) {
			t.Fatalf("removed %q: %v", bad, err)
		}
	}
	if len(deleted) != 1 || deleted[0] != "/"+apiVersion+"/networks/"+id {
		t.Fatalf("deleted %v", deleted)
	}
}

// An image is removed by its repository and digest, never by force nor with its parents, and a
// container is looked for by the image's full id, stopped ones included.
func TestClientRemovesAnImageByDigestWithoutForce(t *testing.T) {
	id, ref := "sha256:"+strings.Repeat("ab", 32), "registry.example.com:5000/acme/api@sha256:"+strings.Repeat("cd", 32)
	var requests []string
	status := http.StatusOK
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path+" "+r.URL.Query().Encode())
		w.WriteHeader(status)
		if r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode([]ContainerSummary{{ID: "c1"}})
		}
	})
	if used, err := client.ImageUsed(context.Background(), id); err != nil || !used {
		t.Fatalf("used: %v, %v", used, err)
	}
	if err := client.RemoveImage(context.Background(), ref); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"GET /" + apiVersion + "/containers/json " + url.Values{"all": {"true"}, "limit": {"1"}, "filters": {`{"ancestor":["` + id + `"]}`}}.Encode(),
		"DELETE /" + apiVersion + "/images/" + ref + " force=false&noprune=true",
	}
	if !slices.Equal(requests, want) {
		t.Fatalf("requests %q, want %q", requests, want)
	}
	for code, expected := range map[int]error{http.StatusConflict: ErrConflict, http.StatusNotFound: ErrNotFound} {
		status = code
		if err := client.RemoveImage(context.Background(), ref); !errors.Is(err, expected) {
			t.Fatalf("status %d: %v", code, err)
		}
	}
	sent := len(requests)
	for _, bad := range []string{"", "nginx", "nginx:latest", id, "nginx@" + id[:20], "nginx@" + id + "x", "a b@" + id, "a@b@" + id} {
		if err := client.RemoveImage(context.Background(), bad); err == nil {
			t.Fatalf("removed %q", bad)
		}
	}
	for _, bad := range []string{"", "nginx", id[:20], id + `"]}`, strings.ToUpper(id)} {
		if _, err := client.ImageUsed(context.Background(), bad); err == nil {
			t.Fatalf("looked for the containers of %q", bad)
		}
	}
	if len(requests) != sent {
		t.Fatalf("a refused call reached Docker: %q", requests[sent:])
	}
}

func TestNetworkRoutedSubnet(t *testing.T) {
	network := func(mode string, subnets ...string) Network {
		n := Network{Options: map[string]string{GatewayModeIPv4: mode}}
		for _, subnet := range subnets {
			n.IPAM.Config = append(n.IPAM.Config, IPAMConfig{Subnet: subnet})
		}
		return n
	}
	if subnet, ok := network("routed", "10.216.8.0/27").RoutedSubnet(); !ok || subnet != netip.MustParsePrefix("10.216.8.0/27") {
		t.Fatalf("routed: %v %v", subnet, ok)
	}
	for name, n := range map[string]Network{
		"nat":           network("nat", "10.216.8.0/27"),
		"no range":      network("routed"),
		"two ranges":    network("routed", "10.216.8.0/27", "10.216.8.32/27"),
		"not a subnet":  network("routed", "10.216.8.0"),
		"an IPv6 range": network("routed", "fd00::/64"),
	} {
		if _, ok := n.RoutedSubnet(); ok {
			t.Fatalf("%s taken for a routed network", name)
		}
	}
}

// A start answers once the container's process runs, which a busy daemon delays past the response
// timeout of the other calls: the start waits for it, and only for it.
func TestAStartWaitsForABusyDaemon(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond)
		if strings.HasSuffix(r.URL.Path, "/containers/create") {
			_, _ = w.Write([]byte(`{"Id":"c"}`))
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	transport, ok := client.http.Transport.(*http.Transport)
	if !ok {
		t.Fatal("the client has another transport")
	}
	transport.ResponseHeaderTimeout = 50 * time.Millisecond
	if _, err := client.CreateContainer(t.Context(), "sk-busy", ContainerConfig{}); err == nil {
		t.Fatal("the other calls do not time out: this test proves nothing")
	}
	if err := client.StartContainer(t.Context(), "c"); err != nil {
		t.Fatalf("a slow start failed: %v", err)
	}
}
