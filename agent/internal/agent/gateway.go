package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/actions"
	"github.com/shipkeepdev/shipkeep/agent/internal/builddisk"
	"github.com/shipkeepdev/shipkeep/agent/internal/buildkit"
	"github.com/shipkeepdev/shipkeep/agent/internal/caddy"
	"github.com/shipkeepdev/shipkeep/agent/internal/certwatch"
	"github.com/shipkeepdev/shipkeep/agent/internal/config"
	"github.com/shipkeepdev/shipkeep/agent/internal/confirm"
	"github.com/shipkeepdev/shipkeep/agent/internal/credentials"
	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/gateway"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/logship"
	"github.com/shipkeepdev/shipkeep/agent/internal/metrics"
	"github.com/shipkeepdev/shipkeep/agent/internal/privnet"
	"github.com/shipkeepdev/shipkeep/agent/internal/reporting"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/upgrade"
	"github.com/shipkeepdev/shipkeep/agent/internal/volumesize"
	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	"github.com/shipkeepdev/shipkeep/lib/buildinfo"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

func (a *Agent) runGateway(ctx context.Context, store *journal.Store, engine *docker.Client, router *caddy.Client, routes *actions.RouteBook, boot *startup, restart *restarter, key wireguard.Key, mesh *wireguard.Mesh, network *privnet.Network) error {
	if ctx.Err() != nil {
		return nil // Parent cancellation is a clean shutdown.
	}
	name := a.cfg.Node.Name
	if name == "" {
		hostname, err := os.Hostname()
		if err != nil {
			return fmt.Errorf("read node hostname: %w", err)
		}
		name = hostname
	}
	// Capacity facts (CPU, memory, disk) feed scheduling (SPEC 6); the configured name wins.
	reservation := actions.Reservation{CPUMillis: a.cfg.Node.Reservation.CPUMillis, MemoryBytes: a.cfg.Node.Reservation.MemoryBytes, Role: nodeRole(a.cfg.Node.Role)}
	facts := actions.Facts(ctx, a.cfg.Paths.StateDir, engine, reservation)
	facts.Hostname = name
	// The node's WireGuard public key, empty when it has none (ADR 0033).
	wireguardPublicKey := key.PublicKey()
	bundle, err := credentials.Load(a.cfg.Paths.StateDir, a.cfg.ControlPlane.CAFingerprint)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if errors.Is(err, os.ErrNotExist) {
		path := a.cfg.ControlPlane.JoinTokenFile
		if path == "" {
			if !a.cfg.Dev {
				return errors.New("enrollment requires control_plane.join_token_file")
			}
			a.logger.Warn("agent is not enrolled; configure a private join-token file")
			<-ctx.Done()
			return nil
		}
		token, err := readJoinToken(path)
		if err != nil {
			return err
		}
		bundle, err = gateway.Enroll(ctx, a.endpoint(), a.cfg.ControlPlane.CAFingerprint, a.cfg.Dev, token, facts, buildinfo.Version, wireguardPublicKey)
		if err != nil {
			return err
		}
		if err := bundle.Save(a.cfg.Paths.StateDir); err != nil {
			return err
		}
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("remove consumed join-token file: %w", err)
		}
		a.logger.Info("agent enrolled", "node_id", bundle.NodeID)
	}
	epoch := bundle.LeaseEpoch
	confirmations, err := confirm.NewVerifier(bundle.ConfirmationPublicKey, bundle.OrganizationID, store)
	if err != nil {
		return err
	}
	// The certificates Caddy serves, read on loopback and reported with the state (PLAN M3.6b2).
	certificates := &certwatch.Watcher{Hosts: router, Logger: a.logger, Address: "127.0.0.1:443", Interval: time.Minute, Refresh: 10 * time.Minute}
	if ownsCaddy(a.cfg.Node.Role) {
		watchCtx, stopWatching := context.WithCancel(ctx)
		watched := make(chan struct{})
		go func() {
			defer close(watched)
			certificates.Run(watchCtx)
		}()
		defer func() {
			stopWatching()
			<-watched
		}()
		// Secures the routes an older agent wrote, without waiting for the next deployment. Caddy
		// may still be starting, so it is retried until it succeeds; it stops with this gateway run.
		secureCtx, stopSecuring := context.WithCancel(ctx)
		secured := make(chan struct{})
		go func() {
			defer close(secured)
			secureRoutesUntilDone(secureCtx, router, a.logger, time.Second, time.Minute)
		}()
		defer func() {
			stopSecuring()
			<-secured
		}()
	}
	// What the volumes hold and what the disk has left, measured apart and reported with the state
	// (ADR 0038). A machine without applications has no volume of the agent's to measure.
	builds := builddisk.Disk{Image: builddisk.Image, Mount: builddisk.Mount}
	volumes := &volumesize.Watcher{Engine: engine, Logger: a.logger, Disk: volumesize.FileSystem, Builds: builds.On}
	if ownsCaddy(a.cfg.Node.Role) {
		measureCtx, stopMeasuring := context.WithCancel(ctx)
		measured := make(chan struct{})
		go func() {
			defer close(measured)
			volumes.Run(measureCtx)
		}()
		defer func() {
			stopMeasuring()
			<-measured
		}()
	}
	// Facts are read when the result is built, after the action's context ended.
	collectFacts := actions.FactsHandler(a.cfg.Paths.StateDir, engine, reservation) //nolint:contextcheck // see above
	options := []actions.Option{
		actions.WithWorkloads(actions.Workloads{Slice: a.cfg.Docker.WorkloadsSlice, OOMScoreAdj: a.cfg.Docker.WorkloadsOOMScoreAdj}),
		// The reconciler follows the containers of each route (ADR 0017).
		actions.WithRouteBook(routes),
		// Start, stop and remove share each container's lock with the reconciler (#678).
		actions.WithIntentLocks(&a.locks),
		// An old image stays when a pull asked for after its removal wanted it (ADR 0030).
		actions.WithPulls(store),
		// The agent replaces its own binary with a verified release (ADR 0028).
		actions.WithUpgrader(actions.Upgrader{
			Version: buildinfo.Version, Arch: runtime.GOARCH, Binary: upgrade.BinaryPath,
			StateDir: a.cfg.Paths.StateDir, UnitFile: actions.UnitFile,
			Client: upgrade.Client(), Verify: upgrade.Verify, Restart: restart.request,
		}),
		// And hands a verified release to the control plane's machine, when it is this one.
		actions.WithControlPlaneUpgrader(actions.ControlPlaneUpgrader{
			Here:     a.cfg.Node.Role == config.RoleControlPlane || a.cfg.Node.Role == config.RoleControlPlaneOnly,
			Requests: actions.ControlPlaneRequests, Answers: actions.ControlPlaneAnswers,
			Client: upgrade.Client(), Verify: upgrade.Verify,
		}),
	}
	if host := a.cfg.ControlPlane.Route.Host; host != "" {
		// No application may take the control plane's name (ADR 0021).
		options = append(options, actions.WithReservedHosts(host))
	}
	if a.cfg.Dev {
		// A development machine has no egress proxy in front of its Docker daemon (ADR 0023).
		a.logger.Warn("development mode: image pulls do not require the egress proxy")
		options = append(options, actions.WithoutEgressCheck())
	}
	// Exec sessions in managed containers, with their frames on an ExecStream (SPEC 3.1).
	streams := &gateway.Streams{}
	sessions := actions.NewExecSessions()
	// Sessions end with this gateway run, each saying so, before the journal closes.
	defer sessions.Close()
	options = append(options, actions.WithExec(actions.DockerExec(engine), execStreams{streams}, sessions))
	// The logins of managed databases, set by the engine's own client in its container (ADR 0038).
	options = append(options, actions.WithDatabases(actions.DockerExec(engine)))
	// Their backups, encrypted here and sent to the user's bucket, with addresses the control plane
	// signs on this session's connection (ADR 0038, section 6).
	networks, err := a.cfg.Backup.Networks()
	if err != nil {
		return fmt.Errorf("backup networks: %w", err) // Validate refused them before
	}
	options = append(options, actions.WithBackups(transfer.New(streams, a.logger, networks...)), actions.WithVolumes(engine))
	// Builds with the server's rootless BuildKit (ADR 0030), in their own lane (ADR 0032). Their
	// output goes on the log stream, never to the agent's own log, and so does release tasks'.
	buildOutput := logship.NewBuildOutput()
	options = append(options, actions.WithTaskLines(buildOutput))
	// The key of the applications' build cache namespaces, the agent's own. Without it, builds
	// fail and say so; everything else runs.
	cacheSecret, err := buildkit.LoadCacheSecret(filepath.Join(a.cfg.Paths.StateDir, "build-cache.key"))
	if err != nil {
		a.logger.Error("builds disabled: no build cache key", "error", err)
	}
	// A build runs while the server's disk has room for it: the applications and the databases share
	// that disk, and come first.
	options = append(options, actions.WithBuilds(builddisk.Guard{Measure: builds.Measure, Builder: buildkit.Client{
		Address: "unix://" + a.cfg.Build.Socket,
		// Railpack reads the repository from the builds' filesystem, for the build's time (ADR 0030).
		WorkDir:     a.cfg.Build.WorkDir,
		CacheSecret: cacheSecret,
	}}, buildOutput))
	// Node, container and route metrics, sent on the stream when the control plane accepts them.
	sampler := &metrics.Sampler{Containers: engine, Proc: "/proc", Sys: "/sys", Logger: a.logger}
	if ownsCaddy(a.cfg.Node.Role) {
		sampler.Requests = router
	} else {
		options = append(options, actions.ControlPlaneOnly())
	}
	// The peer sets of the node's organization (ADR 0033), on a server that has its key.
	peerListVersion := func() uint64 { return 0 }
	if mesh != nil && !key.IsZero() {
		options = append(options, actions.WithMesh(mesh))
		peerListVersion = mesh.Version
	}
	// The private network of ADR 0034, on a server that joins the mesh.
	privateNetworkVersion := func() uint64 { return 0 }
	privateNetworkUnready := func() string { return gateway.NoPrivateNetwork }
	if network != nil {
		options = append(options, actions.WithPrivateNetwork(network))
		privateNetworkVersion, privateNetworkUnready = network.Version, network.Unready
	}
	dispatcher := &actions.Dispatcher{Journal: store, Handlers: actions.Registry(engine, confirmations, router, store, collectFacts, options...), Epoch: func() uint64 { return epoch }}
	runner := gateway.Runner{
		Endpoint: a.endpoint(), StateDir: a.cfg.Paths.StateDir, Version: buildinfo.Version, Facts: facts, Logger: a.logger, Actions: dispatcher,
		WireGuardPublicKey: wireguardPublicKey, PeerListVersion: peerListVersion, PrivateNetworkVersion: privateNetworkVersion, PrivateNetworkUnready: privateNetworkUnready, Metrics: sampler.Sample,
		Connected: boot.connected,
		Sent:      restart.delivered,
		Streams:   streams,
		Logs:      shipLogs(streams, &logship.Shipper{Engine: engine, Cursors: store, Logger: a.logger, Builds: buildOutput}, a.logger),
		Report: func(ctx context.Context) (*agentv1.StateReport, error) {
			reasons, err := store.StopReasons(ctx)
			if err != nil {
				return nil, err
			}
			report, err := reporting.SnapshotWithReasons(ctx, engine, reasons)
			if err != nil {
				return nil, err
			}
			report.PeerListVersion = peerListVersion()
			report.PrivateNetworkVersion = privateNetworkVersion()
			report.PrivateNetworkUnready = privateNetworkUnready()
			// Where the mesh last heard each peer from, for endpoint discovery (ADR 0033), in the
			// room the containers leave, which are never cut.
			if mesh != nil {
				report.WireguardPeers = wireguard.SeenReport(mesh.Seen(ctx, time.Now()), gateway.MaxReportBytes-64-proto.Size(report))
			}
			// The containers first: the volumes, then the certificates, take the room they leave in
			// the report, with a margin for the epoch and the time added when it is sent.
			volumes.Report(report, gateway.MaxReportBytes-64-proto.Size(report))
			report.Certificates = certwatch.Within(certificates.Snapshot(time.Now()), gateway.MaxReportBytes-64-proto.Size(report))
			return report, nil
		},
	}
	return runner.Run(ctx, bundle)
}

// shipLogs ships logs for one gateway session, on a stream of their own (ADR 0029). A stream that
// fails is opened again after a pause: the shipper resends from each container's cursor.
func shipLogs(streams *gateway.Streams, shipper *logship.Shipper, logger *slog.Logger) func(context.Context, uint64) {
	return func(ctx context.Context, epoch uint64) {
		for ctx.Err() == nil {
			streamCtx, cancel := context.WithCancel(ctx)
			stream, err := streams.OpenLogs(streamCtx)
			if err == nil {
				err = shipper.Run(streamCtx, stream, epoch)
			}
			cancel()
			if err != nil && ctx.Err() == nil {
				logger.Warn("log stream ended; opening it again", "error", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
	}
}

// execStreams opens exec sessions' streams on the gateway session's connection.
type execStreams struct{ streams *gateway.Streams }

// OpenExec opens an ExecStream, which ends with ctx or with the session's connection.
func (e execStreams) OpenExec(ctx context.Context) (actions.ExecStream, error) {
	return e.streams.OpenExec(ctx)
}

func readJoinToken(path string) (secret.String, error) {
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return secret.String{}, fmt.Errorf("open join-token directory: %w", err)
	}
	defer root.Close() //nolint:errcheck // read-only directory
	name := filepath.Base(path)
	info, err := root.Lstat(name)
	if err != nil {
		return secret.String{}, fmt.Errorf("inspect join-token file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() > 44 {
		return secret.String{}, errors.New("join-token file must be a regular 0600 file of at most 44 bytes")
	}
	file, err := root.Open(name)
	if err != nil {
		return secret.String{}, fmt.Errorf("open join-token file: %w", err)
	}
	defer file.Close() //nolint:errcheck // read-only file
	data, err := io.ReadAll(io.LimitReader(file, 45))
	if err != nil {
		return secret.String{}, fmt.Errorf("read join-token file: %w", err)
	}
	if len(data) > 44 {
		return secret.String{}, errors.New("join-token file is too large")
	}
	return secret.NewString(strings.TrimSuffix(string(data), "\n")), nil
}

// secureRoutesUntilDone runs SecureRoutes until it succeeds or ctx ends, waiting first, then twice
// as long after each failure, up to most. Each failure is logged; Caddy's own error text is not in
// it (the client reports statuses only).
func secureRoutesUntilDone(ctx context.Context, router interface{ SecureRoutes(context.Context) error }, logger *slog.Logger, first, most time.Duration) {
	delay := first
	for {
		err := router.SecureRoutes(ctx)
		if err == nil || ctx.Err() != nil {
			return
		}
		logger.Warn("caddy routes not checked yet; retrying", "error", err, "retry_in", delay.String())
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		delay = min(delay*2, most)
	}
}

// endpoint is the gateway as the configuration names it: the verified address, and the loopback
// address to connect to on the machine that hosts the control plane (ADR 0021).
func (a *Agent) endpoint() gateway.Endpoint {
	return gateway.Endpoint{Address: a.cfg.ControlPlane.Address, Connect: a.cfg.ControlPlane.Connect}
}

// ownsCaddy is false on a control-plane-only machine: it runs no application and no Caddy of the
// agent's own, since the control plane's Caddy serves it (ADR 0028). The agent then neither routes
// nor deploys, and leaves Caddy alone: no certificate to watch, no route to secure.
func ownsCaddy(role string) bool {
	return role != config.RoleControlPlaneOnly
}

// nodeRole is the role the agent reports, from its local configuration (ADR 0028).
func nodeRole(role string) agentv1.NodeRole {
	switch role {
	case config.RoleControlPlane:
		return agentv1.NodeRole_NODE_ROLE_CONTROL_PLANE
	case config.RoleControlPlaneOnly:
		return agentv1.NodeRole_NODE_ROLE_CONTROL_PLANE_ONLY
	default:
		return agentv1.NodeRole_NODE_ROLE_SERVER
	}
}
