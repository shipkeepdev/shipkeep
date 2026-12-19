package actions

import (
	"net/netip"
	"slices"
	"strings"
	"testing"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// ADR 0038: on an ordinary network, a container answers to the names the control plane gave it,
// and nothing else about its endpoint changes.
func TestContainerCarriesItsNamesOnAnOrdinaryNetwork(t *testing.T) {
	names := []string{"billing-db.prod.shop.internal", "billing-db"}
	engine := newFakeEngine()
	spec := validSpec()
	spec.NetworkAliases = names
	if update := create(t, engine, spec); !succeeded(update) {
		t.Fatalf("refused: %v", update)
	}
	endpoints := engine.created[0].NetworkingConfig.EndpointsConfig
	if len(endpoints) != 1 || !slices.Equal(endpoints["sk-acme-prod"].Aliases, names) || endpoints["sk-acme-prod"].IPAMConfig != nil {
		t.Fatalf("endpoints = %+v", endpoints)
	}
	if host := engine.created[0].HostConfig; host.DNS != nil || host.DNSSearch != nil || host.DNSOptions != nil {
		t.Fatalf("dns changed: %v %v %v", host.DNS, host.DNSSearch, host.DNSOptions)
	}
	// Without a name, the body says nothing about the endpoint, as before.
	if _, config, err := containerConfig(validSpec(), Workloads{}); err != nil || config.NetworkingConfig != nil {
		t.Fatalf("endpoint without a name = %+v, %v", config.NetworkingConfig, err)
	}
	// Another name is another container: a replay never keeps one that answers to the wrong name.
	renamed := validSpec()
	renamed.NetworkAliases = []string{"orders-db"}
	if succeeded(create(t, engine, renamed)) || len(engine.created) != 1 {
		t.Fatal("a container with other names was taken for this one")
	}
}

func TestCreateContainerRejectsMaliciousNetworkAliases(t *testing.T) {
	long := strings.Repeat("a", 41)
	for name, aliases := range map[string][]string{
		"three names":           {"a", "b", "c"},
		"a name twice":          {"db", "db"},
		"empty":                 {""},
		"empty beside a name":   {"db", ""},
		"upper case":            {"Db"},
		"digit first":           {"1db"},
		"hyphen first":          {"-db"},
		"underscore":            {"db_1"},
		"space":                 {"db "},
		"newline":               {"db\n"},
		"NUL":                   {"db\x00"},
		"argument injection":    {"db --privileged"},
		"JSON injection":        {`db"],"Links":["x`},
		"shell injection":       {"db;id"},
		"wildcard":              {"*"},
		"wildcard name":         {"*.prod.shop.internal"},
		"Cyrillic look-alike":   {"\u0430pi"},
		"full-width dot":        {"db\uff0eprod\uff0eshop\uff0einternal"},
		"Punycode of a label":   {"xn--pi-7kc.example.com"},
		"address":               {"10.0.0.1"},
		"trailing dot":          {"db.prod.shop.internal."},
		"long label":            {long},
		"long label in a name":  {long + ".prod.shop.internal"},
		"long zone label":       {"db." + long + ".shop.internal"},
		"megabyte":              {strings.Repeat("a", 1<<20)},
		"another zone":          {"db.prod.shop.example.com"},
		"public name":           {"github.com"},
		"internal as a prefix":  {"db.prod.shop.internal.example.com"},
		"bare zone":             {"prod.shop.internal"},
		"cloud metadata":        {"metadata.google.internal"},
		"Docker's host name":    {"host.docker.internal"},
		"four labels":           {"a.b.prod.shop.internal"},
		"empty label in a name": {"db..shop.internal"},
		// Names that other containers and the container itself answer to.
		"the loopback":                  {"localhost"},
		"another container":             {"sk-billing-api-0123456789ab-r2-0"},
		"another container, second":     {"db", "sk-it-caddy"},
		"the loopback as a second name": {"db", "localhost"},
	} {
		t.Run(name, func(t *testing.T) {
			spec := validSpec()
			spec.NetworkAliases = aliases
			engine := newFakeEngine()
			if update := create(t, engine, spec); update.GetError() != errInvalid || len(engine.created) != 0 {
				t.Fatalf("accepted %q: %v", aliases, update)
			}
		})
	}
}

// ADR 0038: a routed network's names are the private network set's. An alias there is refused with
// the spec, and, when the spec hides that its network is routed, before the container is created.
func TestRoutedNetworkRefusesAliases(t *testing.T) {
	spec := routedSpec("10.216.8.2")
	spec.NetworkAliases = []string{"billing-db"}
	engine := newFakeEngine()
	ensureRouted(t, engine)
	if update := create(t, engine, spec); update.GetError() != errInvalid || len(engine.created) != 0 {
		t.Fatalf("a routed container took an alias: %v", update)
	}
	hidden := validSpec()
	hidden.Network = "sk-env-prod"
	hidden.NetworkAliases = []string{"billing-db"}
	if succeeded(create(t, engine, hidden)) || len(engine.created) != 0 {
		t.Fatal("a routed network took a container with an alias and no address")
	}
}

// A one-off task never answers for a service: it would take part of its traffic.
func TestReleaseTaskRefusesAliases(t *testing.T) {
	engine := newFakeEngine()
	task := func(aliases ...string) *agentv1.ActionUpdate {
		spec := validSpec()
		spec.NetworkAliases = aliases
		return run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Spec: spec}}})
	}
	if update := task("billing-db"); update.GetError() != errInvalid || len(engine.created) != 0 {
		t.Fatalf("a release task took an alias: %v", update)
	}
	if update := task(); !succeeded(update) {
		t.Fatalf("a release task without one was refused: %v", update)
	}
}

// ADR 0038: /dev/shm is bounded by the memory limit, which what it holds counts in.
func TestContainerSharedMemoryIsBoundedByItsMemory(t *testing.T) {
	const memory = 512 << 20 // validSpec's limit
	for name, test := range map[string]struct {
		shm     uint64
		refused bool
	}{
		"Docker's default": {shm: 0},
		"smallest":         {shm: minShmBytes},
		"half the memory":  {shm: memory / 2},
		"all the memory":   {shm: memory},
		"one byte":         {shm: 1, refused: true},
		"below Docker's":   {shm: minShmBytes - 1, refused: true},
		"above the memory": {shm: memory + 1, refused: true},
		"negative as int":  {shm: 1 << 63, refused: true},
		"max uint64":       {shm: ^uint64(0), refused: true},
	} {
		t.Run(name, func(t *testing.T) {
			spec := validSpec()
			spec.ShmBytes = test.shm
			engine := newFakeEngine()
			update := create(t, engine, spec)
			if test.refused {
				if update.GetError() != errInvalid || len(engine.created) != 0 {
					t.Fatalf("accepted %d bytes: %v", test.shm, update)
				}
				return
			}
			if !succeeded(update) || engine.created[0].HostConfig.ShmSize != int64(test.shm) || engine.created[0].HostConfig.IpcMode != "private" { //nolint:gosec // small test values
				t.Fatalf("%d bytes: %v, %+v", test.shm, update, engine.created)
			}
		})
	}
	// A container without a memory limit is refused whatever it asks for.
	spec := validSpec()
	spec.Resources.MemoryBytes, spec.ShmBytes = 0, minShmBytes
	if _, _, err := containerConfig(spec, Workloads{}); err == nil {
		t.Fatal("shared memory without a memory limit")
	}
}

func FuzzContainerNetworkAliases(f *testing.F) {
	for _, seed := range [][2]string{{"billing-db", "billing-db.prod.shop.internal"}, {"localhost", "sk-api"}, {"metadata.google.internal", "db\x00"}, {"*.a.b.internal", "db.prod.shop.internal."}} {
		f.Add(seed[0], seed[1], false, uint64(0))
		f.Add(seed[1], seed[0], true, uint64(1<<40))
	}
	f.Fuzz(func(t *testing.T, first, second string, routed bool, shm uint64) {
		spec := validSpec()
		if routed {
			spec = routedSpec("10.216.8.2")
		}
		spec.NetworkAliases, spec.ShmBytes = []string{first, second}, shm
		_, config, err := containerConfig(spec, Workloads{})
		if err != nil {
			return
		}
		if routed || first == second || config.NetworkingConfig.Address(spec.GetNetwork()) != (netip.Addr{}) {
			t.Fatalf("accepted %q and %q (routed %v)", first, second, routed)
		}
		for _, alias := range config.NetworkingConfig.EndpointsConfig[spec.GetNetwork()].Aliases {
			labels := strings.Split(alias, ".")
			if len(labels) != 1 && (len(labels) != 4 || labels[3] != "internal") || alias == "localhost" || strings.HasPrefix(alias, "sk-") {
				t.Fatalf("accepted alias %q", alias)
			}
			for _, label := range labels {
				if label == "" || len(label) > 40 || label[0] < 'a' || label[0] > 'z' || strings.Trim(label, "abcdefghijklmnopqrstuvwxyz0123456789-") != "" {
					t.Fatalf("accepted label %q of %q", label, alias)
				}
			}
		}
		if size := config.HostConfig.ShmSize; size != 0 && (size < minShmBytes || size > config.HostConfig.Memory) {
			t.Fatalf("accepted %d bytes of shared memory for %d of memory", size, config.HostConfig.Memory)
		}
	})
}
