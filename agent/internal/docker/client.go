// Package docker is a minimal, typed client for the Docker Engine API over the local Unix socket.
//
// It exposes only the calls the closed action list needs (CLAUDE.md rules 1 and 2): no exec, no
// build, no arbitrary endpoint. Request bodies are typed structs, names are validated by callers
// and path-escaped here, and response bodies are bounded.
package docker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// apiVersion is pinned: newer daemons keep serving it, and behavior never shifts silently.
const apiVersion = "v1.47"

const (
	maxBody      = 1 << 20
	maxPullLines = 100_000
	// ManagedLabel marks every resource the agent created; anything else is never modified.
	ManagedLabel = "sk.managed"
)

// ErrNotFound reports a missing network, image or volume.
var ErrNotFound = errors.New("docker resource not found")

// ErrConflict reports a request the daemon refuses in the resource's present state, such as the
// removal of a volume that a container mounts. The daemon's message stays here.
var ErrConflict = errors.New("status 409")

// Causes a failed pull can be given. The list is closed: what the agent reports about a failed
// pull names one of them, or nothing (SPEC 3.4).
const (
	// CauseRegistryDenied: the registry refused the pull. The image is private, the credentials
	// are wrong, or the repository does not exist (registries answer the same for all three).
	CauseRegistryDenied = "registry_denied"
	// CauseImageNotFound: the registry has no image with this name and digest.
	CauseImageNotFound = "image_not_found"
	// CauseRegistryUnreachable: no answer from the registry (name, route, timeout).
	CauseRegistryUnreachable = "registry_unreachable"
	// CauseRegistryUntrusted: the server does not trust the registry's certificate.
	CauseRegistryUntrusted = "registry_untrusted"
	// CauseRegistryRateLimited: the registry limits how many pulls it accepts from this server's
	// address or account, and the limit is reached.
	CauseRegistryRateLimited = "registry_rate_limited"
	// CauseRegistryUnavailable: the registry, or its token service, answered with a 5xx status.
	CauseRegistryUnavailable = "registry_unavailable"
	// CauseDiskFull: the server has no room left for the image.
	CauseDiskFull = "disk_full"
)

// maxDaemonMessage bounds how much of a daemon message is read to find a cause.
const maxDaemonMessage = 16 * 1024

// registryStatus5xx matches a 5xx answer of a registry as both image stores of Docker report it:
// "received unexpected HTTP status: 503 …" and "unexpected status from HEAD request to URL: 503 …".
// The space before the digits keeps a port or a digest from matching.
var registryStatus5xx = regexp.MustCompile(`unexpected (?:http )?status[^\n]*: 5[0-9]{2}\b`)

// PullError is a pull the daemon refused or could not finish. It carries a cause from the closed
// list above, or none, and never the daemon's message.
type PullError struct{ cause string }

func (e *PullError) Error() string {
	if e.cause == "" {
		return "docker pull failed"
	}
	return "docker pull failed: " + e.cause
}

// Cause is one of the Cause constants, or empty when the agent cannot name the failure.
func (e *PullError) Cause() string { return e.cause }

// pullCause reads the daemon's message about a failed pull and names its cause. Only the name
// leaves this function: the message can hold hosts, paths, tokens or credentials, and is dropped.
// The order matters. A full disk and an untrusted certificate are named before the network
// failures whose words their messages also contain. A network failure is named before a refusal:
// Docker reports a token service it cannot reach as "failed to authorize", and nothing was
// refused. A pull limit and a registry's own error are named before a refusal for the same reason.
// A refusal is named before a missing image, for registries that say both.
func pullCause(message string) string {
	if len(message) > maxDaemonMessage {
		message = message[:maxDaemonMessage]
	}
	text := strings.ToLower(message)
	holds := func(parts ...string) bool {
		for _, part := range parts {
			if strings.Contains(text, part) {
				return true
			}
		}
		return false
	}
	switch {
	case holds("no space left on device"):
		return CauseDiskFull
	case holds("x509:", "failed to verify certificate", "certificate signed by unknown authority", "certificate has expired", "certificate is not valid"):
		return CauseRegistryUntrusted
	case holds("no such host", "connection refused", "connection reset", "i/o timeout", "timeout exceeded", "deadline exceeded", "network is unreachable", "no route to host", "temporary failure in name resolution", "server misbehaving", "tls handshake timeout", "unexpected eof"):
		return CauseRegistryUnreachable
	case holds("toomanyrequests", "429 too many requests", "pull rate limit"):
		return CauseRegistryRateLimited
	case registryStatus5xx.MatchString(text):
		return CauseRegistryUnavailable
	case holds("unauthorized", "access denied", "denied:", "authentication required", "authorization fail", "failed to authorize", "forbidden", "no basic auth credentials"):
		return CauseRegistryDenied
	case holds("manifest unknown", "name unknown", "not found", "no such image"):
		return CauseImageNotFound
	}
	return ""
}

// Client talks to one local Docker daemon.
type Client struct {
	http *http.Client
	// long has no response-header timeout, for calls that answer only when a container exits.
	long *http.Client
	// dial opens a connection of its own, for an exec whose connection the daemon hands over.
	dial func(ctx context.Context) (net.Conn, error)
}

// New returns a client for a `unix:///path` host. Other schemes are refused (see config).
func New(host string) (*Client, error) {
	path, ok := strings.CutPrefix(host, "unix://")
	if !ok || path == "" || !strings.HasPrefix(path, "/") {
		return nil, errors.New("docker host must be a unix:// socket path")
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	dial := func(ctx context.Context) (net.Conn, error) { return dialer.DialContext(ctx, "unix", path) }
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial(ctx)
		},
		MaxIdleConns:          4,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	waiting := transport.Clone()
	waiting.ResponseHeaderTimeout = 0
	return &Client{http: &http.Client{Transport: transport}, long: &http.Client{Transport: waiting}, dial: dial}, nil
}

// Network is the subset of a network the agent relies on.
type Network struct {
	ID       string            `json:"Id"`
	Name     string            `json:"Name"`
	Labels   map[string]string `json:"Labels"`
	Options  map[string]string `json:"Options"`
	Internal bool              `json:"Internal"`
	IPAM     struct {
		Config []IPAMConfig `json:"Config"`
	} `json:"IPAM"`
}

// IPAMConfig is one address range of a network.
type IPAMConfig struct {
	Subnet  string `json:"Subnet"`
	Gateway string `json:"Gateway"`
}

// GatewayModeIPv4 is the bridge driver's option that selects NAT or routing for IPv4. It came with
// Docker 27.0 (API 1.46); a daemon without it, which would ignore it and create a NAT network,
// never sees it: the pinned apiVersion is newer, so such a daemon refuses every request first.
const GatewayModeIPv4 = "com.docker.network.bridge.gateway_mode_ipv4"

// enableIPv6 is the network option a daemon's default-network-opts may set to true.
const enableIPv6 = "com.docker.network.enable_ipv6"

// NetworkSpec describes a bridge network to create.
type NetworkSpec struct {
	Name     string
	Internal bool
	Labels   map[string]string
	// Subnet, when valid, makes a routed network (ADR 0034): no NAT and no masquerade, with Gateway
	// as the bridge's address.
	Subnet  netip.Prefix
	Gateway netip.Addr
}

// Routed reports whether the network was created in the routed IPv4 gateway mode with exactly
// subnet and gateway, and is not internal: an internal bridge would carry no traffic between
// servers.
func (n Network) Routed(subnet netip.Prefix, gateway netip.Addr) bool {
	return n.Options[GatewayModeIPv4] == "routed" && !n.Internal && len(n.IPAM.Config) == 1 &&
		n.IPAM.Config[0].Subnet == subnet.String() && n.IPAM.Config[0].Gateway == gateway.String()
}

// RoutedSubnet is the subnet of a network created in the routed IPv4 gateway mode with one address
// range, and false for any other network.
func (n Network) RoutedSubnet() (netip.Prefix, bool) {
	if n.Options[GatewayModeIPv4] != "routed" || len(n.IPAM.Config) != 1 {
		return netip.Prefix{}, false
	}
	subnet, err := netip.ParsePrefix(n.IPAM.Config[0].Subnet)
	if err != nil || !subnet.Addr().Is4() {
		return netip.Prefix{}, false
	}
	return subnet.Masked(), true
}

// Volume is the subset of a volume the agent relies on.
type Volume struct {
	Name   string            `json:"Name"`
	Labels map[string]string `json:"Labels"`
}

// Image is the subset of an image the agent relies on.
type Image struct {
	ID          string   `json:"Id"`
	RepoDigests []string `json:"RepoDigests"`
	// RepoTags are the names someone gave the image: the agent pulls by digest and never tags.
	RepoTags []string `json:"RepoTags"`
	Config   struct {
		// Volumes are the paths the image declares with VOLUME: Docker gives each one an anonymous
		// volume unless the container mounts something there.
		Volumes map[string]struct{} `json:"Volumes"`
	} `json:"Config"`
	RootFS struct {
		// Layers are the SHA-256 of the image's layers, uncompressed.
		Layers []string `json:"Layers"`
	} `json:"RootFS"`
}

// Auth is registry authentication for one pull; the password never leaves this process except
// in the X-Registry-Auth header sent to the local daemon.
type Auth struct {
	Server   string
	Username string
	Password secret.String
}

// NetworkByName returns the network whose name is exactly name. The Engine's inspect endpoint
// also matches id prefixes, so the agent lists by name and compares exactly.
func (c *Client) NetworkByName(ctx context.Context, name string) (Network, error) {
	filters, err := json.Marshal(map[string][]string{"name": {name}})
	if err != nil {
		return Network{}, fmt.Errorf("encode network filter: %w", err)
	}
	var networks []Network
	if err := c.do(ctx, http.MethodGet, "/networks?filters="+url.QueryEscape(string(filters)), nil, &networks); err != nil {
		return Network{}, err
	}
	for _, network := range networks {
		if network.Name == name {
			return network, nil
		}
	}
	return Network{}, ErrNotFound
}

// ManagedNetworks lists the networks that carry Shipkeep's label, whatever their name.
func (c *Client) ManagedNetworks(ctx context.Context) ([]Network, error) {
	filters, err := json.Marshal(map[string][]string{"label": {ManagedLabel + "=true"}})
	if err != nil {
		return nil, fmt.Errorf("encode network filter: %w", err)
	}
	var networks []Network
	if err := c.do(ctx, http.MethodGet, "/networks?filters="+url.QueryEscape(string(filters)), nil, &networks); err != nil {
		return nil, err
	}
	return networks, nil
}

// networkID is a network's full id, as Docker lists it: removing by id never matches a prefix or a
// name.
var networkID = regexp.MustCompile(`^[0-9a-f]{64}$`)

// errNetworkID refuses to remove a network by anything but its full id.
var errNetworkID = errors.New("docker: a network is removed by its full id")

// RemoveNetwork removes the network whose full id is id. Docker refuses one that a running
// container is attached to.
func (c *Client) RemoveNetwork(ctx context.Context, id string) error {
	if !networkID.MatchString(id) {
		return errNetworkID
	}
	return c.do(ctx, http.MethodDelete, "/networks/"+id, nil, nil)
}

// CreateNetwork creates the bridge network spec describes.
func (c *Client) CreateNetwork(ctx context.Context, spec NetworkSpec) (string, error) {
	body := map[string]any{"Name": spec.Name, "Driver": "bridge", "Internal": spec.Internal, "Labels": spec.Labels, "CheckDuplicate": true}
	if spec.Subnet.IsValid() {
		body["IPAM"] = map[string]any{"Driver": "default", "Config": []IPAMConfig{{Subnet: spec.Subnet.String(), Gateway: spec.Gateway.String()}}}
		// IPv6 off, whatever the daemon's default-network-opts: the private network and its
		// firewall are IPv4 (ADR 0034), and Routed expects the one IPv4 range.
		body["Options"] = map[string]string{GatewayModeIPv4: "routed", enableIPv6: "false"}
	} else {
		// NAT, whatever the daemon's default-network-opts: a plain network is never taken for a
		// routed one, nor refused as one when it is ensured again.
		body["Options"] = map[string]string{GatewayModeIPv4: "nat"}
	}
	var created struct {
		ID string `json:"Id"`
	}
	if err := c.do(ctx, http.MethodPost, "/networks/create", body, &created); err != nil {
		return "", err
	}
	return created.ID, nil
}

// Volume returns the volume named exactly name.
func (c *Client) Volume(ctx context.Context, name string) (Volume, error) {
	var volume Volume
	if err := c.do(ctx, http.MethodGet, "/volumes/"+url.PathEscape(name), nil, &volume); err != nil {
		return Volume{}, err
	}
	if volume.Name != name {
		return Volume{}, ErrNotFound
	}
	return volume, nil
}

// CreateVolume creates a local volume carrying labels.
func (c *Client) CreateVolume(ctx context.Context, name string, labels map[string]string) error {
	body := map[string]any{"Name": name, "Driver": "local", "Labels": labels}
	return c.do(ctx, http.MethodPost, "/volumes/create", body, &Volume{})
}

// RemoveVolume removes the volume named name. ErrConflict when a container still uses it, stopped
// or not: the daemon never takes a volume from a container.
func (c *Client) RemoveVolume(ctx context.Context, name string) error {
	return c.do(ctx, http.MethodDelete, "/volumes/"+url.PathEscape(name), nil, nil)
}

// Proxies are the proxy settings the daemon applies to its registry traffic, as it reports them
// once daemon.json and its environment are combined.
type Proxies struct {
	HTTP  string `json:"HttpProxy"`
	HTTPS string `json:"HttpsProxy"`
	No    string `json:"NoProxy"`
}

// Proxies reads the daemon's proxy settings from GET /info.
func (c *Client) Proxies(ctx context.Context) (Proxies, error) {
	var info Proxies
	if err := c.do(ctx, http.MethodGet, "/info", nil, &info); err != nil {
		return Proxies{}, err
	}
	return info, nil
}

// CgroupDriver is how the daemon makes the cgroups of its containers: systemd or cgroupfs. Only the
// first takes a slice as a container's CgroupParent.
func (c *Client) CgroupDriver(ctx context.Context) (string, error) {
	var info struct {
		CgroupDriver string `json:"CgroupDriver"`
	}
	if err := c.do(ctx, http.MethodGet, "/info", nil, &info); err != nil {
		return "", err
	}
	return info.CgroupDriver, nil
}

// Image inspects a local image by reference.
func (c *Client) Image(ctx context.Context, ref string) (Image, error) {
	var image Image
	if err := c.do(ctx, http.MethodGet, "/images/"+url.PathEscape(ref)+"/json", nil, &image); err != nil {
		return Image{}, err
	}
	return image, nil
}

// imageID is an image's full id: filtering by it never matches a name or a prefix.
var imageID = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// ImageUsed says whether a container, running or not and whoever made it, comes from the image whose
// full id is id, or from an image built on it.
func (c *Client) ImageUsed(ctx context.Context, id string) (bool, error) {
	if !imageID.MatchString(id) {
		return false, errors.New("docker: an image's containers are found by its full id")
	}
	// One container is enough to know, and keeps the answer small.
	query := url.Values{"all": {"true"}, "limit": {"1"}, "filters": {`{"ancestor":["` + id + `"]}`}}
	var containers []ContainerSummary
	if err := c.do(ctx, http.MethodGet, "/containers/json?"+query.Encode(), nil, &containers); err != nil {
		return false, err
	}
	return len(containers) > 0, nil
}

// pinnedImage is a reference by digest: RemoveImage takes nothing else, so that neither a tag nor an
// image id, under which an image goes whole with its other names, ever reaches DELETE.
var pinnedImage = regexp.MustCompile(`^[^@\s]+@sha256:[0-9a-f]{64}$`)

// RemoveImage removes the image named ref, a repository and a digest, and the layers nothing else
// uses. Never by force: ErrConflict when a container uses it, stopped or not, or when another image is
// built on it. Never its parents either (noprune), which may be someone else's.
func (c *Client) RemoveImage(ctx context.Context, ref string) error {
	if !pinnedImage.MatchString(ref) {
		return errors.New("docker: an image is removed by its repository and digest")
	}
	query := url.Values{"force": {"false"}, "noprune": {"true"}}
	// Docker answers once the files are deleted, which a slow disk makes last: ctx bounds it.
	return c.request(ctx, c.long, http.MethodDelete, "/images/"+url.PathEscape(ref)+"?"+query.Encode(), nil, nil)
}

// PullImage pulls repository@digest. The daemon streams JSON progress; an error object anywhere in
// the stream, or an error answer, fails the pull with a *PullError: a cause from a closed list,
// never the daemon's text.
func (c *Client) PullImage(ctx context.Context, repository, digest string, auth *Auth) error {
	query := url.Values{"fromImage": {repository}, "tag": {digest}}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://docker/"+apiVersion+"/images/create?"+query.Encode(), nil)
	if err != nil {
		return fmt.Errorf("build pull request: %w", err)
	}
	if auth != nil {
		header, err := json.Marshal(map[string]string{"username": auth.Username, "password": auth.Password.Expose(), "serveraddress": auth.Server})
		if err != nil {
			return fmt.Errorf("encode registry auth: %w", err)
		}
		request.Header.Set("X-Registry-Auth", base64.URLEncoding.EncodeToString(header))
	}
	response, err := c.http.Do(request)
	if err != nil {
		return fmt.Errorf("docker pull: %w", err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if response.StatusCode/100 != 2 {
		var problem struct {
			Message string `json:"message"`
		}
		// A body that is too long or not JSON simply names no cause.
		body, _ := io.ReadAll(io.LimitReader(response.Body, maxDaemonMessage))
		_ = json.Unmarshal(body, &problem)
		cause := pullCause(problem.Message)
		// The daemon answers 404 for an image the registry does not have, and says nothing more.
		if cause == "" && response.StatusCode == http.StatusNotFound {
			cause = CauseImageNotFound
		}
		return &PullError{cause: cause}
	}
	scanner := bufio.NewScanner(response.Body)
	scanner.Buffer(make([]byte, 64*1024), 64*1024)
	for lines := 0; scanner.Scan(); lines++ {
		if lines >= maxPullLines {
			return errors.New("docker pull: progress stream too long")
		}
		var event struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(scanner.Bytes(), &event) == nil && event.Error != "" {
			return &PullError{cause: pullCause(event.Error)}
		}
	}
	if err := scanner.Err(); err != nil {
		// A line longer than the buffer is a daemon message too long to read a cause from.
		if errors.Is(err, bufio.ErrTooLong) {
			return &PullError{}
		}
		return fmt.Errorf("docker pull stream: %w", err)
	}
	return nil
}

func (c *Client) do(ctx context.Context, method, path string, body, out any) error {
	return c.request(ctx, c.http, method, path, body, out)
}

func (c *Client) request(ctx context.Context, client *http.Client, method, path string, body, out any) error {
	return c.requestUpTo(ctx, maxBody, client, method, path, body, out)
}

// requestUpTo is request for an answer that may be larger than maxBody, up to limit.
func (c *Client) requestUpTo(ctx context.Context, limit int, client *http.Client, method, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode docker request: %w", err)
		}
		reader = bytes.NewReader(data)
	}
	request, err := http.NewRequestWithContext(ctx, method, "http://docker/"+apiVersion+path, reader)
	if err != nil {
		return fmt.Errorf("build docker request: %w", err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("docker %s: %w", method, err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	data, err := io.ReadAll(io.LimitReader(response.Body, int64(limit)+1))
	if err != nil {
		return fmt.Errorf("read docker response: %w", err)
	}
	if len(data) > limit {
		return errors.New("docker response too large")
	}
	switch {
	case response.StatusCode == http.StatusNotFound:
		return ErrNotFound
	case response.StatusCode == http.StatusConflict:
		return fmt.Errorf("docker %s: %w", method, ErrConflict)
	case response.StatusCode == http.StatusNotModified:
		// Start of a running or stop of a stopped container: already in the wanted state.
		return nil
	case response.StatusCode/100 != 2:
		// The daemon's message can contain paths or registry details: report the status only.
		return fmt.Errorf("docker %s: status %d", method, response.StatusCode)
	case out == nil || len(data) == 0:
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("decode docker response: %w", err)
	}
	return nil
}

// DockerVersion returns the daemon's version string.
func (c *Client) DockerVersion(ctx context.Context) (string, error) {
	var version struct {
		Version string `json:"Version"`
	}
	if err := c.do(ctx, http.MethodGet, "/version", nil, &version); err != nil {
		return "", err
	}
	return version.Version, nil
}
