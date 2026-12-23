package actions

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Prober reaches one container address. Tests substitute a fake.
type Prober interface {
	HTTP(ctx context.Context, address netip.AddrPort, path string) error
	TCP(ctx context.Context, address netip.AddrPort) error
}

// NetworkProber probes over the host's container networks; it never follows redirects and reads
// at most 4 KiB of a response.
type NetworkProber struct{}

// HTTP accepts any 2xx or 3xx status.
func (NetworkProber) HTTP(ctx context.Context, address netip.AddrPort, path string) error {
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address.String()+path, nil)
	if err != nil {
		return fmt.Errorf("build probe: %w", err)
	}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("probe: %w", err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 400 {
		return probeStatusError{code: response.StatusCode}
	}
	return nil
}

// probeStatusError is an HTTP answer outside 2xx and 3xx.
type probeStatusError struct{ code int }

func (e probeStatusError) Error() string { return fmt.Sprintf("probe status %d", e.code) }

// TCP succeeds when a connection opens.
func (NetworkProber) TCP(ctx context.Context, address netip.AddrPort) error {
	connection, err := (&net.Dialer{}).DialContext(ctx, "tcp", address.String())
	if err != nil {
		return fmt.Errorf("probe: %w", err)
	}
	return connection.Close() //nolint:wrapcheck // closing a probe connection
}

type healthPolicy struct {
	path                            string
	port                            uint32
	interval, timeout, start, limit time.Duration
	healthy                         int
	// unhealthy is how many probes in a row may fail; zero is as many as the deadline leaves time for.
	unhealthy int
}

var errUnhealthy = errors.New("container is unhealthy")

// Causes a failed health check can be given (SPEC 3.4), from what the last probe met.
const (
	causeHealthExited      = "health_exited"
	causeHealthRefused     = "health_refused"
	causeHealthTimeout     = "health_timeout"
	causeHealthNotFound    = "health_not_found"
	causeHealthClientError = "health_client_error"
	causeHealthServerError = "health_server_error"
	causeHealthNoPort      = "health_no_port"
	// causeHealthUnsteady: the last probe passed, but not as many times in a row as asked before
	// the deadline.
	causeHealthUnsteady = "health_unsteady"
	// The container's init (tini, HostConfig.Init) could not run the command, and exited as a
	// shell does: 127 when it is not in the image, 126 when it may not be run.
	causeCommandNotFound      = "command_not_found"
	causeCommandNotExecutable = "command_not_executable"
)

// usualPorts are where applications listen most often, by the defaults of their frameworks and
// servers. When nothing answers on the port a health check reaches, the agent looks at these on the
// same container, so that the failure can name the port that does (ADR 0039, section 4). The list
// is closed: each port has its cause and its fixed text.
var usualPorts = [...]uint16{80, 3000, 4000, 4321, 5000, 8000, 8080, 8888}

// How long the agent waits for each of them: they are on this server.
const usualPortTimeout = time.Second

func causeHealthRefusedButOn(port uint16) string {
	return causeHealthRefused + "_" + strconv.Itoa(int(port))
}

// withPortTexts adds the text of each usual port that answers in place of the one checked.
func withPortTexts(texts map[string]string) map[string]string {
	for _, port := range usualPorts {
		texts[causeHealthRefusedButOn(port)] = fmt.Sprintf("%s; port %d does", texts[causeHealthRefused], port)
	}
	return texts
}

// refusedCause is why nothing answers on a port: the cause that names the first usual port of the
// same container that does answer, or the one that names none.
func refusedCause(ctx context.Context, prober Prober, checked netip.AddrPort) string {
	for _, port := range usualPorts {
		if port == checked.Port() {
			continue
		}
		attempt, stop := context.WithTimeout(ctx, usualPortTimeout)
		err := prober.TCP(attempt, netip.AddrPortFrom(checked.Addr(), port))
		stop()
		if err == nil {
			return causeHealthRefusedButOn(port)
		}
	}
	return causeHealthRefused
}

// down tells whether a container's process ended: stopped, restarting, or started again by Docker
// since it had restarts.
func down(container docker.Container, restarts int) bool {
	return !container.State.Running || container.State.Restarting || container.RestartCount > restarts
}

// stoppedCause is why a container that stopped did not become healthy, from its exit code.
func stoppedCause(exitCode int) string {
	switch exitCode {
	case 127:
		return causeCommandNotFound
	case 126:
		return causeCommandNotExecutable
	}
	return causeHealthExited
}

// How long, and how often, the agent looks for the end of a container Docker has started again.
const (
	restartedWait  = 2 * time.Second
	restartedEvery = 50 * time.Millisecond
)

// lastExitCode is the exit code a container that went down ended with. Once Docker has started it
// again, its state is the new process's and says 0: a process that ends at once, such as a command
// that is not in the image, soon says it again. 0 when it runs on, or can no longer be read.
func lastExitCode(ctx context.Context, engine Engine, ref string, container docker.Container) int {
	ctx, cancel := context.WithTimeout(ctx, restartedWait)
	defer cancel()
	ticker := time.NewTicker(restartedEvery)
	defer ticker.Stop()
	for container.State.Running && !container.State.Restarting {
		select {
		case <-ctx.Done():
			return 0
		case <-ticker.C:
		}
		current, err := managed(ctx, engine, ref)
		if err != nil {
			return 0
		}
		container = current
	}
	return container.State.ExitCode
}

// unhealthyError is errUnhealthy with the cause of the last failed probe, when the agent can name it.
type unhealthyError struct{ cause string }

func (e unhealthyError) Error() string { return errUnhealthy.Error() }
func (e unhealthyError) Unwrap() error { return errUnhealthy }

// Cause is the code the journal keeps and the dispatcher turns into a fixed text; empty when the
// last probe met something the agent does not name.
func (e unhealthyError) Cause() string { return e.cause }

// probeCause names why one probe failed: its HTTP status, nothing listening, or no answer in time.
func probeCause(err error) string {
	var status probeStatusError
	var timeout interface{ Timeout() bool }
	switch {
	case errors.As(err, &status) && status.code == http.StatusNotFound:
		return causeHealthNotFound
	case errors.As(err, &status) && status.code >= http.StatusInternalServerError:
		return causeHealthServerError
	case errors.As(err, &status):
		return causeHealthClientError
	case errors.Is(err, syscall.ECONNREFUSED):
		return causeHealthRefused
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return causeHealthTimeout
	}
	return ""
}

// healthCheck probes a managed container until it is healthy, unhealthy or out of time.
func healthCheck(engine Engine, prober Prober, action *agentv1.HealthCheck) (journal.Plan, error) {
	ref := action.GetContainerId()
	policy, err := parseHealth(action.GetSpec(), action.GetDeadline())
	if !containerRef.MatchString(ref) || err != nil || prober == nil {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "health-check-v1", Steps: []journal.Step{{
		Name:      "probe",
		RetrySafe: true,
		// Probes and reads only, for up to 30 minutes: the server's other actions go on meanwhile.
		Waits: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			container, err := managed(ctx, engine, ref)
			if errors.Is(err, docker.ErrNotFound) {
				return journal.Outcome{}, errMissing
			}
			if err != nil {
				return journal.Outcome{}, err
			}
			// Stopped already, or restarting by its restart policy, it has no address to probe either.
			if down(container, container.RestartCount) {
				return journal.Outcome{}, unhealthyError{cause: stoppedCause(container.State.ExitCode)}
			}
			address, err := probeAddress(container, policy.port)
			if err != nil {
				return journal.Outcome{}, err
			}
			// A container that stopped will not become healthy: no need to wait for the threshold.
			stopped := func(ctx context.Context) (bool, int) {
				current, err := managed(ctx, engine, ref)
				if errors.Is(err, docker.ErrNotFound) {
					return true, 0
				}
				if err != nil || !down(current, container.RestartCount) {
					return false, 0
				}
				return true, lastExitCode(ctx, engine, ref, current)
			}
			outcome, err := probeUntil(ctx, prober, address, policy, stopped)
			var failure unhealthyError
			if errors.As(err, &failure) && failure.cause == causeHealthRefused {
				return outcome, unhealthyError{cause: refusedCause(ctx, prober, address)}
			}
			return outcome, err
		},
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

func probeUntil(ctx context.Context, prober Prober, address netip.AddrPort, policy healthPolicy, stopped func(context.Context) (bool, int)) (journal.Outcome, error) {
	ctx, cancel := context.WithTimeout(ctx, policy.limit)
	defer cancel()
	wait := policy.start
	successes, failures := 0, 0
	// What the last failed probe met, when the agent can name it; no answer in time until one fails.
	cause := causeHealthTimeout
	for {
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return journal.Outcome{}, unhealthyError{cause: cause}
		case <-timer.C:
		}
		wait = policy.interval
		attempt, stop := context.WithTimeout(ctx, policy.timeout)
		var err error
		if policy.path != "" {
			err = prober.HTTP(attempt, address, policy.path)
		} else {
			err = prober.TCP(attempt, address)
		}
		stop()
		if ctx.Err() != nil && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
			// The deadline ended this probe: what the probes before it met stands. An answer it
			// got, such as a 503, still counts.
			return journal.Outcome{}, unhealthyError{cause: cause}
		}
		if err == nil {
			// What the probes met so far no longer holds: it answers, only not yet steadily.
			successes, failures, cause = successes+1, 0, causeHealthUnsteady
			if successes >= policy.healthy {
				return journal.Outcome{ExitCode: int32(successes)}, nil
			}
			continue
		}
		successes, failures = 0, failures+1
		if down, exitCode := stopped(ctx); down {
			return journal.Outcome{}, unhealthyError{cause: stoppedCause(exitCode)}
		}
		cause = probeCause(err)
		if policy.unhealthy > 0 && failures >= policy.unhealthy {
			return journal.Outcome{}, unhealthyError{cause: cause}
		}
	}
}

// probeAddress picks the container's private address and its probed port.
func probeAddress(container docker.Container, port uint32) (netip.AddrPort, error) {
	names := make([]string, 0, len(container.NetworkSettings.Networks))
	for name := range container.NetworkSettings.Networks {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		address, err := netip.ParseAddr(container.NetworkSettings.Networks[name].IPAddress)
		// Only container networks: never loopback, link-local (cloud metadata) or public hosts.
		if err != nil || !address.IsPrivate() {
			continue
		}
		// The port the spec declared, when the agent recorded one: the image may expose others.
		if port == 0 {
			if value, err := strconv.ParseUint(container.Config.Labels[ProbePortLabel], 10, 16); err == nil && value != 0 {
				port = uint32(value)
			}
		}
		if port == 0 {
			tcp := []string{}
			for exposed := range container.Config.ExposedPorts {
				if number, ok := strings.CutSuffix(exposed, "/tcp"); ok {
					tcp = append(tcp, number)
				}
			}
			if len(tcp) != 1 {
				return netip.AddrPort{}, causeError{cause: causeHealthNoPort}
			}
			value, err := strconv.ParseUint(tcp[0], 10, 16)
			if err != nil || value == 0 {
				return netip.AddrPort{}, errors.New("invalid exposed port")
			}
			port = uint32(value)
		}
		return netip.AddrPortFrom(address, uint16(port)), nil
	}
	return netip.AddrPort{}, errors.New("container has no private address")
}

func parseHealth(spec *agentv1.HealthCheckSpec, deadline *durationpb.Duration) (healthPolicy, error) {
	policy := healthPolicy{interval: 5 * time.Second, timeout: 2 * time.Second, limit: 5 * time.Minute, healthy: 1, unhealthy: 3}
	switch probe := spec.GetProbe().(type) {
	case *agentv1.HealthCheckSpec_HttpPath:
		if !strings.HasPrefix(probe.HttpPath, "/") || strings.HasPrefix(probe.HttpPath, "//") || len(probe.HttpPath) > 2048 ||
			strings.ContainsAny(probe.HttpPath, " #\\") || !printable(probe.HttpPath, 2048) {
			return policy, errInput
		}
		policy.path = probe.HttpPath
	case *agentv1.HealthCheckSpec_TcpPort:
		if probe.TcpPort == 0 || probe.TcpPort > 65535 {
			return policy, errInput
		}
		policy.port = probe.TcpPort
		// A port nothing has opened yet is an application that starts, not one that fails: unless
		// told how many failures are too many, wait for it until the deadline.
		policy.unhealthy = 0
	default:
		return policy, errInput
	}
	for _, field := range []struct {
		value    *durationpb.Duration
		target   *time.Duration
		min, max time.Duration
	}{
		{spec.GetInterval(), &policy.interval, time.Second, time.Minute},
		{spec.GetTimeout(), &policy.timeout, 100 * time.Millisecond, time.Minute},
		{spec.GetStartPeriod(), &policy.start, 0, 10 * time.Minute},
		{deadline, &policy.limit, time.Second, 30 * time.Minute},
	} {
		if field.value == nil {
			continue
		}
		duration := field.value.AsDuration()
		if field.value.CheckValid() != nil || duration < field.min || duration > field.max {
			return policy, errInput
		}
		*field.target = duration
	}
	if healthy := spec.GetHealthyThreshold(); healthy != 0 {
		if healthy > 10 {
			return policy, errInput
		}
		policy.healthy = int(healthy)
	}
	if unhealthy := spec.GetUnhealthyThreshold(); unhealthy != 0 {
		if unhealthy > 10 {
			return policy, errInput
		}
		policy.unhealthy = int(unhealthy)
	}
	if policy.timeout > policy.interval {
		return policy, errInput
	}
	return policy, nil
}

func healthResult(outcome journal.Outcome) *agentv1.ActionResult {
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_HealthCheck{HealthCheck: &agentv1.HealthCheckResult{
		Healthy: true, ConsecutiveSuccesses: uint32(max(outcome.ExitCode, 0)),
	}}}
}
