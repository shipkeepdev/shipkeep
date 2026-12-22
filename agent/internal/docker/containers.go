package docker

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Container is the subset of an inspected container the agent relies on.
type Container struct {
	ID     string `json:"Id"`
	Name   string `json:"Name"`
	Config struct {
		Labels       map[string]string   `json:"Labels"`
		ExposedPorts map[string]struct{} `json:"ExposedPorts"`
		// Env holds secret values: read it for redaction only, never log or report it.
		Env []string `json:"Env"`
	} `json:"Config"`
	NetworkSettings struct {
		Networks map[string]struct {
			IPAddress string `json:"IPAddress"`
		} `json:"Networks"`
	} `json:"NetworkSettings"`
	State struct {
		Running  bool   `json:"Running"`
		Status   string `json:"Status"`
		ExitCode int    `json:"ExitCode"`
		// OOMKilled: the kernel killed a process of the container for memory since it started. The
		// container may still run.
		OOMKilled bool `json:"OOMKilled"`
		// StartedAt is when the container last started: it names a run of the container, whose
		// ID stays the same when it starts again.
		StartedAt string `json:"StartedAt"`
	} `json:"State"`
}

// ContainerConfig is the typed create body. Fields that could escape the sandbox (privileged
// mode, host namespaces, devices, bind mounts) do not exist in this struct and cannot be set.
type ContainerConfig struct {
	Image        string              `json:"Image"`
	Cmd          []string            `json:"Cmd,omitempty"`
	WorkingDir   string              `json:"WorkingDir,omitempty"`
	Env          []string            `json:"Env,omitempty"`
	User         string              `json:"User,omitempty"`
	Labels       map[string]string   `json:"Labels"`
	ExposedPorts map[string]struct{} `json:"ExposedPorts,omitempty"`
	StopTimeout  *int                `json:"StopTimeout,omitempty"`
	HostConfig   HostConfig          `json:"HostConfig"`
	// NetworkingConfig gives the container its address on a routed network (ADR 0034), or the names
	// it answers to on an ordinary one (ADR 0038).
	NetworkingConfig *NetworkingConfig `json:"NetworkingConfig,omitempty"`
}

// NetworkingConfig sets the container's endpoint on its network at creation.
type NetworkingConfig struct {
	EndpointsConfig map[string]EndpointSettings `json:"EndpointsConfig"`
}

// EndpointSettings is the part of an endpoint the agent sets: its fixed address and its names.
type EndpointSettings struct {
	IPAMConfig *EndpointIPAMConfig `json:"IPAMConfig,omitempty"`
	// Aliases are names Docker's DNS answers with the container's address, on that network only.
	Aliases []string `json:"Aliases,omitempty"`
}

// EndpointIPAMConfig is the fixed address of an endpoint.
type EndpointIPAMConfig struct {
	IPv4Address string `json:"IPv4Address,omitempty"`
}

// Address returns the fixed address the config gives the container on network, or the zero
// address when it gives none.
func (n *NetworkingConfig) Address(network string) netip.Addr {
	if n == nil {
		return netip.Addr{}
	}
	endpoint, ok := n.EndpointsConfig[network]
	if !ok || endpoint.IPAMConfig == nil {
		return netip.Addr{}
	}
	address, err := netip.ParseAddr(endpoint.IPAMConfig.IPv4Address)
	if err != nil {
		return netip.Addr{}
	}
	return address
}

// HostConfig carries only the confinement and resource settings the agent decides.
type HostConfig struct {
	NetworkMode    string            `json:"NetworkMode"`
	Mounts         []Mount           `json:"Mounts,omitempty"`
	DNS            []string          `json:"Dns,omitempty"`
	DNSSearch      []string          `json:"DnsSearch,omitempty"`
	DNSOptions     []string          `json:"DnsOptions,omitempty"`
	CapAdd         []string          `json:"CapAdd,omitempty"`
	SecurityOpt    []string          `json:"SecurityOpt"`
	ReadonlyRootfs bool              `json:"ReadonlyRootfs"`
	NanoCPUs       int64             `json:"NanoCpus,omitempty"`
	Memory         int64             `json:"Memory,omitempty"`
	ShmSize        int64             `json:"ShmSize,omitempty"`
	PidsLimit      int64             `json:"PidsLimit"`
	RestartPolicy  RestartPolicy     `json:"RestartPolicy"`
	IpcMode        string            `json:"IpcMode"`
	Init           bool              `json:"Init"`
	LogConfig      map[string]any    `json:"LogConfig,omitempty"`
	Tmpfs          map[string]string `json:"Tmpfs,omitempty"`
	// CgroupParent is a systemd slice with the systemd cgroup driver (ADR 0021).
	CgroupParent string `json:"CgroupParent,omitempty"`
	// OomScoreAdj is set only when the agent's configuration names one (ADR 0021).
	OomScoreAdj *int `json:"OomScoreAdj,omitempty"`
}

// Mount is a volume or tmpfs mount; the bind type is never produced by the agent.
type Mount struct {
	Type         string        `json:"Type"`
	Source       string        `json:"Source,omitempty"`
	Target       string        `json:"Target"`
	ReadOnly     bool          `json:"ReadOnly"`
	TmpfsOptions *TmpfsOptions `json:"TmpfsOptions,omitempty"`
}

// TmpfsOptions bound an in-memory mount.
type TmpfsOptions struct {
	SizeBytes int64 `json:"SizeBytes,omitempty"`
	Mode      int   `json:"Mode,omitempty"`
}

// RestartPolicy is Docker's restart policy.
type RestartPolicy struct {
	Name              string `json:"Name"`
	MaximumRetryCount int    `json:"MaximumRetryCount,omitempty"`
}

// Container inspects a container by name or id. Names starting with `sk-` cannot be confused with
// hexadecimal id prefixes.
func (c *Client) Container(ctx context.Context, ref string) (Container, error) {
	var container Container
	if err := c.do(ctx, http.MethodGet, "/containers/"+url.PathEscape(ref)+"/json", nil, &container); err != nil {
		return Container{}, err
	}
	return container, nil
}

// CreateContainer creates (never starts) a container named name.
func (c *Client) CreateContainer(ctx context.Context, name string, config ContainerConfig) (string, error) {
	var created struct {
		ID string `json:"Id"`
	}
	if err := c.do(ctx, http.MethodPost, "/containers/create?name="+url.QueryEscape(name), config, &created); err != nil {
		return "", err
	}
	return created.ID, nil
}

// startTimeout bounds a start. Docker answers once the container's process runs, after its mounts and
// its network: a busy daemon or a slow disk makes that longer than the other calls' 30 seconds.
const startTimeout = 3 * time.Minute

// Causes a refused start can be given (SPEC 3.4): the process of the container could not be run.
const (
	// CauseCommandNotFound: the command is not in the image, as a file or on its PATH.
	CauseCommandNotFound = "command_not_found"
	// CauseCommandNotExecutable: the command is a file the container may not run.
	CauseCommandNotExecutable = "command_not_executable"
)

// StartError is a start the daemon refused for a reason the agent can name, never its message.
type StartError struct{ cause string }

func (e *StartError) Error() string { return "docker start refused: " + e.cause }

// Cause is CauseCommandNotFound or CauseCommandNotExecutable.
func (e *StartError) Cause() string { return e.cause }

// StartContainer starts a created container; an already running one is left as is. A start refused
// because the container's command cannot run is a StartError.
func (c *Client) StartContainer(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()
	err := c.request(ctx, c.long, http.MethodPost, "/containers/"+url.PathEscape(id)+"/start", nil, nil)
	var refused *statusError
	if errors.As(err, &refused) {
		if cause := startCause(refused.message); cause != "" {
			return &StartError{cause: cause}
		}
	}
	return err
}

// startCause names why the runtime could not run a container's process, from the daemon's message
// (runc: `exec: "x": executable file not found in $PATH`, `exec: "/x": stat /x: no such file or
// directory`, `exec: "/x": permission denied`). Only the name leaves this function.
func startCause(message string) string {
	_, exec, found := strings.Cut(message, `exec: "`)
	switch {
	case !found:
		return ""
	case strings.Contains(exec, "executable file not found"), strings.Contains(exec, "no such file or directory"):
		return CauseCommandNotFound
	case strings.Contains(exec, "permission denied"):
		return CauseCommandNotExecutable
	}
	return ""
}

// StopContainer stops a container, killing it after timeout seconds.
func (c *Client) StopContainer(ctx context.Context, id string, timeout int) error {
	return c.do(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/stop?t="+strconv.Itoa(timeout), nil, nil)
}

// RemoveContainer force-removes a container, and its anonymous volumes when volumes is true.
func (c *Client) RemoveContainer(ctx context.Context, id string, volumes bool) error {
	query := url.Values{"force": {"true"}, "v": {strconv.FormatBool(volumes)}}
	return c.do(ctx, http.MethodDelete, "/containers/"+url.PathEscape(id)+"?"+query.Encode(), nil, nil)
}

// WaitContainer blocks until the container stops and returns its exit code.
func (c *Client) WaitContainer(ctx context.Context, id string) (int, error) {
	var result struct {
		StatusCode int `json:"StatusCode"`
	}
	request := c.long
	if err := c.request(ctx, request, http.MethodPost, "/containers/"+url.PathEscape(id)+"/wait?condition=not-running", nil, &result); err != nil {
		return 0, err
	}
	return result.StatusCode, nil
}
