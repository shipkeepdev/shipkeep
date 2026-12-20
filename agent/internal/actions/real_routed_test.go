//go:build integration

package actions

// ADR 0034 against a real Docker daemon: a routed network takes its subnet, its gateway and the
// routed gateway mode, and a container on it takes the address the control plane gave, the gateway
// as name server, its zone as search domain and ndots:1. Run with the other real Docker tests.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	itRoutedNetwork = "sk-it-routed"
	itRoutedSubnet  = "10.216.248.0/27"
	itRoutedZone    = "it.shop.internal"
)

// dockerCall sends one raw request to the daemon, outside the agent's client.
func (a *realAgent) dockerCall(ctx context.Context, method, path string, out any) error {
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", a.socket)
	}}}
	request, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if response.StatusCode >= http.StatusBadRequest {
		return fmt.Errorf("docker answered %d", response.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(out)
}

// commandsIn returns the command lines that ran in a container since then, as Docker's events show them
// to whoever may read them. Looking at its processes instead misses the ones that last an instant.
func (a *realAgent) commandsIn(ctx context.Context, container string, since time.Time) string {
	a.t.Helper()
	filters, err := json.Marshal(map[string][]string{"container": {container}, "event": {"exec_create"}})
	if err != nil {
		a.t.Fatal(err)
	}
	stamp := func(at time.Time) string { return fmt.Sprintf("%d.%09d", at.Unix(), at.Nanosecond()) }
	query := url.Values{"since": {stamp(since)}, "until": {stamp(time.Now())}, "filters": {string(filters)}}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/events?"+query.Encode(), nil)
	if err != nil {
		a.t.Fatal(err)
	}
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", a.socket)
	}}}
	response, err := client.Do(request)
	if err != nil {
		a.t.Fatalf("Docker's events: %v", err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	// One JSON value for each event, until the moment asked for.
	var lines strings.Builder
	for decoder := json.NewDecoder(response.Body); ; {
		var event struct{ Action string }
		if err := decoder.Decode(&event); errors.Is(err, io.EOF) {
			return lines.String()
		} else if err != nil {
			a.t.Fatalf("Docker's events: %v", err)
		}
		lines.WriteString(strings.TrimPrefix(event.Action, "exec_create: ") + "\n")
	}
}

func TestRealDockerRunsARoutedContainer(t *testing.T) {
	agent := newRealAgent(t, nil)
	const name = "sk-it-routed-api"
	// Cleanups run last first: the containers go before their network.
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		_ = agent.dockerCall(ctx, http.MethodDelete, "/networks/"+url.PathEscape(itRoutedNetwork), nil)
	})
	agent.forget([]string{name, "sk-it-routed-release"}, nil)
	agent.prepare()

	agent.must("ensure routed network", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: itRoutedNetwork, Subnet: itRoutedSubnet}}}, time.Minute)
	var network docker.Network
	if err := agent.dockerCall(context.Background(), http.MethodGet, "/networks/"+url.PathEscape(itRoutedNetwork), &network); err != nil {
		t.Fatal(err)
	}
	if network.Options[docker.GatewayModeIPv4] != "routed" || len(network.IPAM.Config) != 1 ||
		network.IPAM.Config[0] != (docker.IPAMConfig{Subnet: itRoutedSubnet, Gateway: "10.216.248.1"}) {
		t.Fatalf("Docker reports the network as %+v", network)
	}
	// Ensuring it again finds it; asking for another subnet under its name is refused.
	agent.must("ensure routed network again", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: itRoutedNetwork, Subnet: itRoutedSubnet}}}, time.Minute)
	if update := agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: itRoutedNetwork, Subnet: "10.216.248.32/27"}}}, time.Minute); succeeded(update) {
		t.Fatal("took the routed network for another subnet")
	}

	spec := whoamiSpec(name, "routed")
	spec.Network, spec.Ipv4Address, spec.DnsSearch = itRoutedNetwork, "10.216.248.2", itRoutedZone
	id := agent.must("create routed", itCreate(spec), time.Minute).GetResult().GetContainerId()
	agent.must("start routed", itStart(id), time.Minute)
	var container struct {
		HostConfig struct {
			DNS        []string `json:"Dns"`
			DNSSearch  []string `json:"DnsSearch"`
			DNSOptions []string `json:"DnsOptions"`
		} `json:"HostConfig"`
		NetworkSettings struct {
			Networks map[string]struct {
				IPAddress string `json:"IPAddress"`
			} `json:"Networks"`
		} `json:"NetworkSettings"`
	}
	if err := agent.dockerCall(context.Background(), http.MethodGet, "/containers/"+url.PathEscape(id)+"/json", &container); err != nil {
		t.Fatal(err)
	}
	if got := container.NetworkSettings.Networks[itRoutedNetwork].IPAddress; got != "10.216.248.2" {
		t.Fatalf("container address = %q", got)
	}
	if !slices.Equal(container.HostConfig.DNS, []string{"10.216.248.1"}) || !slices.Equal(container.HostConfig.DNSSearch, []string{itRoutedZone}) ||
		!slices.Equal(container.HostConfig.DNSOptions, []string{"ndots:1"}) {
		t.Fatalf("container DNS = %+v", container.HostConfig)
	}

	// A release task on the network reads the resolver configuration Docker wrote for it.
	task := &agentv1.ContainerSpec{
		Name: "sk-it-routed-release", ImageRef: busyboxImage, Command: []string{"cat", "/etc/resolv.conf"},
		Resources: &agentv1.Resources{CpuMillis: 250, MemoryBytes: 64 << 20}, Network: itRoutedNetwork,
		Ipv4Address: "10.216.248.3", DnsSearch: itRoutedZone,
	}
	update := agent.must("routed release", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Spec: task, Timeout: durationpb.New(time.Minute)}}}, 2*time.Minute)
	var lines []string
	agent.tasks.mu.Lock()
	for _, line := range agent.tasks.lines {
		if line.action == update.GetActionId() {
			lines = append(lines, line.line.Text)
		}
	}
	agent.tasks.mu.Unlock()
	resolv := strings.Join(lines, "\n")
	if !slices.Contains(lines, "search "+itRoutedZone) || !strings.Contains(resolv, "ndots:1") || !strings.Contains(resolv, "10.216.248.1") {
		t.Fatalf("resolv.conf of a routed container:\n%s", resolv)
	}

	// An address outside the network's subnet is refused before Docker sees it.
	outside := whoamiSpec("sk-it-routed-outside", "outside")
	outside.Network, outside.Ipv4Address, outside.DnsSearch = itRoutedNetwork, "10.216.248.40", itRoutedZone
	agent.forget([]string{"sk-it-routed-outside"}, nil)
	if update := agent.send(itCreate(outside), time.Minute); succeeded(update) || agent.recording.created(outside.GetName()) {
		t.Fatalf("a container outside its network's subnet reached Docker: %v", update)
	}
}
