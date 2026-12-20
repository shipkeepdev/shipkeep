package actions

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func journalOutcome() journal.Outcome { return journal.Outcome{} }

type versions struct{ fail bool }

func (v versions) DockerVersion(context.Context) (string, error) {
	if v.fail {
		return "", errors.New("daemon down")
	}
	return "29.1.3", nil
}

func TestFactsDescribeTheHostWithoutCommands(t *testing.T) {
	facts := Facts(context.Background(), t.TempDir(), versions{}, Reservation{})
	if facts.GetOs() != runtime.GOOS || facts.GetArchitecture() != runtime.GOARCH || facts.GetCpuCount() == 0 ||
		facts.GetDockerVersion() != "29.1.3" || facts.GetDiskBytes() == 0 {
		t.Fatalf("incomplete facts: %v", facts)
	}
	if Facts(context.Background(), t.TempDir(), versions{fail: true}, Reservation{}).GetDockerVersion() != "" {
		t.Fatal("an unreachable daemon must leave the version empty")
	}
	result := FactsHandler(t.TempDir(), nil, Reservation{}).Result
	if result == nil || result(journalOutcome()).GetFacts().GetOs() != runtime.GOOS {
		t.Fatal("collect_facts result missing")
	}
}

// What decides whether a server runs an engine (ADR 0038, section 2), read without a command.
func TestFactsReportWhatEnginesNeed(t *testing.T) {
	for text, want := range map[string]string{
		"Ubuntu 7.0.0-38.38-generic 7.0.14\n":               "7.0.14",
		"Ubuntu 6.8.0-51.52-generic 6.8.12\n":               "6.8.12",
		"Ubuntu 7.0.0-1020.20~24.04.1-azure 7.0.14-azure\n": "7.0.14",
		"": "", "Debian 7.0.0-1-amd64 7.0.14": "", "Ubuntu 7.0.14": "", "Ubuntu 7.0.0-38 7.0": "", "Ubuntu 7.0.0-38 7.0.14.1": "",
		"Ubuntu 7.0.0-38 7.0.14 and more": "", "Ubuntu 7.0.0-38 99999.0.1": "", "Ubuntu 7.0.0-38 7.0.14\nUbuntu 1.0.0-1 1.0.1\n": "",
	} {
		if got := upstreamVersion(text); got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
	info, err := os.ReadFile("/proc/cpuinfo")
	if err != nil {
		t.Skip(err)
	}
	want := map[string][2]string{"amd64": {" avx ", "avx"}, "arm64": {" asimddp ", "armv8.2-a"}}[runtime.GOARCH]
	facts := Facts(context.Background(), t.TempDir(), versions{}, Reservation{}).GetCpuFeatures()
	if has := strings.Contains(strings.ReplaceAll(string(info), "\n", " \n"), want[0]); has != slices.Contains(facts, want[1]) {
		t.Errorf("the kernel says%s: %v, the facts %v", want[0], has, facts)
	}
}

// The reservation is reported beside the machine's capacity, which stays whole (ADR 0021).
func TestFactsReportTheReservationBesideTheMachine(t *testing.T) {
	plain := Facts(context.Background(), t.TempDir(), versions{}, Reservation{})
	if plain.GetReservedCpuMillis() != 0 || plain.GetReservedMemoryBytes() != 0 {
		t.Fatalf("a node without a reservation reported one: %v", plain)
	}
	reserved := Reservation{CPUMillis: 500, MemoryBytes: 1 << 30}
	facts := Facts(context.Background(), t.TempDir(), versions{}, reserved)
	if facts.GetReservedCpuMillis() != 500 || facts.GetReservedMemoryBytes() != 1<<30 {
		t.Fatalf("reservation = %d m, %d B", facts.GetReservedCpuMillis(), facts.GetReservedMemoryBytes())
	}
	if facts.GetCpuCount() != plain.GetCpuCount() || facts.GetMemoryBytes() != plain.GetMemoryBytes() {
		t.Fatal("the reservation must not change the machine's reported capacity")
	}
	collected := FactsHandler(t.TempDir(), nil, reserved).Result(journalOutcome()).GetFacts()
	if collected.GetReservedCpuMillis() != 500 || collected.GetReservedMemoryBytes() != 1<<30 {
		t.Fatal("collect_facts dropped the reservation")
	}
}

func TestFactsReportTheRoleTheInstallerSet(t *testing.T) {
	for _, role := range []agentv1.NodeRole{agentv1.NodeRole_NODE_ROLE_SERVER, agentv1.NodeRole_NODE_ROLE_CONTROL_PLANE, agentv1.NodeRole_NODE_ROLE_CONTROL_PLANE_ONLY} {
		reservation := Reservation{Role: role}
		if got := Facts(context.Background(), t.TempDir(), versions{}, reservation).GetRole(); got != role {
			t.Errorf("hello facts: %v, want %v", got, role)
		}
		if got := FactsHandler(t.TempDir(), nil, reservation).Result(journalOutcome()).GetFacts().GetRole(); got != role {
			t.Errorf("collect_facts: %v, want %v", got, role)
		}
	}
}

// replaceHostNetworks makes the server's networks those of list, for one test.
func replaceHostNetworks(t *testing.T, list func(context.Context) ([]netip.Prefix, error)) {
	t.Helper()
	previous := hostNetworks
	hostNetworks = list
	t.Cleanup(func() { hostNetworks = previous })
}

// The facts carry the server's networks in private space, at enrollment, in Hello and from
// CollectFacts, for the control plane to choose its organization's range around them (ADR 0037).
func TestFactsReportTheServersPrivateNetworks(t *testing.T) {
	replaceHostNetworks(t, func(context.Context) ([]netip.Prefix, error) {
		return []netip.Prefix{
			netip.MustParsePrefix("192.168.1.20/24"), netip.MustParsePrefix("203.0.113.0/24"),
			netip.MustParsePrefix("10.210.0.0/16"), netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
			netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("10.210.4.0/24"),
		}, nil
	})
	want := []string{"10.210.0.0/16", "192.168.1.0/24"}
	if got := Facts(context.Background(), t.TempDir(), versions{}, Reservation{}).GetPrivatePrefixes(); !slices.Equal(got, want) {
		t.Fatalf("hello facts: %v, want %v", got, want)
	}
	if got := FactsHandler(t.TempDir(), nil, Reservation{}).Result(journalOutcome()).GetFacts().GetPrivatePrefixes(); !slices.Equal(got, want) {
		t.Fatalf("collect_facts: %v, want %v", got, want)
	}
}

// A server with more networks than a message should carry reports 64 of them; one whose networks
// cannot be read reports none, and its organization gets the lowest range.
func TestFactsBoundThePrivateNetworksAndSurviveTheirAbsence(t *testing.T) {
	replaceHostNetworks(t, func(context.Context) ([]netip.Prefix, error) {
		many := make([]netip.Prefix, 0, 100_000)
		for i := range 100_000 {
			many = append(many, netip.PrefixFrom(netip.AddrFrom4([4]byte{10, byte(i >> 16), byte(i >> 8), byte(i)}), 32))
		}
		return many, nil
	})
	if got := Facts(context.Background(), t.TempDir(), versions{}, Reservation{}).GetPrivatePrefixes(); len(got) != 64 || got[0] != "10.0.0.0/32" {
		t.Fatalf("%d prefixes, first %v", len(got), got[:min(len(got), 1)])
	}
	replaceHostNetworks(t, func(ctx context.Context) ([]netip.Prefix, error) {
		<-ctx.Done() // a kernel that never answers: the facts do not wait for it
		return nil, ctx.Err()
	})
	facts := Facts(context.Background(), t.TempDir(), versions{}, Reservation{})
	if facts.GetPrivatePrefixes() != nil || facts.GetOs() != runtime.GOOS {
		t.Fatalf("facts without networks: %v", facts)
	}
}

// On the real host, whatever its networks, the facts hold only canonical private IPv4 prefixes.
func TestFactsReadTheHostsNetworks(t *testing.T) {
	for _, text := range Facts(context.Background(), t.TempDir(), versions{}, Reservation{}).GetPrivatePrefixes() {
		prefix, err := netip.ParsePrefix(text)
		if err != nil || !prefix.Addr().Is4() || prefix != prefix.Masked() || !prefix.Addr().IsPrivate() && !netip.MustParsePrefix("100.64.0.0/10").Contains(prefix.Addr()) {
			t.Fatalf("reported %q", text)
		}
	}
}
