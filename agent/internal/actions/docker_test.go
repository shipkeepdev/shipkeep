package actions

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const digest = "sha256:" + "ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12"

type fakeEngine struct {
	mu       sync.Mutex
	networks map[string]docker.Network
	// createdNetworks counts the networks CreateNetwork made; removedNetworks names the ones
	// RemoveNetwork removed, and summaries are the managed containers ManagedContainers lists.
	createdNetworks int
	listedNetworks  int
	removedNetworks []string
	summaries       []docker.ContainerSummary
	volumes         map[string]docker.Volume
	images          map[string]docker.Image
	pulls           []string
	removed         []string

	containers        []docker.Container
	created           []docker.ContainerConfig
	started, stopped  []string
	removedContainers []string
	exitCode          int
	hang              bool
	auth              *docker.Auth
	// removeVolumeErr makes every removal of a volume fail with this error.
	removeVolumeErr error
	// pullErr makes every pull fail with this error.
	pullErr error
	// usedImages are the ids of the images a container uses; removedImages names those removed, and
	// removeImageErr makes every removal of one fail with this error.
	usedImages     map[string]bool
	removedImages  []string
	removeImageErr error
	// proxies are what the daemon reports; the egress proxy by default (ADR 0023).
	proxies    docker.Proxies
	proxiesErr error
	// cgroupDriver is what the daemon reports; empty, as a daemon that does not say.
	cgroupDriver    string
	cgroupDriverErr error

	// output is what a container printed, which FollowLogs sends from since on.
	output []docker.LogLine
	// followErr makes FollowLogs fail at once; followHang keeps the output open after the lines
	// until the follower is cancelled; attachLate lets the follower attach only once the task
	// has exited.
	followErr  error
	followHang bool
	attachLate bool
	exited     chan struct{}
	exitOnce   sync.Once
	// following counts the followers that have not returned; since is what each asked from;
	// removedFollowed counts the containers removed while a follower still read them.
	following       int
	since           []time.Time
	removedFollowed int
}

func newFakeEngine() *fakeEngine {
	return &fakeEngine{
		networks: map[string]docker.Network{}, volumes: map[string]docker.Volume{}, images: map[string]docker.Image{},
		proxies: docker.Proxies{HTTP: EgressProxy, HTTPS: EgressProxy},
		exited:  make(chan struct{}),
	}
}

func (f *fakeEngine) FollowLogs(ctx context.Context, _ string, since time.Time, emit func(docker.LogLine) error) error {
	f.mu.Lock()
	f.following++
	f.since = append(f.since, since)
	output, failure, hang, late := slices.Clone(f.output), f.followErr, f.followHang, f.attachLate
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.following--
		f.mu.Unlock()
	}()
	if failure != nil {
		return failure
	}
	if late {
		select {
		case <-f.exited:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	for _, line := range output {
		if line.Time.Before(since) {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := emit(line); err != nil {
			return err
		}
	}
	if hang {
		<-ctx.Done()
		return ctx.Err()
	}
	return nil
}

func (f *fakeEngine) Proxies(context.Context) (docker.Proxies, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.proxies, f.proxiesErr
}

func (f *fakeEngine) CgroupDriver(context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cgroupDriver, f.cgroupDriverErr
}

func (f *fakeEngine) NetworkByName(_ context.Context, name string) (docker.Network, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if network, ok := f.networks[name]; ok {
		return network, nil
	}
	return docker.Network{}, docker.ErrNotFound
}

func (f *fakeEngine) ManagedNetworks(context.Context) ([]docker.Network, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listedNetworks++
	var networks []docker.Network
	for _, network := range f.networks {
		if network.Labels[docker.ManagedLabel] == "true" {
			networks = append(networks, network)
		}
	}
	return networks, nil
}

func (f *fakeEngine) RemoveNetwork(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for name, network := range f.networks {
		if network.ID == id {
			delete(f.networks, name)
			f.removedNetworks = append(f.removedNetworks, name)
			return nil
		}
	}
	return docker.ErrNotFound
}

func (f *fakeEngine) ManagedContainers(context.Context) ([]docker.ContainerSummary, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.summaries, nil
}

func (f *fakeEngine) CreateNetwork(_ context.Context, spec docker.NetworkSpec) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	network := docker.Network{ID: "net" + spec.Name, Name: spec.Name, Labels: spec.Labels, Internal: spec.Internal}
	if spec.Subnet.IsValid() {
		network.Options = map[string]string{docker.GatewayModeIPv4: "routed"}
		network.IPAM.Config = []docker.IPAMConfig{{Subnet: spec.Subnet.String(), Gateway: spec.Gateway.String()}}
	}
	f.networks[spec.Name] = network
	f.createdNetworks++
	return "net" + spec.Name, nil
}

func (f *fakeEngine) Volume(_ context.Context, name string) (docker.Volume, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if volume, ok := f.volumes[name]; ok {
		return volume, nil
	}
	return docker.Volume{}, docker.ErrNotFound
}

func (f *fakeEngine) CreateVolume(_ context.Context, name string, labels map[string]string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.volumes[name] = docker.Volume{Name: name, Labels: labels}
	return nil
}

func (f *fakeEngine) RemoveVolume(_ context.Context, name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.removeVolumeErr != nil {
		return f.removeVolumeErr
	}
	delete(f.volumes, name)
	f.removed = append(f.removed, name)
	return nil
}

func (f *fakeEngine) Container(_ context.Context, ref string) (docker.Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, container := range f.containers {
		if container.ID == ref || container.Name == "/"+ref {
			return container, nil
		}
	}
	return docker.Container{}, docker.ErrNotFound
}

func (f *fakeEngine) CreateContainer(_ context.Context, name string, config docker.ContainerConfig) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	container := docker.Container{ID: "c" + name, Name: "/" + name}
	container.Config.Labels = config.Labels
	container.Config.Env = config.Env
	f.containers = append(f.containers, container)
	f.created = append(f.created, config)
	return container.ID, nil
}

func (f *fakeEngine) StartContainer(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.started = append(f.started, id)
	return nil
}

func (f *fakeEngine) StopContainer(_ context.Context, id string, _ int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stopped = append(f.stopped, id)
	return nil
}

func (f *fakeEngine) RemoveContainer(_ context.Context, id string, volumes bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.containers = slices.DeleteFunc(f.containers, func(c docker.Container) bool { return c.ID == id })
	if f.following > 0 {
		f.removedFollowed++
	}
	f.removedContainers = append(f.removedContainers, fmt.Sprintf("%s:%t", id, volumes))
	return nil
}

func (f *fakeEngine) WaitContainer(ctx context.Context, _ string) (int, error) {
	if f.exited != nil {
		defer f.exitOnce.Do(func() { close(f.exited) })
	}
	if f.hang {
		<-ctx.Done()
		return 0, ctx.Err()
	}
	return f.exitCode, nil
}

func (f *fakeEngine) Image(_ context.Context, ref string) (docker.Image, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if image, ok := f.images[ref]; ok {
		return image, nil
	}
	return docker.Image{}, docker.ErrNotFound
}

func (f *fakeEngine) PullImage(_ context.Context, repository, digest string, auth *docker.Auth) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	ref := repository + "@" + digest
	f.pulls = append(f.pulls, ref)
	f.auth = auth
	if f.pullErr != nil {
		return f.pullErr
	}
	f.images[ref] = docker.Image{ID: "img", RepoDigests: []string{ref}}
	return nil
}

func (f *fakeEngine) ImageUsed(_ context.Context, id string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.usedImages[id], nil
}

func (f *fakeEngine) RemoveImage(_ context.Context, ref string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.removeImageErr != nil {
		return f.removeImageErr
	}
	delete(f.images, ref)
	f.removedImages = append(f.removedImages, ref)
	return nil
}

func run(t *testing.T, engine Engine, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	return runPrivate(t, engine, req, &fakeNetwork{})
}

// runPrivate runs req with private as the node's private network (ADR 0034), nil for none.
func runPrivate(t *testing.T, engine Engine, req *agentv1.ActionRequest, private PrivateNetwork) *agentv1.ActionUpdate {
	t.Helper()
	var options []Option
	if private != nil {
		options = append(options, WithPrivateNetwork(private))
	}
	d := &Dispatcher{Journal: open(t), Handlers: DockerHandlers(engine, confirmer{}, nil, options...), Epoch: func() uint64 { return 3 }}
	req.ActionId = testID
	req.IdempotencyKey = "test:key"
	req.LeaseEpoch = 3
	req.DeadlineUnixMs = time.Now().Add(time.Minute).UnixMilli()
	out := &recorder{}
	d.Handle(context.Background(), req, out.send)
	return out.last(t)
}

func succeeded(update *agentv1.ActionUpdate) bool {
	return update.GetState() == agentv1.OperationState_OPERATION_STATE_SUCCEEDED
}

func TestEnsureNetworkCreatesOnceAndRefusesForeignNetworks(t *testing.T) {
	engine := newFakeEngine()
	update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: "sk-app-prod"}}})
	if !succeeded(update) || engine.networks["sk-app-prod"].Labels[docker.ManagedLabel] != "true" {
		t.Fatalf("network not created as managed: %v", update)
	}
	// An internal network is created internal, and never confused with one that is not.
	ensure := func(name string, internal bool) *agentv1.ActionUpdate {
		return run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: name, Internal: internal}}})
	}
	if update := ensure("sk-app-isolated", true); !succeeded(update) || !engine.networks["sk-app-isolated"].Internal {
		t.Fatalf("internal network not created internal: %v", update)
	}
	if !succeeded(ensure("sk-app-isolated", true)) || succeeded(ensure("sk-app-isolated", false)) || succeeded(ensure("sk-app-prod", true)) {
		t.Fatal("an existing network taken whatever its internal flag")
	}
	engine.networks["sk-foreign"] = docker.Network{ID: "x", Name: "sk-foreign"}
	if succeeded(run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: "sk-foreign"}}})) {
		t.Fatal("adopted a network Shipkeep does not manage")
	}
}

// ADR 0034: a routed network takes the given /27 with its first host address as gateway, is ensured
// again without a second creation, and is never confused with a network of another subnet or mode.
func TestEnsureNetworkCreatesARoutedNetworkOnce(t *testing.T) {
	engine := newFakeEngine()
	ensure := func(name, subnet string) *agentv1.ActionUpdate {
		return run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: name, Subnet: subnet}}})
	}
	if update := ensure("sk-env-prod", "10.216.8.0/27"); !succeeded(update) {
		t.Fatalf("routed network refused: %v", update)
	}
	network := engine.networks["sk-env-prod"]
	if network.Options[docker.GatewayModeIPv4] != "routed" || len(network.IPAM.Config) != 1 ||
		network.IPAM.Config[0] != (docker.IPAMConfig{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}) {
		t.Fatalf("network = %+v", network)
	}
	if update := ensure("sk-env-prod", "10.216.8.0/27"); !succeeded(update) || engine.createdNetworks != 1 {
		t.Fatalf("ensuring again: %v, %d creations", update, engine.createdNetworks)
	}
	other := func(subnet, gateway string, options map[string]string) docker.Network {
		network := docker.Network{ID: "o", Name: "sk-env-other", Labels: map[string]string{docker.ManagedLabel: "true"}, Options: options}
		if subnet != "" {
			network.IPAM.Config = []docker.IPAMConfig{{Subnet: subnet, Gateway: gateway}}
		}
		return network
	}
	routed := map[string]string{docker.GatewayModeIPv4: "routed"}
	internal := func(network docker.Network) docker.Network {
		network.Internal = true
		return network
	}
	for name, existing := range map[string]docker.Network{
		"plain, its subnet Docker's":       other("", "", nil),
		"on the same subnet, not routed":   other("10.216.8.0/27", "10.216.8.1", nil),
		"on the same subnet, in NAT mode":  other("10.216.8.0/27", "10.216.8.1", map[string]string{docker.GatewayModeIPv4: "nat"}),
		"on the same subnet, another gate": other("10.216.8.0/27", "10.216.8.30", routed),
		"on the same subnet, internal":     internal(other("10.216.8.0/27", "10.216.8.1", routed)),
	} {
		engine.networks["sk-env-other"] = existing
		if succeeded(ensure("sk-env-other", "10.216.8.0/27")) {
			t.Fatalf("took a managed network %s for a routed 10.216.8.0/27", name)
		}
	}
	// Nor is a routed network taken for a plain one of the same name.
	if succeeded(ensure("sk-env-prod", "")) {
		t.Fatal("took a routed network for a plain one")
	}
	// A network whose subnet Docker chooses is still ensured as before.
	if update := ensure("sk-env-plain", ""); !succeeded(update) || engine.networks["sk-env-plain"].IPAM.Config != nil {
		t.Fatalf("plain network: %v", update)
	}
}

// ADR 0034: a routed network needs a private network that serves it, whose DNS is woken once the
// network exists; without one, or while it is not ready, nothing is created.
func TestEnsureNetworkWaitsForAReadyPrivateNetwork(t *testing.T) {
	routed := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: "sk-env-prod", Subnet: "10.216.8.0/27"}}}
	engine := newFakeEngine()
	if succeeded(runPrivate(t, engine, routed, nil)) || engine.createdNetworks != 0 {
		t.Fatal("a routed network on a node without a private network")
	}
	waiting := &fakeNetwork{notReady: errors.New("the set does not name this subnet")}
	if succeeded(runPrivate(t, engine, routed, waiting)) || engine.createdNetworks != 0 || waiting.created != 0 {
		t.Fatal("a routed network before the private network was ready")
	}
	ready := &fakeNetwork{}
	if !succeeded(runPrivate(t, engine, routed, ready)) || engine.createdNetworks != 1 || ready.created != 1 {
		t.Fatalf("a ready private network: %d created, DNS woken %d times", engine.createdNetworks, ready.created)
	}
	if !slices.Equal(ready.asked, []string{"sk-env-prod 10.216.8.0/27"}) {
		t.Fatalf("Ready asked about %q", ready.asked)
	}
	// A retry that finds the network its first attempt created wakes the DNS too.
	if !succeeded(runPrivate(t, engine, routed, ready)) || engine.createdNetworks != 1 || ready.created != 2 {
		t.Fatalf("ensured again: %d created, DNS woken %d times", engine.createdNetworks, ready.created)
	}
	// A network that exists is confirmed only while the private network can serve it.
	stopped := &fakeNetwork{notReady: errors.New("the set no longer names this subnet")}
	if succeeded(runPrivate(t, engine, routed, stopped)) || stopped.created != 0 {
		t.Fatal("an existing routed network confirmed while the private network cannot serve it")
	}
	// A subnet a network of the server overlaps never becomes a bridge, while a network that
	// exists already holds its subnet and is confirmed.
	taken := &fakeNetwork{taken: errors.New("a network of the server overlaps this subnet")}
	other := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: "sk-env-staging", Subnet: "10.216.8.32/27"}}}
	if succeeded(runPrivate(t, engine, other, taken)) || engine.createdNetworks != 1 {
		t.Fatal("a routed network created on a subnet a network of the server overlaps")
	}
	if !succeeded(runPrivate(t, engine, routed, taken)) || taken.created != 1 {
		t.Fatal("an existing routed network refused for the subnet it holds")
	}
	// A plain network needs none.
	plain := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: "sk-plain"}}}
	if !succeeded(runPrivate(t, engine, plain, nil)) {
		t.Fatal("a plain network needed a private network")
	}
}

// ADR 0034: the subnet is a private IPv4 /27 in canonical text, and nothing else, on a network
// that is not internal.
func TestEnsureNetworkRefusesMaliciousSubnets(t *testing.T) {
	if _, err := ensureNetwork(newFakeEngine(), &agentv1.EnsureNetwork{Name: "sk-env-prod", Subnet: "10.216.8.0/27", Internal: true}, &fakeNetwork{}); err == nil {
		t.Error("accepted an internal routed network")
	}
	for _, subnet := range []string{
		"10.216.8.0/26", "10.216.8.0/28", "10.216.8.0", // another size, or none
		"10.216.8.1/27", "10.216.8.16/27", // not aligned
		"010.216.8.0/27", "10.216.08.0/27", "10.216.8.0/027", " 10.216.8.0/27", "10.216.8.0/27\n", // not canonical
		"8.8.8.0/27", "100.64.0.0/27", "127.0.0.0/27", "169.254.0.0/27", "0.0.0.0/27", // not private
		"fd00::/27", "::ffff:10.216.8.0/123", "::ffff:10.0.0.0/27", // not IPv4, the last one short enough to be parsed
		"10.216.8.0/27;rm", "10.216.8.0/27\x00", strings.Repeat("1", 4096), "../../etc/27",
	} {
		if _, err := ensureNetwork(newFakeEngine(), &agentv1.EnsureNetwork{Name: "sk-env-prod", Subnet: subnet}, &fakeNetwork{}); err == nil {
			t.Errorf("accepted subnet %q", subnet)
		}
	}
}

func TestPullImageRequiresDigestsAndScopedCredentials(t *testing.T) {
	engine := newFakeEngine()
	ref := "registry.internal:5000/acme/api@" + digest
	credentials := &agentv1.RegistryCredentials{Server: "registry.internal:5000", Username: "deploy", Password: "short-lived", ExpiresAt: timestamppb.New(time.Now().Add(time.Minute))}
	update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref, RegistryCredentials: credentials}}})
	if !succeeded(update) || update.GetResult().GetImageDigest() != digest || engine.auth == nil || engine.auth.Password.Expose() != "short-lived" {
		t.Fatalf("pull failed: %v", update)
	}
	if again := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref}}}); !succeeded(again) || len(engine.pulls) != 1 {
		t.Fatal("present image was pulled again")
	}
}

// Docker reads the first path component as a registry only when it holds a dot or a port, or is
// localhost. Every other reference lives on Docker Hub, whose credentials are named docker.io.
func TestPullImageSendsDockerHubCredentialsToDockerHubOnly(t *testing.T) {
	hub := func() *agentv1.RegistryCredentials {
		return &agentv1.RegistryCredentials{Server: "docker.io", Username: "deploy", Password: "short-lived", ExpiresAt: timestamppb.New(time.Now().Add(time.Minute))}
	}
	for _, ref := range []string{"nginx@" + digest, "acme/api@" + digest, "acme/team/api@" + digest, "docker.io/acme/api@" + digest} {
		engine := newFakeEngine()
		update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref, RegistryCredentials: hub()}}})
		if !succeeded(update) || engine.auth == nil || engine.auth.Server != "docker.io" || engine.auth.Password.Expose() != "short-lived" {
			t.Fatalf("%s: Docker Hub credentials not used: %v", ref, update)
		}
	}
	// Docker Hub written by its API host is a registry named by a host: its credentials carry that
	// name, which is what the control plane sends for such a reference.
	apiHost := &agentv1.RegistryCredentials{Server: "registry-1.docker.io", Username: "deploy", Password: "short-lived", ExpiresAt: timestamppb.New(time.Now().Add(time.Minute))}
	engine := newFakeEngine()
	if update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry-1.docker.io/acme/api@" + digest, RegistryCredentials: apiHost}}}); !succeeded(update) || engine.auth == nil || engine.auth.Server != "registry-1.docker.io" {
		t.Fatalf("credentials named after the API host not used: %v", update)
	}
	for _, ref := range []string{"ghcr.io/acme/api@" + digest, "localhost/api@" + digest, "registry:5000/api@" + digest, "docker.io.example.com/acme/api@" + digest, "index.docker.io/acme/api@" + digest, "registry-1.docker.io/acme/api@" + digest} {
		engine := newFakeEngine()
		update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref, RegistryCredentials: hub()}}})
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_FAILED || update.GetError() != errInvalid || len(engine.pulls) != 0 {
			t.Fatalf("%s: Docker Hub credentials reached another registry: %v", ref, update)
		}
	}
}

// causedError is a step error that names its cause, as *docker.PullError does.
type causedError struct{ cause string }

func (e causedError) Error() string {
	return "daemon said: https://deploy:sk_test_fake_registry_password@registry.example.com refused"
}
func (e causedError) Cause() string { return e.cause }

// A failed pull tells the control plane why with one of a few fixed texts. Nothing else about
// the failure leaves the server: not the error's text, and not a cause the agent does not list.
func TestFailedPullReportsItsCauseAsAFixedText(t *testing.T) {
	texts := map[string]string{
		docker.CauseRegistryDenied:      "registry refused the pull",
		docker.CauseImageNotFound:       "image not found in the registry",
		docker.CauseRegistryUnreachable: "registry unreachable from the server",
		docker.CauseRegistryUntrusted:   "registry certificate not trusted by the server",
		docker.CauseRegistryRateLimited: "registry pull limit reached",
		docker.CauseRegistryUnavailable: "registry answered with a server error",
		docker.CauseDiskFull:            "no space left on the server",
		// Not a cause this agent lists, or not a code at all: the generic text.
		"made_up_cause":                  errFailed,
		"":                               errFailed,
		"registry refused the pull":      errFailed,
		"sk_test_fake_registry_password": errFailed,
		strings.Repeat("a", 200):         errFailed,
	}
	for cause, text := range texts {
		engine := newFakeEngine()
		engine.pullErr = fmt.Errorf("pull image: %w", causedError{cause: cause})
		update := run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry.example.com/acme/api@" + digest}}})
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != text {
			t.Fatalf("cause %.40q: state %v, error %q, want %q", cause, update.GetState(), update.GetError(), text)
		}
		if update.GetResult() != nil {
			t.Fatalf("cause %.40q: a failed pull carries a result", cause)
		}
	}
}

// A pull runs only while the daemon goes through the egress proxy (ADR 0023).
func TestPullRequiresTheEgressProxy(t *testing.T) {
	pull := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry.example.com/acme/api@" + digest}}}
	for name, proxies := range map[string]docker.Proxies{
		"no proxy":                {},
		"another proxy":           {HTTP: "http://10.0.0.5:3128", HTTPS: "http://10.0.0.5:3128"},
		"https only":              {HTTPS: EgressProxy},
		"http only":               {HTTP: EgressProxy},
		"no-proxy for everything": {HTTP: EgressProxy, HTTPS: EgressProxy, No: "*"},
		"no-proxy for a registry": {HTTP: EgressProxy, HTTPS: EgressProxy, No: "registry.example.com"},
		"a different port":        {HTTP: "http://127.0.0.1:7481", HTTPS: "http://127.0.0.1:7481"},
		"localhost instead of IP": {HTTP: "http://localhost:7480", HTTPS: "http://localhost:7480"},
		"user in the proxy URL":   {HTTP: "http://u@127.0.0.1:7480", HTTPS: "http://u@127.0.0.1:7480"},
	} {
		engine := newFakeEngine()
		engine.proxies = proxies
		update := run(t, engine, pull)
		if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the server's Docker does not go through its egress proxy" {
			t.Errorf("%s: state %v, error %q", name, update.GetState(), update.GetError())
		}
		if len(engine.pulls) != 0 {
			t.Errorf("%s: pulled anyway", name)
		}
	}
	// A daemon that does not say is not trusted either.
	engine := newFakeEngine()
	engine.proxiesErr = errors.New("daemon unavailable")
	if update := run(t, engine, pull); succeeded(update) || len(engine.pulls) != 0 || update.GetError() != errFailed {
		t.Fatalf("unknown settings: %v, pulls %v", update, engine.pulls)
	}
	// The egress proxy: the pull runs.
	engine = newFakeEngine()
	if update := run(t, engine, pull); !succeeded(update) || len(engine.pulls) != 1 {
		t.Fatalf("guarded pull: %v", update)
	}
	// An image already on the server needs no pull, so no check.
	engine.proxies = docker.Proxies{}
	if update := run(t, engine, pull); !succeeded(update) || len(engine.pulls) != 1 {
		t.Fatalf("present image: %v", update)
	}
}

// Only an agent started with --dev pulls without the proxy.
func TestPullWithoutEgressCheckInDevelopment(t *testing.T) {
	engine := newFakeEngine()
	engine.proxies = docker.Proxies{}
	d := &Dispatcher{Journal: open(t), Handlers: DockerHandlers(engine, nil, nil, WithoutEgressCheck()), Epoch: func() uint64 { return 3 }}
	out := &recorder{}
	d.Handle(context.Background(), &agentv1.ActionRequest{ActionId: testID, IdempotencyKey: "pull", LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry.example.com/acme/api@" + digest}}}, out.send)
	if update := out.last(t); !succeeded(update) || len(engine.pulls) != 1 {
		t.Fatalf("dev pull: %v", update)
	}
}

func TestDockerHandlersRejectMaliciousInput(t *testing.T) {
	expired := &agentv1.RegistryCredentials{Server: "registry.internal", Username: "u", Password: "p", ExpiresAt: timestamppb.New(time.Now().Add(-time.Minute))}
	foreign := &agentv1.RegistryCredentials{Server: "evil.example.com", Username: "u", Password: "p", ExpiresAt: timestamppb.New(time.Now().Add(time.Minute))}
	cases := map[string]*agentv1.ActionRequest{}
	for _, name := range []string{"", "app", "sk-", "sk-../../etc", "sk-APP", "sk-app;rm -rf /", "sk-" + strings.Repeat("a", 61), "host", "bridge", "sk-app\n"} {
		cases["network "+name] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureNetwork{EnsureNetwork: &agentv1.EnsureNetwork{Name: name}}}
		cases["volume "+name] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: name}}}
	}
	for _, ref := range []string{"nginx", "nginx:latest", "nginx:1.27", "NGINX@" + digest, "nginx@sha256:short", "../nginx@" + digest, "nginx@" + digest + " --privileged", strings.Repeat("a/", 300) + "x@" + digest} {
		cases["image "+ref] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref}}}
	}
	cases["expired credentials"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry.internal/app@" + digest, RegistryCredentials: expired}}}
	cases["credentials for another registry"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "registry.internal/app@" + digest, RegistryCredentials: foreign}}}
	cases["credentials for docker hub"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "app@" + digest, RegistryCredentials: foreign}}}
	// A Docker Hub namespace is not a registry: credentials named after it would go to Docker Hub.
	for _, server := range []string{"acme", "registry-1.docker.io", "index.docker.io", "docker.io:443", "DOCKER.IO", "docker.io/", " docker.io", ""} {
		namespace := &agentv1.RegistryCredentials{Server: server, Username: "u", Password: "p", ExpiresAt: timestamppb.New(time.Now().Add(time.Minute))}
		cases["docker hub image with credentials for "+server] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: "acme/app@" + digest, RegistryCredentials: namespace}}}
	}
	for name, token := range map[string]string{"garbage": "not-a-token", "bad shape": "a.b.c"} {
		cases["remove volume token "+name] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: "sk-data", ConfirmationToken: token}}}
	}
	cases["remove volume traversal"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: "sk-../etc", ConfirmationToken: wellformed}}}
	cases["reserved label"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: "sk-data", Labels: map[string]string{"sk.managed": "false"}}}}
	cases["control character label"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: "sk-data", Labels: map[string]string{"team": "a\x00b"}}}}
	many := map[string]string{}
	for i := range 17 {
		many[string(rune('a'+i))] = "x"
	}
	cases["too many labels"] = &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: "sk-data", Labels: many}}}
	for name, req := range cases {
		t.Run(name, func(t *testing.T) {
			engine := newFakeEngine()
			update := run(t, engine, req)
			if update.GetState() != agentv1.OperationState_OPERATION_STATE_FAILED || update.GetError() != errInvalid {
				t.Fatalf("accepted malicious input: %v", update)
			}
			if len(engine.networks)+len(engine.volumes)+len(engine.pulls)+len(engine.removed) != 0 {
				t.Fatal("rejected input reached the daemon")
			}
		})
	}
}

func TestEnsureVolumeKeepsDataAndLabelsItsOwn(t *testing.T) {
	engine := newFakeEngine()
	req := &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: "sk-data", Labels: map[string]string{"app": "api"}}}}
	if !succeeded(run(t, engine, req)) {
		t.Fatal("volume not created")
	}
	if labels := engine.volumes["sk-data"].Labels; labels["app"] != "api" || labels[docker.ManagedLabel] != "true" {
		t.Fatalf("labels: %v", labels)
	}
	engine.volumes["sk-other"] = docker.Volume{Name: "sk-other"}
	if succeeded(run(t, engine, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: "sk-other"}}})) {
		t.Fatal("adopted an unmanaged volume")
	}
}

// The control plane asks for a volume it knows the server made: one that is gone took its data
// with it, and an empty one in its place would look like a good start (ADR 0038, section 1).
func TestEnsureVolumeThatMustExistMakesNothing(t *testing.T) {
	ensure := func(name string) *agentv1.ActionRequest {
		return &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: name, MustExist: true}}}
	}
	engine := newFakeEngine()
	update := run(t, engine, ensure("sk-data"))
	if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the volume is not on the server any more" {
		t.Fatalf("state %v, error %q", update.GetState(), update.GetError())
	}
	if len(engine.volumes) != 0 {
		t.Fatalf("made a volume: %v", engine.volumes)
	}
	engine.volumes["sk-data"] = docker.Volume{Name: "sk-data", Labels: map[string]string{docker.ManagedLabel: "true"}}
	if !succeeded(run(t, engine, ensure("sk-data"))) {
		t.Fatal("refused the volume that is there")
	}
	// Not ours is not the same as gone, and an error of Docker says nothing of the data.
	engine.volumes["sk-other"] = docker.Volume{Name: "sk-other"}
	if update := run(t, engine, ensure("sk-other")); succeeded(update) || update.GetError() != errFailed {
		t.Fatalf("unmanaged volume: %v, %q", update.GetState(), update.GetError())
	}
	for _, name := range []string{"", "data", "../etc", "sk-a/../../b", "sk-a\x00b", "sk-" + strings.Repeat("a", 61)} {
		if _, err := ensureVolume(engine, &agentv1.EnsureVolume{Name: name, MustExist: true}); !errors.Is(err, errInput) {
			t.Fatalf("%q accepted: %v", name, err)
		}
	}
}

func FuzzResourceAndImageValidation(f *testing.F) {
	for _, seed := range []string{"sk-app", "sk-../x", "registry/app@" + digest, "app:latest", "\x00", strings.Repeat("sk-", 40)} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, value string) {
		if _, err := ensureNetwork(newFakeEngine(), &agentv1.EnsureNetwork{Name: value}, nil); err == nil &&
			(!strings.HasPrefix(value, "sk-") || len(value) > 63 || strings.ContainsAny(value, "/.\\ \n\x00;")) {
			t.Fatalf("accepted network name %q", value)
		}
		if _, err := pullImage(newFakeEngine(), &agentv1.PullImage{ImageRef: value}, true); err == nil &&
			(!strings.Contains(value, "@sha256:") || strings.ContainsAny(value, " \n\x00;\\") || strings.Contains(value, "..")) {
			t.Fatalf("accepted image reference %q", value)
		}
	})
}

// wellformed has the exact SPEC 3.6 shape; confirmer decides acceptance in these tests.
const wellformed = "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJqdGkiOiIwMTlkMDAwMC0wMDAwLTcwMDAtODAwMC0wMDAwMDAwMDAwZTEiLCJvcmciOiIwMTlkMDAwMC0wMDAwLTcwMDAtODAwMC0wMDAwMDAwMDAwZTIiLCJhY3Rpb24iOiJ2b2x1bWUucmVtb3ZlIiwidGFyZ2V0Ijoic2stZGF0YSIsInN1YiI6IjAxOWQwMDAwLTAwMDAtNzAwMC04MDAwLTAwMDAwMDAwMDBlMyIsImlhdCI6MTc5Mzg4MDAwMCwiZXhwIjoxNzkzODgwMzAwfQ.UxepazWNLS8BkoQIdIOvf2ol7SO3x8yHnDG8Xkk9PElGRM7LHYCroY8z45b1d-tn_ZpuhrdEgeTWCnoKvcDTAg" // gitleaks:allow (test token, fixed public test key)

type confirmer struct{ reject bool }

func (c confirmer) Consume(_ context.Context, token, action, target string) error {
	if c.reject || token != wellformed || action != "volume.remove" || target != "sk-data" {
		return errors.New("rejected")
	}
	return nil
}

func TestRemoveVolumeNeedsConfirmationAndManagedVolume(t *testing.T) {
	remove := func(engine *fakeEngine, c Confirmer, name string) *agentv1.ActionUpdate {
		d := &Dispatcher{Journal: open(t), Handlers: DockerHandlers(engine, c, nil), Epoch: func() uint64 { return 3 }}
		out := &recorder{}
		d.Handle(context.Background(), &agentv1.ActionRequest{ActionId: testID, IdempotencyKey: "rm", LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
			Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: name, ConfirmationToken: wellformed}}}, out.send)
		return out.last(t)
	}
	engine := newFakeEngine()
	engine.volumes["sk-data"] = docker.Volume{Name: "sk-data", Labels: map[string]string{docker.ManagedLabel: "true"}}
	if succeeded(remove(engine, confirmer{reject: true}, "sk-data")) || len(engine.removed) != 0 {
		t.Fatal("removed without a valid confirmation")
	}
	if !succeeded(remove(engine, confirmer{}, "sk-data")) || len(engine.removed) != 1 {
		t.Fatal("confirmed removal failed")
	}
	// Already gone: what was asked is done.
	if !succeeded(remove(engine, confirmer{}, "sk-data")) {
		t.Fatal("a volume that is gone failed its removal")
	}
	// A container mounts it, one that copies it included: the daemon refuses, and the cause says so.
	used := newFakeEngine()
	used.volumes["sk-data"] = docker.Volume{Name: "sk-data", Labels: map[string]string{docker.ManagedLabel: "true"}}
	for err, text := range map[error]string{
		fmt.Errorf("docker DELETE: %w", docker.ErrConflict):     "a container on the server still uses the volume",
		errors.New("docker DELETE: status 500 /var/lib/docker"): errFailed,
	} {
		used.removeVolumeErr = err
		if update := remove(used, confirmer{}, "sk-data"); succeeded(update) || update.GetError() != text {
			t.Fatalf("%v: %v, %q", err, update.GetState(), update.GetError())
		}
	}
	foreign := newFakeEngine()
	foreign.volumes["sk-data"] = docker.Volume{Name: "sk-data"}
	if succeeded(remove(foreign, confirmer{}, "sk-data")) || len(foreign.removed) != 0 {
		t.Fatal("removed an unmanaged volume")
	}
}

// ADR 0034: an environment that left a server and comes back gets another /27, while its bridge
// may still hold the old one under the same name. That bridge, and one of another environment
// that still holds the subnet, give way when the set no longer names them and nothing uses them.
func TestEnsureNetworkReplacesAStaleRoutedBridge(t *testing.T) {
	managed := map[string]string{docker.ManagedLabel: "true"}
	bridge := func(id, name, subnet string) docker.Network {
		network := docker.Network{ID: id, Name: name, Labels: managed, Options: map[string]string{docker.GatewayModeIPv4: "routed"}}
		prefix := netip.MustParsePrefix(subnet)
		network.IPAM.Config = []docker.IPAMConfig{{Subnet: subnet, Gateway: prefix.Addr().Next().String()}}
		return network
	}
	attached := func(networks ...string) docker.ContainerSummary {
		var summary docker.ContainerSummary
		summary.NetworkSettings.Networks = map[string]struct{}{}
		for _, network := range networks {
			summary.NetworkSettings.Networks[network] = struct{}{}
		}
		return summary
	}
	ensure := func(engine Engine, private PrivateNetwork, name, subnet string) error {
		plan, err := ensureNetwork(engine, &agentv1.EnsureNetwork{Name: name, Subnet: subnet}, private)
		if err != nil {
			return err
		}
		_, err = plan.Steps[0].Apply(context.Background())
		return err
	}

	// Same name, the /27 it held before: removed, then created on the new one.
	engine := newFakeEngine()
	engine.networks["sk-env-prod-routed"] = bridge("old", "sk-env-prod-routed", "10.216.8.32/27")
	engine.summaries = []docker.ContainerSummary{attached("sk-env-other-routed")}
	if err := ensure(engine, &fakeNetwork{}, "sk-env-prod-routed", "10.216.8.0/27"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(engine.removedNetworks, []string{"sk-env-prod-routed"}) || engine.createdNetworks != 1 ||
		!engine.networks["sk-env-prod-routed"].Routed(netip.MustParsePrefix("10.216.8.0/27"), netip.MustParseAddr("10.216.8.1")) {
		t.Fatalf("removed %v, created %d, network %+v", engine.removedNetworks, engine.createdNetworks, engine.networks["sk-env-prod-routed"])
	}

	// Another environment's old bridge still holds the subnet: Free sees it, it is removed, and
	// Free then finds the subnet free.
	engine = newFakeEngine()
	engine.networks["sk-env-gone-routed"] = bridge("gone", "sk-env-gone-routed", "10.216.8.0/27")
	if err := ensure(engine, overlapping{&fakeNetwork{}, engine}, "sk-env-prod-routed", "10.216.8.0/27"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(engine.removedNetworks, []string{"sk-env-gone-routed"}) || engine.createdNetworks != 1 {
		t.Fatalf("removed %v, created %d", engine.removedNetworks, engine.createdNetworks)
	}

	// The stale bridge goes, but a network Shipkeep does not manage still overlaps: refused.
	engine = newFakeEngine()
	engine.networks["sk-env-gone-routed"] = bridge("gone", "sk-env-gone-routed", "10.216.8.0/27")
	foreign := bridge("vpn", "vpn", "10.216.8.0/26")
	foreign.Labels = nil
	engine.networks["vpn"] = foreign
	if err := ensure(engine, overlapping{&fakeNetwork{}, engine}, "sk-env-prod-routed", "10.216.8.0/27"); err == nil || engine.createdNetworks != 0 ||
		!slices.Equal(engine.removedNetworks, []string{"sk-env-gone-routed"}) {
		t.Fatalf("%v, removed %v, created %d", err, engine.removedNetworks, engine.createdNetworks)
	}

	// A free subnet lists nothing: a daemon with many networks never slows or blocks it.
	engine = newFakeEngine()
	if err := ensure(engine, overlapping{&fakeNetwork{}, engine}, "sk-env-prod-routed", "10.216.8.0/27"); err != nil || engine.listedNetworks != 0 {
		t.Fatalf("%v, listed %d times", err, engine.listedNetworks)
	}

	// Never removed: one a container uses, running or not; one the set still names; one Shipkeep
	// does not manage; a plain one; and nothing at all before the set names the new network.
	for name, setup := range map[string]func(*fakeEngine, *fakeNetwork){
		"attached to a container": func(e *fakeEngine, _ *fakeNetwork) {
			e.networks["sk-env-prod-routed"] = bridge("old", "sk-env-prod-routed", "10.216.8.32/27")
			e.summaries = []docker.ContainerSummary{attached("sk-env-prod-routed")}
		},
		"named by the set": func(e *fakeEngine, n *fakeNetwork) {
			e.networks["sk-env-prod-routed"] = bridge("old", "sk-env-prod-routed", "10.216.8.32/27")
			n.named = map[string]bool{"sk-env-prod-routed 10.216.8.32/27": true}
		},
		"not set yet": func(e *fakeEngine, n *fakeNetwork) {
			e.networks["sk-env-prod-routed"] = bridge("old", "sk-env-prod-routed", "10.216.8.32/27")
			n.notReady = errors.New("not in the set")
		},
	} {
		engine := newFakeEngine()
		private := &fakeNetwork{}
		setup(engine, private)
		if err := ensure(engine, private, "sk-env-prod-routed", "10.216.8.0/27"); err == nil || len(engine.removedNetworks) != 0 {
			t.Fatalf("%s: %v, removed %v", name, err, engine.removedNetworks)
		}
	}
	for name, network := range map[string]docker.Network{
		"not managed": {ID: "x", Name: "sk-env-gone-routed", Options: map[string]string{docker.GatewayModeIPv4: "routed"},
			IPAM: bridge("", "", "10.216.8.0/27").IPAM},
		"plain":            {ID: "y", Name: "sk-env-gone", Labels: managed, IPAM: bridge("", "", "10.216.8.0/27").IPAM},
		"named by the set": bridge("z", "sk-env-other-routed", "10.216.8.0/27"),
	} {
		engine := newFakeEngine()
		engine.networks[network.Name] = network
		private := &fakeNetwork{taken: errors.New("a network of the server overlaps this subnet")}
		if name == "named by the set" {
			private.named = map[string]bool{"sk-env-other-routed 10.216.8.0/27": true, "sk-env-prod-routed 10.216.8.0/27": true}
		}
		if err := ensure(engine, private, "sk-env-prod-routed", "10.216.8.0/27"); err == nil || len(engine.removedNetworks) != 0 {
			t.Fatalf("overlapping %s: %v, removed %v", name, err, engine.removedNetworks)
		}
	}
}

// removeStale never trusts the listing's label filter alone: a network Shipkeep does not manage,
// even routed and named by nothing, stays.
func TestRemoveStaleKeepsNetworksShipkeepDoesNotManage(t *testing.T) {
	engine := newFakeEngine()
	foreign := docker.Network{ID: "f", Name: "sk-env-gone-routed", Options: map[string]string{docker.GatewayModeIPv4: "routed"}}
	foreign.IPAM.Config = []docker.IPAMConfig{{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}}
	engine.networks[foreign.Name] = foreign
	removed, err := removeStale(context.Background(), engine, &fakeNetwork{}, []docker.Network{foreign})
	if err != nil || removed != 0 || len(engine.removedNetworks) != 0 {
		t.Fatalf("removed %d (%v): %v", removed, engine.removedNetworks, err)
	}
}

// failingNetworks is a daemon whose network listing, container listing or removal fails.
type failingNetworks struct {
	*fakeEngine
	list, containers, remove error
}

func (f failingNetworks) ManagedNetworks(ctx context.Context) ([]docker.Network, error) {
	if f.list != nil {
		return nil, f.list
	}
	return f.fakeEngine.ManagedNetworks(ctx)
}

func (f failingNetworks) ManagedContainers(ctx context.Context) ([]docker.ContainerSummary, error) {
	if f.containers != nil {
		return nil, f.containers
	}
	return f.fakeEngine.ManagedContainers(ctx)
}

func (f failingNetworks) RemoveNetwork(ctx context.Context, id string) error {
	if f.remove != nil {
		return f.remove
	}
	return f.fakeEngine.RemoveNetwork(ctx, id)
}

// A daemon that cannot list or remove fails the step, which the journal retries: no network is
// created over a bridge that may still hold the subnet.
func TestEnsureNetworkFailsWhenAStaleBridgeCannotBeChecked(t *testing.T) {
	failure := errors.New("daemon unavailable")
	for name, engine := range map[string]failingNetworks{
		"listing networks":   {list: failure},
		"listing containers": {containers: failure},
		"removing":           {remove: failure},
	} {
		engine.fakeEngine = newFakeEngine()
		stale := docker.Network{ID: "old", Name: "sk-env-gone-routed", Labels: map[string]string{docker.ManagedLabel: "true"}, Options: map[string]string{docker.GatewayModeIPv4: "routed"}}
		stale.IPAM.Config = []docker.IPAMConfig{{Subnet: "10.216.8.0/27", Gateway: "10.216.8.1"}}
		engine.networks[stale.Name] = stale
		plan, err := ensureNetwork(engine, &agentv1.EnsureNetwork{Name: "sk-env-prod-routed", Subnet: "10.216.8.0/27"}, overlapping{&fakeNetwork{}, engine.fakeEngine})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := plan.Steps[0].Apply(context.Background()); !errors.Is(err, failure) || engine.createdNetworks != 0 {
			t.Fatalf("%s: %v, %d created", name, err, engine.createdNetworks)
		}
	}
}

// overlapping is a private network whose Free sees the routed bridges of the fake daemon, as the
// kernel sees their addresses.
type overlapping struct {
	*fakeNetwork
	engine *fakeEngine
}

func (o overlapping) Free(_ context.Context, subnet netip.Prefix) error {
	o.engine.mu.Lock()
	defer o.engine.mu.Unlock()
	for _, network := range o.engine.networks {
		if held, ok := network.RoutedSubnet(); ok && held.Overlaps(subnet) {
			return errors.New("a network of the server overlaps this routed network's subnet")
		}
	}
	return nil
}
