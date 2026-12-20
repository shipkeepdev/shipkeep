package actions

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Limits of a container specification (SPEC 3.3). Every bound is checked before the daemon.
const (
	maxCommand     = 64
	maxArgument    = 4096
	maxEnv         = 256
	maxEnvValue    = 32 * 1024
	maxSecretValue = 64 * 1024
	maxMounts      = 16
	maxPorts       = 32
	maxDNS         = 3
	maxCPUMillis   = 256_000
	maxMemoryBytes = 1 << 40
	maxTmpfsBytes  = 1 << 30
	// minShmBytes is what Docker gives /dev/shm by itself: a spec that names a size wants more.
	minShmBytes    = 64 << 20
	maxAliases     = 2
	maxStopSeconds = 600
	defaultPids    = 1024
	maxPids        = 65_536
	maxRestarts    = 100
	identityLabel  = "sk.name"
	// DiskBudgetLabel records the disk budget the agent enforces (ADR 0022). Only the agent sets
	// it: labels from the control plane never start with "sk.".
	DiskBudgetLabel = "sk.disk_bytes"
	// ProbePortLabel records the one TCP port the spec declares, the application's own. An HTTP
	// health probe uses it rather than guessing among the ports the image also exposes (a whoami
	// image exposes 80 while the application listens on 8080). Only the agent sets it.
	ProbePortLabel = "sk.probe_port"
	// SecretEnvLabel names the container's secret environment variables, comma-separated, so that
	// its log lines can be redacted (ADR 0029). Names are not secret; values never leave Docker.
	SecretEnvLabel  = "sk.secret_env" //nolint:gosec // a label name, not a credential
	minDiskBytes    = 64 << 20
	maxDiskBytes    = 1 << 40
	maxWorkingDir   = 1024
	maxContainerDir = 1024
)

var (
	// zone is an environment's DNS zone, `<env>.<project>.internal` (ADR 0034).
	zone = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}\.[a-z][a-z0-9-]{0,39}\.internal$`)
	// networkAlias is a label, or that label in an environment's zone (ADR 0038). No other name is
	// given: Docker's DNS would answer it before the real one, for every container of the network.
	networkAlias = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}(?:\.[a-z][a-z0-9-]{0,39}\.[a-z][a-z0-9-]{0,39}\.internal)?$`)
	envName      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	userSpec     = regexp.MustCompile(`^(?:[0-9]{1,10}|[a-z_][a-z0-9_-]{0,31})(?::(?:[0-9]{1,10}|[a-z_][a-z0-9_-]{0,31}))?$`)
	// forbiddenRoots may never be mount targets (SPEC 2.2).
	forbiddenRoots = []string{"/proc", "/sys", "/dev", "/etc", "/var/run", "/run"}
	capabilities   = map[agentv1.Capability]string{
		agentv1.Capability_CAPABILITY_NET_BIND_SERVICE: "NET_BIND_SERVICE",
		agentv1.Capability_CAPABILITY_CHOWN:            "CHOWN",
		agentv1.Capability_CAPABILITY_SETUID:           "SETUID",
		agentv1.Capability_CAPABILITY_SETGID:           "SETGID",
	}
)

// containerConfig validates spec completely and returns the only create body the agent sends.
// Privileged mode, host namespaces, devices and bind mounts cannot be expressed at all.
func containerConfig(spec *agentv1.ContainerSpec, workloads Workloads) (string, docker.ContainerConfig, error) {
	if spec == nil || !resourceName.MatchString(spec.GetName()) || !imageRef.MatchString(spec.GetImageRef()) ||
		len(spec.GetImageRef()) > maxImageRef || (!spec.GetScratch() && !resourceName.MatchString(spec.GetNetwork())) {
		return "", docker.ContainerConfig{}, errInput
	}
	network := spec.GetNetwork()
	if spec.GetScratch() {
		if err := scratchSpec(spec); err != nil {
			return "", docker.ContainerConfig{}, err
		}
		network = "none"
	}
	if spec.GetSecretsAsFiles() {
		// File-mounted secrets need a tmpfs writer that does not exist yet: refuse rather than
		// silently falling back to environment variables.
		return "", docker.ContainerConfig{}, errInput
	}
	command, err := argv(spec.GetCommand())
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	env, err := environment(spec)
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	labels, err := volumeLabels(spec.GetLabels())
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	labels[identityLabel] = spec.GetName()
	// Always set, empty without secrets: a container without the label predates it, and the log
	// shipper then redacts every value it has (ADR 0029).
	labels[SecretEnvLabel] = secretNames(spec)
	disk, err := diskBudget(spec.GetResources())
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if disk > 0 {
		labels[DiskBudgetLabel] = strconv.FormatUint(disk, 10)
	}
	mounts, err := containerMounts(spec.GetMounts())
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	ports, err := exposedPorts(spec.GetPorts())
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if port, ok := probePort(spec.GetPorts()); ok {
		labels[ProbePortLabel] = strconv.FormatUint(uint64(port), 10)
	}
	if engine := spec.GetDatabaseEngine(); engine != agentv1.DatabaseEngine_DATABASE_ENGINE_UNSPECIFIED {
		known, found := databaseEngines[engine]
		if !found {
			return "", docker.ContainerConfig{}, errInput
		}
		labels[DatabaseLabel] = known.name()
	}
	if spec.GetScratch() {
		labels[ScratchLabel] = "true"
	}
	host := docker.HostConfig{
		NetworkMode: network,
		Mounts:      mounts,
		// no-new-privileges blocks setuid escalation even when SETUID is added.
		SecurityOpt:    []string{"no-new-privileges=true"},
		ReadonlyRootfs: spec.GetReadOnlyRootfs(),
		PidsLimit:      defaultPids,
		IpcMode:        "private",
		Init:           true,
		LogConfig:      map[string]any{"Type": "json-file", "Config": map[string]string{"max-size": "10m", "max-file": "3"}},
		CgroupParent:   workloads.Slice,
	}
	if workloads.OOMScoreAdj != nil {
		adj := *workloads.OOMScoreAdj
		host.OomScoreAdj = &adj
	}
	if err := resources(spec.GetResources(), &host); err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if host.DNS, err = dnsServers(spec.GetDnsServers()); err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if host.ShmSize, err = sharedMemory(spec); err != nil {
		return "", docker.ContainerConfig{}, err
	}
	networking, err := endpoint(spec, &host)
	if err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if host.CapAdd, err = capAdd(spec.GetCapAdd()); err != nil {
		return "", docker.ContainerConfig{}, err
	}
	if host.RestartPolicy, err = restartPolicy(spec.GetRestartPolicy()); err != nil {
		return "", docker.ContainerConfig{}, err
	}
	config := docker.ContainerConfig{Image: spec.GetImageRef(), Cmd: command, Env: env, Labels: labels, ExposedPorts: ports, HostConfig: host, NetworkingConfig: networking}
	if dir := spec.GetWorkingDir(); dir != "" {
		if !cleanAbsolute(dir, maxWorkingDir) {
			return "", docker.ContainerConfig{}, errInput
		}
		config.WorkingDir = dir
	}
	if user := spec.GetUser(); user != "" {
		if !userSpec.MatchString(user) {
			return "", docker.ContainerConfig{}, errInput
		}
		config.User = user
	}
	if timeout := spec.GetStopTimeout(); timeout != nil {
		seconds := timeout.AsDuration().Seconds()
		if timeout.CheckValid() != nil || seconds < 0 || seconds > maxStopSeconds {
			return "", docker.ContainerConfig{}, errInput
		}
		value := int(seconds)
		config.StopTimeout = &value
	}
	return spec.GetName(), config, nil
}

func argv(command []string) ([]string, error) {
	if len(command) > maxCommand {
		return nil, errInput
	}
	for _, argument := range command {
		if len(argument) > maxArgument || strings.ContainsRune(argument, 0) {
			return nil, errInput
		}
	}
	return slices.Clone(command), nil
}

// secretNames is the sorted, comma-separated list of the spec's secret variables, which
// environment has validated.
func secretNames(spec *agentv1.ContainerSpec) string {
	names := make([]string, 0, len(spec.GetSecrets()))
	for _, secret := range spec.GetSecrets() {
		names = append(names, secret.GetName())
	}
	slices.Sort(names)
	return strings.Join(names, ",")
}

func environment(spec *agentv1.ContainerSpec) ([]string, error) {
	if len(spec.GetEnv())+len(spec.GetSecrets()) > maxEnv {
		return nil, errInput
	}
	seen := map[string]bool{}
	env := make([]string, 0, len(spec.GetEnv())+len(spec.GetSecrets()))
	add := func(name, value string, limit int) error {
		if !envName.MatchString(name) || seen[name] || len(value) > limit || strings.ContainsRune(value, 0) {
			return errInput
		}
		seen[name] = true
		env = append(env, name+"="+value)
		return nil
	}
	for _, variable := range spec.GetEnv() {
		if err := add(variable.GetName(), variable.GetValue(), maxEnvValue); err != nil {
			return nil, err
		}
	}
	for _, secret := range spec.GetSecrets() {
		if err := add(secret.GetName(), string(secret.GetValue()), maxSecretValue); err != nil {
			return nil, err
		}
	}
	return env, nil
}

func containerMounts(input []*agentv1.Mount) ([]docker.Mount, error) {
	if len(input) > maxMounts {
		return nil, errInput
	}
	targets := map[string]bool{}
	mounts := make([]docker.Mount, 0, len(input))
	for _, mount := range input {
		target := mount.GetContainerPath()
		if !cleanAbsolute(target, maxContainerDir) || target == "/" || targets[target] || underForbidden(target) {
			return nil, errInput
		}
		targets[target] = true
		switch source := mount.GetSource().(type) {
		case *agentv1.Mount_VolumeName:
			if !resourceName.MatchString(source.VolumeName) {
				return nil, errInput
			}
			mounts = append(mounts, docker.Mount{Type: "volume", Source: source.VolumeName, Target: target, ReadOnly: mount.GetReadOnly()})
		case *agentv1.Mount_Tmpfs_:
			size, mode := source.Tmpfs.GetSizeBytes(), source.Tmpfs.GetMode()
			if size == 0 || size > maxTmpfsBytes || mode > 0o7777 {
				return nil, errInput
			}
			mounts = append(mounts, docker.Mount{Type: "tmpfs", Target: target, ReadOnly: mount.GetReadOnly(),
				TmpfsOptions: &docker.TmpfsOptions{SizeBytes: int64(size), Mode: int(mode)}})
		default:
			return nil, errInput
		}
	}
	return mounts, nil
}

// exposedPorts declares container ports on the Docker network. Nothing is published on the host:
// Caddy reaches containers over their network (SPEC 3.3).
// probePort is the spec's TCP port when it declares exactly one.
func probePort(input []*agentv1.PortMapping) (uint32, bool) {
	var found []uint32
	for _, port := range input {
		if port.GetProtocol() != agentv1.PortMapping_PROTOCOL_UDP {
			found = append(found, port.GetContainerPort())
		}
	}
	if len(found) != 1 {
		return 0, false
	}
	return found[0], true
}

func exposedPorts(input []*agentv1.PortMapping) (map[string]struct{}, error) {
	if len(input) > maxPorts {
		return nil, errInput
	}
	ports := map[string]struct{}{}
	for _, port := range input {
		number := port.GetContainerPort()
		if number == 0 || number > 65535 || (port.GetHostPort() != 0 && port.GetHostPort() != number) {
			return nil, errInput
		}
		protocol := "tcp"
		switch port.GetProtocol() {
		case agentv1.PortMapping_PROTOCOL_UNSPECIFIED, agentv1.PortMapping_PROTOCOL_TCP:
		case agentv1.PortMapping_PROTOCOL_UDP:
			protocol = "udp"
		default:
			return nil, errInput
		}
		ports[fmt.Sprintf("%d/%s", number, protocol)] = struct{}{}
	}
	return ports, nil
}

// resources sets the CPU, memory and process limits. A spec without a CPU or a memory limit is
// refused: zero would mean unlimited to Docker, and one container could then starve the node
// (SPEC 3.3). The control plane sends its defaults, so the agent never has to invent a value
// that placement did not reserve.
func resources(input *agentv1.Resources, host *docker.HostConfig) error {
	if input.GetCpuMillis() == 0 || input.GetMemoryBytes() == 0 {
		return errInput
	}
	if input.GetCpuMillis() > maxCPUMillis || input.GetMemoryBytes() > maxMemoryBytes || input.GetPidsLimit() > maxPids {
		return errInput
	}
	host.NanoCPUs = int64(input.GetCpuMillis()) * 1_000_000
	host.Memory = int64(input.GetMemoryBytes()) //nolint:gosec // bounded above
	if input.GetPidsLimit() > 0 {
		host.PidsLimit = int64(input.GetPidsLimit())
	}
	return nil
}

// sharedMemory is the size of /dev/shm (ADR 0038), zero for Docker's own. Its pages count in the
// container's memory, so a size above that limit, which resources has checked, is refused: the
// kernel would kill the container before it filled.
func sharedMemory(spec *agentv1.ContainerSpec) (int64, error) {
	shm := spec.GetShmBytes()
	if shm != 0 && (shm < minShmBytes || shm > min(spec.GetResources().GetMemoryBytes(), maxMemoryBytes)) {
		return 0, errInput
	}
	return int64(shm), nil //nolint:gosec // bounded above
}

// diskBudget is the budget of the writable layer (ADR 0022). Zero is no budget, from control
// planes older than the field; anything else must lie between 64 MiB and 1 TiB.
func diskBudget(input *agentv1.Resources) (uint64, error) {
	disk := input.GetDiskBytes()
	if disk != 0 && (disk < minDiskBytes || disk > maxDiskBytes) {
		return 0, errInput
	}
	return disk, nil
}

// endpoint is what the spec sets of the container's endpoint on its network: its address on a routed
// network (ADR 0034), or its names on any other (ADR 0038), never both. A spec that names a routed
// network without its address keeps its aliases here: onRoutedNetwork refuses it.
func endpoint(spec *agentv1.ContainerSpec, host *docker.HostConfig) (*docker.NetworkingConfig, error) {
	routed, err := routedEndpoint(spec, host)
	if err != nil || len(spec.GetNetworkAliases()) == 0 {
		return routed, err
	}
	aliases, err := networkAliases(spec.GetNetworkAliases())
	if err != nil || routed != nil {
		return nil, errInput
	}
	return &docker.NetworkingConfig{EndpointsConfig: map[string]docker.EndpointSettings{spec.GetNetwork(): {Aliases: aliases}}}, nil
}

// networkAliases refuses, besides anything outside networkAlias, the names others answer to: the
// loopback's, and the `sk-` names of the network's own containers.
func networkAliases(input []string) ([]string, error) {
	if len(input) > maxAliases {
		return nil, errInput
	}
	for index, alias := range input {
		if !networkAlias.MatchString(alias) || alias == "localhost" || strings.HasPrefix(alias, "sk-") ||
			slices.Contains(input[:index], alias) {
			return nil, errInput
		}
	}
	return slices.Clone(input), nil
}

// routedEndpoint reads the address and the search domain a container takes on a routed network
// (ADR 0034): both or neither, the address a private IPv4 in canonical text, and no name server of
// the control plane's, since the network's gateway is the name server. The agent checks the
// address against the network when it creates the container (onRoutedNetwork).
func routedEndpoint(spec *agentv1.ContainerSpec, host *docker.HostConfig) (*docker.NetworkingConfig, error) {
	address, search := spec.GetIpv4Address(), spec.GetDnsSearch()
	if address == "" && search == "" {
		return nil, nil
	}
	ip, err := netip.ParseAddr(address)
	if err != nil || !ip.Is4() || ip.String() != address || !ip.IsPrivate() || !zone.MatchString(search) ||
		len(spec.GetDnsServers()) > 0 {
		return nil, errInput
	}
	host.DNSSearch = []string{search}
	// Musl and glibc try the search domain only for names with fewer dots than ndots: a host whose
	// resolv.conf says ndots:0, as Docker's own does, would otherwise break short names.
	host.DNSOptions = []string{"ndots:1"}
	return &docker.NetworkingConfig{EndpointsConfig: map[string]docker.EndpointSettings{
		spec.GetNetwork(): {IPAMConfig: &docker.EndpointIPAMConfig{IPv4Address: address}},
	}}, nil
}

// onRoutedNetwork checks a container against its network just before it is created (ADR 0034). A
// routed network takes only a container with a host address of its subnet other than its gateway,
// whose name server becomes that gateway; any other network takes no fixed address. A network that
// does not exist is left to Docker, which refuses the container.
func onRoutedNetwork(ctx context.Context, engine Engine, config *docker.ContainerConfig) error {
	address := config.NetworkingConfig.Address(config.HostConfig.NetworkMode)
	network, err := engine.NetworkByName(ctx, config.HostConfig.NetworkMode)
	switch {
	case errors.Is(err, docker.ErrNotFound) && !address.IsValid():
		return nil
	case err != nil:
		return fmt.Errorf("inspect network: %w", err)
	}
	if network.Options[docker.GatewayModeIPv4] != "routed" {
		if address.IsValid() {
			return errRoutedAddress
		}
		return nil
	}
	if network.Labels[docker.ManagedLabel] != "true" || len(network.IPAM.Config) != 1 {
		return errForeign
	}
	subnet, err := netip.ParsePrefix(network.IPAM.Config[0].Subnet)
	if err != nil || !subnet.Addr().Is4() {
		return errRoutedAddress
	}
	gateway, err := netip.ParseAddr(network.IPAM.Config[0].Gateway)
	if err != nil || !address.IsValid() || !subnet.Contains(address) || address == subnet.Addr() ||
		address == gateway || address == lastAddress(subnet) {
		return errRoutedAddress
	}
	config.HostConfig.DNS = []string{gateway.String()}
	return nil
}

// lastAddress is the broadcast address of an IPv4 subnet.
func lastAddress(subnet netip.Prefix) netip.Addr {
	first := subnet.Masked().Addr().As4()
	var last [4]byte
	binary.BigEndian.PutUint32(last[:], binary.BigEndian.Uint32(first[:])|(uint32(1)<<(32-subnet.Bits())-1))
	return netip.AddrFrom4(last)
}

func dnsServers(input []string) ([]string, error) {
	if len(input) > maxDNS {
		return nil, errInput
	}
	for _, server := range input {
		address, err := netip.ParseAddr(server)
		if err != nil || address.String() != server || address.IsUnspecified() || address.IsMulticast() {
			return nil, errInput
		}
	}
	return slices.Clone(input), nil
}

func capAdd(input []agentv1.Capability) ([]string, error) {
	added := make([]string, 0, len(input))
	for _, capability := range input {
		name, ok := capabilities[capability]
		if !ok || slices.Contains(added, name) {
			return nil, errInput
		}
		added = append(added, name)
	}
	return added, nil
}

func restartPolicy(input *agentv1.RestartPolicy) (docker.RestartPolicy, error) {
	switch input.GetMode() {
	case agentv1.RestartPolicy_MODE_UNSPECIFIED, agentv1.RestartPolicy_MODE_ALWAYS:
		return docker.RestartPolicy{Name: "unless-stopped"}, nil
	case agentv1.RestartPolicy_MODE_NEVER:
		return docker.RestartPolicy{Name: "no"}, nil
	case agentv1.RestartPolicy_MODE_ON_FAILURE:
		if input.GetMaxRestarts() > maxRestarts {
			return docker.RestartPolicy{}, errInput
		}
		return docker.RestartPolicy{Name: "on-failure", MaximumRetryCount: int(input.GetMaxRestarts())}, nil
	default:
		return docker.RestartPolicy{}, errInput
	}
}

// cleanAbsolute accepts an absolute, already-clean path without `..`, NUL or control bytes.
func cleanAbsolute(value string, limit int) bool {
	return len(value) <= limit && strings.HasPrefix(value, "/") && path.Clean(value) == value &&
		!strings.Contains(value, "..") && printable(value, limit)
}

func underForbidden(target string) bool {
	for _, root := range forbiddenRoots {
		if target == root || strings.HasPrefix(target, root+"/") {
			return true
		}
	}
	return false
}
