package actions

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/shipkeepdev/shipkeep/agent/internal/confirm"
	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// Engine is the part of the Docker client the handlers use; tests substitute a fake daemon.
type Engine interface {
	NetworkByName(ctx context.Context, name string) (docker.Network, error)
	CreateNetwork(ctx context.Context, spec docker.NetworkSpec) (string, error)
	ManagedNetworks(ctx context.Context) ([]docker.Network, error)
	RemoveNetwork(ctx context.Context, id string) error
	ManagedContainers(ctx context.Context) ([]docker.ContainerSummary, error)
	Volume(ctx context.Context, name string) (docker.Volume, error)
	CreateVolume(ctx context.Context, name string, labels map[string]string) error
	RemoveVolume(ctx context.Context, name string) error
	Image(ctx context.Context, ref string) (docker.Image, error)
	PullImage(ctx context.Context, repository, digest string, auth *docker.Auth) error
	ImageUsed(ctx context.Context, id string) (bool, error)
	RemoveImage(ctx context.Context, ref string) error
	Proxies(ctx context.Context) (docker.Proxies, error)
	CgroupDriver(ctx context.Context) (string, error)
	Container(ctx context.Context, ref string) (docker.Container, error)
	CreateContainer(ctx context.Context, name string, config docker.ContainerConfig) (string, error)
	StartContainer(ctx context.Context, id string) error
	StopContainer(ctx context.Context, id string, timeout int) error
	RemoveContainer(ctx context.Context, id string, volumes bool) error
	WaitContainer(ctx context.Context, id string) (int, error)
	FollowLogs(ctx context.Context, ref string, since time.Time, emit func(docker.LogLine) error) error
}

var (
	// resourceName is the SPEC 3.3 grammar for networks and volumes.
	resourceName = regexp.MustCompile(`^sk-[a-z0-9-]{1,60}$`)
	// imageRef is a lowercase repository with optional registry host and port, pinned by digest.
	imageRef   = regexp.MustCompile(`^((?:[a-z0-9]+(?:[.-][a-z0-9]+)*)(?::[0-9]{1,5})?/)?([a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*)@(sha256:[a-f0-9]{64})$`)
	labelKey   = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)
	errInput   = errors.New("invalid action input")
	errForeign = errors.New("resource exists but is not managed by Shipkeep")
	// errNetworkMismatch: a managed network of that name exists with another subnet, mode or
	// internal flag.
	errNetworkMismatch = errors.New("network exists with another subnet, gateway mode or internal flag")
	// errNoPrivateNetwork: a routed network on a node that has no private network (ADR 0034).
	errNoPrivateNetwork = errors.New("this node has no private network for a routed network")
	// errRoutedAddress: a container's fixed address does not fit its network (ADR 0034).
	errRoutedAddress = errors.New("container address does not fit its network")
)

const (
	maxImageRef = 512
	maxLabels   = 16
)

// Confirmer spends a confirmation token for one action on one target (SPEC 3.6).
type Confirmer interface {
	Consume(ctx context.Context, token, action, target string) error
}

// Intents records whether managed containers should run; the reconciler restores it (M1.6).
type Intents interface {
	SetIntent(ctx context.Context, container string, running bool, now time.Time) error
	ClearIntent(ctx context.Context, container string) error
}

// DockerHandlers returns the Docker-backed handlers; health probes go over container networks.
func DockerHandlers(engine Engine, confirmations Confirmer, intents Intents, options ...Option) map[string]Handler {
	return dockerHandlers(engine, confirmations, NetworkProber{}, intents, options...)
}

// Option changes how the Docker handlers behave.
type Option func(*handlerOptions)

type handlerOptions struct {
	egressUnchecked      bool
	reservedHosts        []string
	workloads            Workloads
	routeBook            *RouteBook
	upgrader             *Upgrader
	controlPlaneUpgrader *ControlPlaneUpgrader
	exec                 *execSettings
	databases            *databaseSettings
	archiver             Archiver
	volumes              VolumeEngine
	builds               *buildSettings
	tasks                *taskOutput
	mesh                 Mesh
	privateNetwork       PrivateNetwork
	controlPlane         bool
	locks                *intentlock.Locks
	pulls                Pulls
}

// Workloads places application containers on the machine that hosts the control plane (ADR 0021):
// in a slice whose memory the installer limits, and first in the kernel's kill order. The values
// come from the agent's local configuration, never from the control plane.
type Workloads struct {
	// Slice is the systemd slice of every container the agent creates; empty takes workloadsSlice.
	Slice string
	// OOMScoreAdj is the containers' oom_score_adj; nil keeps the kernel's default.
	OOMScoreAdj *int
}

// workloadsSlice holds the containers of a server whose configuration names no slice. Together they
// then weigh as much CPU as the system's services, Caddy and the agent among them, where each
// container used to weigh as much as Caddy (ADR 0041). Its dash makes it a child of shipkeep.slice,
// Docker's own: systemd makes both without a unit, with the default weight and no limit.
const workloadsSlice = "shipkeep-workloads.slice"

// inSlice puts a container in the workloads' slice just before it is created, unless its
// configuration names one. With the cgroupfs driver a parent is a plain path: Docker's default stays.
func inSlice(ctx context.Context, engine Engine, config *docker.ContainerConfig) error {
	if config.HostConfig.CgroupParent != "" {
		return nil
	}
	driver, err := engine.CgroupDriver(ctx)
	if err != nil {
		return fmt.Errorf("read the daemon's cgroup driver: %w", err)
	}
	if driver == "systemd" {
		config.HostConfig.CgroupParent = workloadsSlice
	}
	return nil
}

// WithWorkloads creates every application and release-task container under w.
func WithWorkloads(w Workloads) Option {
	return func(o *handlerOptions) { o.workloads = w }
}

// WithReservedHosts refuses every route for these host names, or a wildcard that covers one: the
// control plane's name on the machine that hosts it (ADR 0021), whose route the agent keeps itself.
func WithReservedHosts(hosts ...string) Option {
	return func(o *handlerOptions) { o.reservedHosts = append(o.reservedHosts, hosts...) }
}

// WithIntentLocks shares the per-container locks of the reconciler and the disk budget watcher
// (#678): start, stop and remove record the intent and act under the container's lock.
func WithIntentLocks(locks *intentlock.Locks) Option {
	return func(o *handlerOptions) { o.locks = locks }
}

// WithRouteBook records the routes to local containers, for reconciliation, in the book the
// refresher shares (ADR 0017).
func WithRouteBook(book *RouteBook) Option {
	return func(o *handlerOptions) { o.routeBook = book }
}

// WithUpgrader lets the agent replace its own binary (ADR 0028). Without it, UpgradeAgent is
// refused as unsupported.
func WithUpgrader(u Upgrader) Option {
	return func(o *handlerOptions) { o.upgrader = &u }
}

// WithControlPlaneUpgrader lets the agent of the control plane's machine hand it a verified release
// (ADR 0028, section 3). Without it, UpgradeControlPlane is refused as unsupported.
func WithControlPlaneUpgrader(u ControlPlaneUpgrader) Option {
	return func(o *handlerOptions) { o.controlPlaneUpgrader = &u }
}

// ControlPlaneOnly keeps the actions of a machine that runs the control plane alone (ADR 0028):
// it reports its facts, upgrades itself and the control plane, and refuses every action on workloads or routes, as
// actions this agent does not support.
func ControlPlaneOnly() Option {
	return func(o *handlerOptions) { o.controlPlane = true }
}

// WithoutEgressCheck lets pulls run without the daemon going through the egress proxy. Only an
// agent started with --dev uses it, on a machine without the proxy (ADR 0023).
func WithoutEgressCheck() Option {
	return func(o *handlerOptions) { o.egressUnchecked = true }
}

// EgressProxy is the proxy the daemon must use for every pull: the egress service on the node
// (ADR 0023, agent/internal/egress).
const EgressProxy = "http://127.0.0.1:7480"

// causeEgressUnguarded is the cause of a pull refused because the daemon does not go through
// the egress proxy.
const causeEgressUnguarded = "egress_unguarded"

// egressGuarded checks the daemon's effective proxy settings before a pull: both proxies are the
// egress service and nothing bypasses it. Anything else, or a daemon that does not answer, refuses
// the pull: the proxy is what keeps a registry from pointing the daemon at the node's network.
func egressGuarded(ctx context.Context, engine Engine) error {
	proxies, err := engine.Proxies(ctx)
	if err != nil {
		return fmt.Errorf("read daemon proxy settings: %w", err)
	}
	if proxies.HTTP != EgressProxy || proxies.HTTPS != EgressProxy || proxies.No != "" {
		return causeError{cause: causeEgressUnguarded}
	}
	return nil
}

func dockerHandlers(engine Engine, confirmations Confirmer, prober Prober, intents Intents, options ...Option) map[string]Handler {
	var settings handlerOptions
	for _, option := range options {
		option(&settings)
	}
	handlers := map[string]Handler{
		"health_check": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return healthCheck(engine, prober, req.GetHealthCheck())
		}, Result: healthResult},
		"run_release_task": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return releaseTask(engine, req, settings.workloads, settings.tasks)
		}, Result: releaseResult},
		"remove_volume": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return removeVolume(engine, confirmations, settings.locks, req.GetRemoveVolume())
		}, Result: resourceResult},
		"ensure_network": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return ensureNetwork(engine, req.GetEnsureNetwork(), settings.privateNetwork)
		}, Result: resourceResult},
		"pull_image": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return pullImage(engine, req.GetPullImage(), !settings.egressUnchecked)
		}, Result: digestResult},
		"remove_image": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return removeImage(engine, settings.pulls, req.GetActionId(), req.GetRemoveImage())
		}, Result: imageRemovalResult},
		"ensure_volume": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return ensureVolume(engine, req.GetEnsureVolume())
		}, Result: resourceResult},
		"create_container": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			var host DatabaseHost
			if settings.databases != nil {
				host = settings.databases.engine
			}
			return createContainer(engine, req.GetCreateContainer().GetSpec(), settings.workloads, host)
		}, Result: resourceResult},
		"start_container": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return startContainer(engine, intents, settings.locks, req.GetStartContainer())
		}, Result: resourceResult},
		"stop_container": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return stopContainer(engine, intents, settings.locks, req.GetStopContainer())
		}, Result: resourceResult},
		"remove_container": {Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return removeContainer(engine, confirmations, intents, settings.locks, req.GetRemoveContainer())
		}, Result: resourceResult},
	}
	if exec := settings.exec; exec != nil {
		handlers["exec_session"] = Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
			return execSession(exec, req.GetExecSession())
		}, Result: resourceResult}
	}
	if settings.databases != nil {
		databases := *settings.databases
		databases.archiver, databases.locks = settings.archiver, settings.locks
		handlers["configure_database"] = databases.handler()
		if settings.archiver != nil {
			handlers["dump_database"] = databases.dumpHandler()
			handlers["restore_database"] = databases.restoreHandler()
		}
	}
	if settings.volumes != nil && settings.archiver != nil {
		volumes := &volumeSettings{engine: settings.volumes, archiver: settings.archiver, locks: settings.locks, pause: longestPause}
		handlers["backup_volume"] = volumes.backupHandler()
		handlers["restore_volume"] = volumes.restoreHandler()
	}
	return handlers
}

// ensureNetwork creates or confirms a network. A routed one (ADR 0034) is created, or confirmed,
// only while the node's private network can serve it, whose DNS is then woken for its gateway.
func ensureNetwork(engine Engine, action *agentv1.EnsureNetwork, private PrivateNetwork) (journal.Plan, error) {
	name := action.GetName()
	if !resourceName.MatchString(name) {
		return journal.Plan{}, errInput
	}
	subnet, err := routedSubnet(action.GetSubnet())
	if err != nil {
		return journal.Plan{}, err
	}
	spec := docker.NetworkSpec{Name: name, Internal: action.GetInternal(), Labels: map[string]string{docker.ManagedLabel: "true"}}
	version := "ensure-network-v1"
	if subnet.IsValid() {
		// ADR 0034: the gateway is always the subnet's first host address (10.216.8.1 for
		// 10.216.8.0/27), where the agent's DNS answers.
		spec.Subnet, spec.Gateway, version = subnet, subnet.Addr().Next(), "ensure-routed-network-v1"
		// An internal bridge reaches no other subnet: no traffic between servers would cross it.
		if spec.Internal {
			return journal.Plan{}, errInput
		}
		if private == nil {
			return journal.Plan{}, errNoPrivateNetwork
		}
	}
	return journal.Plan{Version: version, Steps: []journal.Step{{
		Name:      "ensure",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			if spec.Subnet.IsValid() {
				// The node serves a routed network only while its private network can, and only one
				// its set names: checked first, so that nothing below is removed for a set the node
				// does not hold yet.
				if err := private.Ready(ctx, name, spec.Subnet); err != nil {
					return journal.Outcome{}, fmt.Errorf("private network: %w", err)
				}
			}
			existing, err := engine.NetworkByName(ctx, name)
			found := err == nil
			switch {
			case found:
				if existing.Labels[docker.ManagedLabel] != "true" {
					return journal.Outcome{}, errForeign
				}
				// Either way: a plain network is no routed one, and a routed one no plain one; a
				// plain network keeps the internal flag it was asked for.
				if spec.Subnet.IsValid() && !existing.Routed(spec.Subnet, spec.Gateway) ||
					!spec.Subnet.IsValid() && (existing.Options[docker.GatewayModeIPv4] == "routed" || existing.Internal != spec.Internal) {
					// The environment's earlier bridge, on the /27 it held before it left the server,
					// gives way when nothing uses it (ADR 0034).
					if !spec.Subnet.IsValid() {
						return journal.Outcome{}, errNetworkMismatch
					}
					removed, err := removeStale(ctx, engine, private, []docker.Network{existing})
					if err != nil {
						return journal.Outcome{}, err
					}
					if removed == 0 {
						return journal.Outcome{}, errNetworkMismatch
					}
					found = false
				}
			case !errors.Is(err, docker.ErrNotFound):
				return journal.Outcome{}, fmt.Errorf("inspect network: %w", err)
			}
			id := existing.ID
			if !found {
				// A new bridge takes its subnet only when no network of the server overlaps it; an
				// existing one holds it already. A bridge of an environment that left the server
				// may still hold it: that one gives way when nothing uses it.
				if spec.Subnet.IsValid() {
					if err := free(ctx, engine, private, spec.Subnet); err != nil {
						return journal.Outcome{}, err
					}
				}
				if id, err = engine.CreateNetwork(ctx, spec); err != nil {
					return journal.Outcome{}, fmt.Errorf("create network: %w", err)
				}
			}
			if spec.Subnet.IsValid() {
				// A retry may find the network its first attempt created: the DNS hears of it either
				// way, and hearing twice changes nothing.
				private.NetworkCreated()
			}
			return journal.Outcome{ResourceID: id}, nil
		},
		// Ensuring is idempotent and a leftover empty network is harmless: nothing to undo.
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// free says why subnet cannot become a bridge, nil when it can (PrivateNetwork.Free). Only when
// something overlaps it are the managed networks listed: the stale routed bridges among them are
// removed (removeStale), and the subnet is checked again. Anything else that overlaps it, or a
// daemon that cannot say, still refuses it.
func free(ctx context.Context, engine Engine, private PrivateNetwork, subnet netip.Prefix) error {
	taken := private.Free(ctx, subnet)
	if taken == nil {
		return nil
	}
	refused := fmt.Errorf("private network: %w", taken)
	networks, err := engine.ManagedNetworks(ctx)
	if err != nil {
		return errors.Join(refused, fmt.Errorf("list networks: %w", err))
	}
	var overlapping []docker.Network
	for _, network := range networks {
		if held, ok := network.RoutedSubnet(); ok && held.Overlaps(subnet) {
			overlapping = append(overlapping, network)
		}
	}
	removed, err := removeStale(ctx, engine, private, overlapping)
	if err != nil {
		return errors.Join(refused, err)
	}
	if removed == 0 {
		return refused
	}
	if err := private.Free(ctx, subnet); err != nil {
		return fmt.Errorf("private network: %w", err)
	}
	return nil
}

// removeStale removes, of networks, each bridge left by an environment that is no longer on the
// server on that /27 (ADR 0034), and returns how many: one Shipkeep manages, in the routed gateway
// mode, that the set the node holds does not name with its subnet, and that no managed container
// is attached to, running or not. Docker itself refuses one that a running container uses. Any
// other network is left as it is.
func removeStale(ctx context.Context, engine Engine, private PrivateNetwork, networks []docker.Network) (int, error) {
	var candidates []docker.Network
	for _, network := range networks {
		subnet, routed := network.RoutedSubnet()
		if network.Labels[docker.ManagedLabel] != "true" || !routed || private.Named(network.Name, subnet) {
			continue
		}
		candidates = append(candidates, network)
	}
	if len(candidates) == 0 {
		return 0, nil
	}
	containers, err := engine.ManagedContainers(ctx)
	if err != nil {
		return 0, fmt.Errorf("list containers: %w", err)
	}
	used := map[string]bool{}
	for _, container := range containers {
		for network := range container.NetworkSettings.Networks {
			used[network] = true
		}
	}
	removed := 0
	for _, network := range candidates {
		if used[network.Name] {
			continue
		}
		if err := engine.RemoveNetwork(ctx, network.ID); err != nil {
			return removed, fmt.Errorf("remove the stale network %s: %w", network.Name, err)
		}
		removed++
	}
	return removed, nil
}

// routedSubnet reads the subnet of a routed network (ADR 0034): empty for a network whose subnet
// Docker chooses, else a private IPv4 /27 in canonical text.
func routedSubnet(text string) (netip.Prefix, error) {
	if text == "" {
		return netip.Prefix{}, nil
	}
	if len(text) > len("255.255.255.255/27") {
		return netip.Prefix{}, errInput
	}
	prefix, err := netip.ParsePrefix(text)
	if err != nil || !prefix.Addr().Is4() || prefix.Bits() != 27 || prefix.Masked() != prefix ||
		prefix.String() != text || !prefix.Addr().IsPrivate() {
		return netip.Prefix{}, errInput
	}
	return prefix, nil
}

func pullImage(engine Engine, action *agentv1.PullImage, checkEgress bool) (journal.Plan, error) {
	ref := action.GetImageRef()
	match := imageRef.FindStringSubmatch(ref)
	if len(ref) > maxImageRef || match == nil {
		return journal.Plan{}, errInput
	}
	registry := registryOf(strings.TrimSuffix(match[1], "/"))
	repository, digest := strings.TrimSuffix(ref, "@"+match[3]), match[3]
	auth, err := registryAuth(action.GetRegistryCredentials(), registry)
	if err != nil {
		return journal.Plan{}, err
	}
	return journal.Plan{Version: "pull-image-v1", Steps: []journal.Step{{
		Name:      "pull",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			if present(ctx, engine, ref) {
				return journal.Outcome{Digest: digest}, nil
			}
			if checkEgress {
				if err := egressGuarded(ctx, engine); err != nil {
					return journal.Outcome{}, err
				}
			}
			if err := engine.PullImage(ctx, repository, digest, auth); err != nil {
				return journal.Outcome{}, fmt.Errorf("pull image: %w", err)
			}
			if !present(ctx, engine, ref) {
				return journal.Outcome{}, errors.New("pulled image does not carry the requested digest")
			}
			return journal.Outcome{Digest: digest}, nil
		},
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// present checks that the local image is exactly ref (repository and digest).
func present(ctx context.Context, engine Engine, ref string) bool {
	image, err := engine.Image(ctx, ref)
	return err == nil && slices.Contains(image.RepoDigests, ref)
}

// dockerHub is the name Docker Hub credentials are stored and sent under (ADR 0019).
const dockerHub = "docker.io"

// registryOf names the registry a reference is pulled from, the way the Docker daemon reads it:
// the first path component is a host only when it holds a dot or a port, or is localhost.
// Anything else is a Docker Hub namespace, so credentials named "acme" never match "acme/app".
func registryOf(first string) string {
	if strings.ContainsAny(first, ".:") || first == "localhost" {
		return first
	}
	return dockerHub
}

// registryAuth accepts only short-lived credentials for the image's own registry.
func registryAuth(credentials *agentv1.RegistryCredentials, registry string) (*docker.Auth, error) {
	if credentials == nil {
		return nil, nil //nolint:nilnil // no credentials is a valid anonymous pull
	}
	expires := credentials.GetExpiresAt()
	if registry == "" || credentials.GetServer() != registry ||
		!printable(credentials.GetUsername(), 256) || credentials.GetUsername() == "" ||
		credentials.GetPassword() == "" || len(credentials.GetPassword()) > 4096 ||
		expires == nil || !expires.AsTime().After(time.Now()) {
		return nil, errInput
	}
	return &docker.Auth{Server: registry, Username: credentials.GetUsername(), Password: secret.NewString(credentials.GetPassword())}, nil
}

// causeVolumeMissing is the cause of an EnsureVolume whose volume the server made before and no
// longer has: one of failureTexts. The control plane names the remedies.
const causeVolumeMissing = "volume_missing"

func ensureVolume(engine Engine, action *agentv1.EnsureVolume) (journal.Plan, error) {
	name := action.GetName()
	labels, err := volumeLabels(action.GetLabels())
	scratch := action.GetScratch()
	// A scratch volume is always a new one.
	if !resourceName.MatchString(name) || err != nil || (scratch && action.GetMustExist()) {
		return journal.Plan{}, errInput
	}
	if scratch {
		labels[ScratchLabel] = "true"
	}
	return journal.Plan{Version: "ensure-volume-v1", Steps: []journal.Step{{
		Name:      "ensure",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			existing, err := engine.Volume(ctx, name)
			switch {
			case err == nil:
				if existing.Labels[docker.ManagedLabel] != "true" {
					return journal.Outcome{}, errForeign
				}
				// The mark is never given later, nor is a volume that has it given to anything else.
				if isScratch(existing.Labels) != scratch {
					return journal.Outcome{}, causeError{cause: causeScratch}
				}
				return journal.Outcome{ResourceID: name}, nil
			case !errors.Is(err, docker.ErrNotFound):
				return journal.Outcome{}, fmt.Errorf("inspect volume: %w", err)
			case action.GetMustExist():
				return journal.Outcome{}, causeError{cause: causeVolumeMissing}
			}
			if err := engine.CreateVolume(ctx, name, labels); err != nil {
				return journal.Outcome{}, fmt.Errorf("create volume: %w", err)
			}
			return journal.Outcome{ResourceID: name}, nil
		},
		// Never delete data to undo an ensure: removal is a confirmed, separate action.
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// causeVolumeInUse is the cause of a removal the daemon refuses because a container mounts the
// volume, running or not: one of failureTexts.
const causeVolumeInUse = "volume_in_use"

// removeVolume deletes a managed volume after spending a confirmation for exactly that volume. Without
// one it deletes a scratch volume, and refuses any other.
// The token is checked for shape here and verified and spent in the first journaled step.
func removeVolume(engine Engine, confirmations Confirmer, locks *intentlock.Locks, action *agentv1.RemoveVolume) (journal.Plan, error) {
	name, token := action.GetName(), action.GetConfirmationToken()
	if token == "" && resourceName.MatchString(name) {
		return removeScratchVolume(engine, locks, name), nil
	}
	if !resourceName.MatchString(name) || confirmations == nil || !confirm.Wellformed(token) {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "remove-volume-v1", Steps: []journal.Step{
		{
			// Not retry-safe: after an uncertain crash the token may be spent, so the operation
			// fails and a new confirmation is required.
			Name: "confirm",
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				// Asked here too, so that a refusal does not spend the token.
				if locks.Copying(volumeLock(name)) {
					return journal.Outcome{}, causeError{cause: causeCopyRunning}
				}
				if err := confirmations.Consume(ctx, token, "volume.remove", name); err != nil {
					return journal.Outcome{}, fmt.Errorf("confirmation: %w", err)
				}
				return journal.Outcome{}, nil
			},
			Compensate: func(context.Context) error { return nil },
		},
		{
			Name:      "remove",
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				return deleteVolume(ctx, engine, locks, name, func(docker.Volume) error { return nil })
			},
			// Deleted data cannot be restored here; restores are separate, confirmed actions.
			Compensate: func(context.Context) error { return nil },
		},
	}}, nil
}

// deleteVolume deletes a managed volume that nothing copies, once allowed accepts what Docker says of it.
// One that is gone already is what was asked.
func deleteVolume(ctx context.Context, engine Engine, locks *intentlock.Locks, name string, allowed func(docker.Volume) error) (journal.Outcome, error) {
	release, err := locks.Lock(ctx, volumeLock(name))
	if err != nil {
		return journal.Outcome{}, err
	}
	defer release()
	if locks.Copying(volumeLock(name)) {
		return journal.Outcome{}, causeError{cause: causeCopyRunning}
	}
	existing, err := engine.Volume(ctx, name)
	switch {
	case errors.Is(err, docker.ErrNotFound):
		return journal.Outcome{ResourceID: name}, nil
	case err != nil:
		return journal.Outcome{}, fmt.Errorf("inspect volume: %w", err)
	case existing.Labels[docker.ManagedLabel] != "true":
		return journal.Outcome{}, errForeign
	}
	if err := allowed(existing); err != nil {
		return journal.Outcome{}, err
	}
	switch err := engine.RemoveVolume(ctx, name); {
	case errors.Is(err, docker.ErrConflict):
		return journal.Outcome{}, causeError{cause: causeVolumeInUse}
	case err != nil && !errors.Is(err, docker.ErrNotFound):
		return journal.Outcome{}, fmt.Errorf("remove volume: %w", err)
	}
	return journal.Outcome{ResourceID: name}, nil
}

// volumeLabels validates caller labels; the `sk.` namespace is reserved for the agent.
func volumeLabels(input map[string]string) (map[string]string, error) {
	if len(input) > maxLabels {
		return nil, errInput
	}
	labels := maps.Clone(input)
	if labels == nil {
		labels = map[string]string{}
	}
	for key, value := range labels {
		if !labelKey.MatchString(key) || strings.HasPrefix(key, "sk.") || !printable(value, 256) {
			return nil, errInput
		}
	}
	labels[docker.ManagedLabel] = "true"
	return labels, nil
}

func printable(value string, limit int) bool {
	return len(value) <= limit && !strings.ContainsFunc(value, func(r rune) bool { return !unicode.IsPrint(r) })
}

func resourceResult(outcome journal.Outcome) *agentv1.ActionResult {
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_ContainerId{ContainerId: outcome.ResourceID}}
}

func digestResult(outcome journal.Outcome) *agentv1.ActionResult {
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_ImageDigest{ImageDigest: outcome.Digest}}
}
