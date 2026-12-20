package actions

import (
	"context"
	"maps"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const refusedScratch = "a scratch volume is for restore tests alone, and no other goes without a confirmation"

func scratchVolume(name string) docker.Volume {
	return docker.Volume{Name: name, Labels: map[string]string{docker.ManagedLabel: "true", ScratchLabel: "true"}}
}

func dataVolume(name string) docker.Volume {
	return docker.Volume{Name: name, Labels: map[string]string{docker.ManagedLabel: "true"}}
}

// scratchContainer is the container of a restore test, as the control plane asks for it.
func scratchContainer() *agentv1.ContainerSpec {
	return &agentv1.ContainerSpec{
		Name: "sk-test-0123456789ab", ImageRef: "postgres@" + digest, Scratch: true,
		Env:            []*agentv1.EnvVar{{Name: "POSTGRES_DB", Value: "app"}},
		Mounts:         []*agentv1.Mount{{ContainerPath: "/var/lib/postgresql", Source: &agentv1.Mount_VolumeName{VolumeName: "sk-test"}}},
		Resources:      &agentv1.Resources{CpuMillis: 500, MemoryBytes: 512 << 20},
		RestartPolicy:  &agentv1.RestartPolicy{Mode: agentv1.RestartPolicy_MODE_NEVER},
		DatabaseEngine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL,
	}
}

func ensure(t *testing.T, engine *fakeEngine, action *agentv1.EnsureVolume) *agentv1.ActionUpdate {
	t.Helper()
	return run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: action}})
}

func removeUnconfirmed(t *testing.T, engine *fakeEngine, name string) *agentv1.ActionUpdate {
	t.Helper()
	return run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: name}}})
}

// The mark is given with the volume or never (ADR 0038, section 7): not by a label the control plane
// asks for, not to a volume that exists, and not taken from one.
func TestScratchMarkIsGivenWithTheVolumeOrNever(t *testing.T) {
	engine := newFakeEngine()
	for range 2 {
		// The second one is what a crash of the agent leaves to do again.
		if update := ensure(t, engine, &agentv1.EnsureVolume{Name: "sk-test", Scratch: true}); !succeeded(update) {
			t.Fatalf("not made: %v", update)
		}
	}
	if labels := engine.volumes["sk-test"].Labels; labels[ScratchLabel] != "true" || labels[docker.ManagedLabel] != "true" {
		t.Fatalf("labels: %v", labels)
	}
	for name, label := range map[string]string{"the mark": ScratchLabel, "its prefix": "sk.scratch2", "another reserved one": "sk.managed"} {
		engine := newFakeEngine()
		if update := ensure(t, engine, &agentv1.EnsureVolume{Name: "sk-data", Labels: map[string]string{label: "true"}}); update.GetError() != errInvalid || len(engine.volumes) != 0 {
			t.Errorf("%s as a label: %v", name, update)
		}
	}
	if update := ensure(t, newFakeEngine(), &agentv1.EnsureVolume{Name: "sk-test", Scratch: true, MustExist: true}); update.GetError() != errInvalid {
		t.Errorf("a scratch volume that must exist: %v", update)
	}

	engine = newFakeEngine()
	engine.volumes["sk-data"], engine.volumes["sk-test"] = dataVolume("sk-data"), scratchVolume("sk-test")
	before := maps.Clone(engine.volumes)
	for name, action := range map[string]*agentv1.EnsureVolume{
		"marked later":           {Name: "sk-data", Scratch: true},
		"given to a database":    {Name: "sk-test"},
		"said to hold data":      {Name: "sk-test", MustExist: true},
		"marked with its labels": {Name: "sk-data", Scratch: true, Labels: map[string]string{"app": "api"}},
	} {
		if update := ensure(t, engine, action); succeeded(update) || update.GetError() != refusedScratch {
			t.Errorf("%s: %v", name, update)
		}
	}
	if len(engine.volumes) != len(before) || len(engine.volumes["sk-data"].Labels) != 1 {
		t.Fatalf("volumes: %v", engine.volumes)
	}
}

// Without a confirmation, a volume goes only when Docker says it was made as a scratch one.
func TestRemoveVolumeWithoutConfirmationTakesScratchOnesAlone(t *testing.T) {
	engine := newFakeEngine()
	engine.volumes["sk-test"], engine.volumes["sk-data"] = scratchVolume("sk-test"), dataVolume("sk-data")
	if update := removeUnconfirmed(t, engine, "sk-test"); !succeeded(update) || len(engine.removed) != 1 {
		t.Fatalf("not removed: %v", update)
	}
	// Gone, or never made: what was asked is done. The control plane asks it before a test, too.
	if update := removeUnconfirmed(t, engine, "sk-test"); !succeeded(update) || len(engine.removed) != 1 {
		t.Fatalf("a volume that is gone: %v", update)
	}
	for name, labels := range map[string]map[string]string{
		"a volume with data":           {docker.ManagedLabel: "true"},
		"another word for the mark":    {docker.ManagedLabel: "true", ScratchLabel: "yes"},
		"a mark without Shipkeep's":    {ScratchLabel: "true"},
		"a label that looks like it":   {docker.ManagedLabel: "true", "shipkeep.scratch": "true"},
		"one that nobody has labelled": nil,
	} {
		engine.volumes["sk-data"] = docker.Volume{Name: "sk-data", Labels: labels}
		if update := removeUnconfirmed(t, engine, "sk-data"); succeeded(update) || len(engine.removed) != 1 {
			t.Errorf("%s was removed without a confirmation: %v", name, update)
		}
	}
	engine.volumes["sk-data"] = dataVolume("sk-data")
	if update := removeUnconfirmed(t, engine, "sk-data"); update.GetError() != refusedScratch {
		t.Errorf("says %q", update.GetError())
	}
	for _, name := range []string{"", "data", "sk-../etc", "sk-a/../../b", "sk-a\x00b"} {
		if update := removeUnconfirmed(t, engine, name); update.GetError() != errInvalid {
			t.Errorf("%q: %v", name, update)
		}
	}
}

// The container of a restore test has no network, so nothing has a name for it and it reaches nothing.
func TestScratchContainerIsCutOff(t *testing.T) {
	engine := newFakeEngine()
	engine.volumes["sk-test"] = scratchVolume("sk-test")
	if update := create(t, engine, scratchContainer()); !succeeded(update) {
		t.Fatalf("not created: %v", update)
	}
	config := engine.created[0]
	if host := config.HostConfig; host.NetworkMode != "none" || config.NetworkingConfig != nil || len(config.ExposedPorts) != 0 || host.RestartPolicy.Name != "no" || len(host.DNS) != 0 {
		t.Fatalf("created %+v", config)
	}
	if config.Labels[ScratchLabel] != "true" || config.Labels[DatabaseLabel] != "postgresql" {
		t.Fatalf("labels: %v", config.Labels)
	}
	// What an image wants to write beside its data stays in memory, and goes with the container.
	beside, memory := newFakeEngine(), scratchContainer()
	beside.volumes["sk-test"] = scratchVolume("sk-test")
	memory.Mounts = append(memory.Mounts, validSpec().GetMounts()[1])
	if update := create(t, beside, memory); !succeeded(update) || beside.created[0].HostConfig.Mounts[1].Type != "tmpfs" {
		t.Fatalf("with a place in memory: %v", update)
	}
	for name, change := range map[string]func(*agentv1.ContainerSpec){
		"a network":             func(s *agentv1.ContainerSpec) { s.Network = "sk-env-production" },
		"the host's network":    func(s *agentv1.ContainerSpec) { s.Network = "host" },
		"a name":                func(s *agentv1.ContainerSpec) { s.NetworkAliases = []string{"orders-db"} },
		"an address":            func(s *agentv1.ContainerSpec) { s.Ipv4Address, s.DnsSearch = "10.0.0.2", "production.shop.internal" },
		"a name server":         func(s *agentv1.ContainerSpec) { s.DnsServers = []string{"1.1.1.1"} },
		"a port":                func(s *agentv1.ContainerSpec) { s.Ports = []*agentv1.PortMapping{{ContainerPort: 5432}} },
		"a restart":             func(s *agentv1.ContainerSpec) { s.RestartPolicy = nil },
		"no engine":             func(s *agentv1.ContainerSpec) { s.DatabaseEngine = 0 },
		"nothing to throw away": func(s *agentv1.ContainerSpec) { s.Mounts = nil },
		"its memory alone":      func(s *agentv1.ContainerSpec) { s.Mounts = validSpec().GetMounts()[1:2] },
		"the mark as a label": func(s *agentv1.ContainerSpec) {
			s.Scratch, s.Network, s.Labels = false, "sk-env", map[string]string{ScratchLabel: "true"}
		},
	} {
		engine := newFakeEngine()
		engine.volumes["sk-test"] = scratchVolume("sk-test")
		spec, ok := proto.Clone(scratchContainer()).(*agentv1.ContainerSpec)
		if !ok {
			t.Fatal("clone")
		}
		change(spec)
		if update := create(t, engine, spec); update.GetError() != errInvalid || len(engine.created) != 0 {
			t.Errorf("with %s: %v", name, update)
		}
	}
}

// A scratch volume goes without a confirmation because no application ever wrote there: no other
// container mounts one, and a restore test mounts nothing else.
func TestScratchVolumesAreMountedByRestoreTestsAlone(t *testing.T) {
	engine := newFakeEngine()
	engine.volumes["sk-uploads"] = scratchVolume("sk-uploads")
	if update := create(t, engine, validSpec()); succeeded(update) || update.GetError() != refusedScratch || len(engine.created) != 0 {
		t.Errorf("an application mounts a scratch volume: %v", update)
	}
	engine.volumes["sk-uploads"] = dataVolume("sk-uploads")
	if update := create(t, engine, validSpec()); !succeeded(update) {
		t.Errorf("an application mounts its volume: %v", update)
	}
	for name, test := range map[string]struct {
		volume map[string]docker.Volume
		want   string
	}{
		"a volume with data":         {map[string]docker.Volume{"sk-test": dataVolume("sk-test")}, refusedScratch},
		"one that is not Shipkeep's": {map[string]docker.Volume{"sk-test": {Name: "sk-test"}}, refusedScratch},
		// Docker would make it, without a mark.
		"one that does not exist": {nil, "the volume is not on the server any more"},
	} {
		engine := newFakeEngine()
		maps.Copy(engine.volumes, test.volume)
		if update := create(t, engine, scratchContainer()); succeeded(update) || update.GetError() != test.want || len(engine.created) != 0 {
			t.Errorf("a restore test on %s: %v", name, update)
		}
	}
}

// notedIntents counts what the agent notes to start again.
type notedIntents struct{ set []string }

func (i *notedIntents) SetIntent(_ context.Context, container string, _ bool, _ time.Time) error {
	i.set = append(i.set, container)
	return nil
}
func (i *notedIntents) ClearIntent(context.Context, string) error { return nil }

// Nothing starts it again: neither Docker after a reboot, nor the agent from what it noted.
func TestScratchContainerIsNotStartedAgain(t *testing.T) {
	for scratch, want := range map[string]int{"": 1, "true": 0} {
		engine, intents := newFakeEngine(), &notedIntents{}
		container := docker.Container{ID: "c1", Name: "/sk-test"}
		container.Config.Labels = map[string]string{docker.ManagedLabel: "true", ScratchLabel: scratch}
		engine.containers = append(engine.containers, container)
		plan, err := startContainer(engine, intents, nil, &agentv1.StartContainer{ContainerId: "sk-test"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := plan.Steps[0].Apply(context.Background()); err != nil || len(engine.started) != 1 || len(intents.set) != want {
			t.Errorf("scratch %q: %v, started %v, noted %v", scratch, err, engine.started, intents.set)
		}
	}
}
