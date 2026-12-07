// Command shipkeep-agent is the node agent that runs on every server managed by Shipkeep.
//
// It reads /etc/shipkeep/agent.yaml (or --config), logs structured JSON, and stops cleanly on
// SIGINT or SIGTERM. `--dev` runs everything from a local directory for development.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/shipkeepdev/shipkeep/agent/internal/agent"
	"github.com/shipkeepdev/shipkeep/agent/internal/config"
	"github.com/shipkeepdev/shipkeep/agent/internal/egress"
	"github.com/shipkeepdev/shipkeep/agent/internal/logging"
	"github.com/shipkeepdev/shipkeep/agent/internal/upgrade"
	"github.com/shipkeepdev/shipkeep/lib/buildinfo"
)

// Exit codes.
const (
	exitOK     = 0
	exitError  = 1
	exitUsage  = 2
	exitConfig = 3
	// exitUnconfirmed: an upgraded binary did not reach the control plane in time (ADR 0028).
	exitUnconfirmed = 4
)

// devDir is the local directory used by --dev, relative to the working directory.
const devDir = ".shipkeep-dev"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

type options struct {
	configPath  string
	dev         bool
	validate    bool
	showVersion bool
}

func parseFlags(args []string, stderr io.Writer) (options, error) {
	var opts options
	fs := flag.NewFlagSet("shipkeep-agent", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.StringVar(&opts.configPath, "config", "", "path to agent.yaml (default "+config.DefaultPath+", or "+devDir+"/agent.yaml with --dev)")
	fs.BoolVar(&opts.dev, "dev", false, "development mode: local state under ./"+devDir+", text logs, fingerprint pinning optional")
	fs.BoolVar(&opts.validate, "validate", false, "load and validate the configuration, then exit")
	fs.BoolVar(&opts.showVersion, "version", false, "print version information and exit")
	if err := fs.Parse(args); err != nil {
		return opts, fmt.Errorf("parse flags: %w", err)
	}
	if fs.NArg() > 0 {
		return opts, fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	return opts, nil
}

// run executes the agent with the given arguments. It is separated from main so tests can drive
// it without spawning a process.
func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "egress" {
		return runEgress(ctx, args[1:], stderr)
	}
	if len(args) > 0 && args[0] == "upgrade-guard" {
		return runUpgradeGuard(args[1:], stderr)
	}
	if len(args) > 0 && args[0] == "adopt-routes" {
		return runAdoptRoutes(ctx, args[1:], stdout, stderr)
	}
	if len(args) > 0 && args[0] == "docker-accept-mark" {
		return runDockerAcceptMark(args[1:], stdout, stderr)
	}
	opts, err := parseFlags(args, stderr)
	if err != nil {
		return exitUsage
	}
	if opts.showVersion {
		_, _ = fmt.Fprintln(stdout, buildinfo.String("shipkeep-agent"))
		return exitOK
	}

	cfg, err := loadConfig(opts)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "shipkeep-agent:", err)
		return exitConfig
	}
	if err := cfg.Validate(); err != nil {
		_, _ = fmt.Fprintln(stderr, "shipkeep-agent:", err)
		return exitConfig
	}
	if opts.validate {
		_, _ = fmt.Fprintln(stdout, "configuration is valid")
		return exitOK
	}

	logger, err := logging.New(stderr, cfg.Log.Level, cfg.Log.Format,
		slog.String("component", "shipkeep-agent"),
		slog.String("version", buildinfo.Version),
	)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "shipkeep-agent:", err)
		return exitConfig
	}

	a, err := agent.New(cfg, logger)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return exitConfig
	}
	if err := a.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		if errors.Is(err, agent.ErrUpgradeUnconfirmed) {
			logger.Error("upgraded agent unconfirmed; systemd starts it again and the guard counts the attempt")
			return exitUnconfirmed
		}
		logger.Error("agent failed", "error", err)
		return exitError
	}
	return exitOK
}

// runUpgradeGuard runs before each start of the agent, from the installer's own copy of the
// binary, which an upgrade never replaces (ADR 0028). It counts the starts of a new binary and,
// after upgrade.MaxAttempts of them without a confirmed Hello, puts the previous binary back. It
// always exits 0: it must never keep the agent from starting. Its only input is the configuration.
func runUpgradeGuard(args []string, stderr io.Writer) int {
	logger, err := logging.New(stderr, "info", "json",
		slog.String("component", "shipkeep-upgrade-guard"),
		slog.String("version", buildinfo.Version),
	)
	if err != nil {
		return exitOK
	}
	configPath, err := upgrade.ParseGuardArgs(args, config.DefaultPath, stderr)
	if err != nil {
		logger.Error("upgrade guard: unexpected arguments; nothing done")
		return exitOK
	}
	cfg, err := config.Load(configPath, config.Default(), false)
	if err != nil {
		logger.Error("upgrade guard: configuration unreadable; nothing done", "error", err)
		return exitOK
	}
	rolledBack, err := upgrade.Guard(cfg.Paths.StateDir)
	switch {
	case err != nil:
		logger.Error("upgrade guard failed; the agent starts as it is", "error", err)
	case rolledBack:
		logger.Error("upgraded agent failed to start too often; the previous binary is back")
	}
	return exitOK
}

func loadConfig(opts options) (config.Config, error) {
	if opts.dev {
		base := config.DevDefault(devDir)
		if abs, err := filepath.Abs(devDir); err == nil {
			base = config.DevDefault(abs)
		}
		path := opts.configPath
		optional := path == ""
		if optional {
			path = filepath.Join(devDir, "agent.yaml")
		}
		return config.Load(path, base, optional)
	}
	path := opts.configPath
	if path == "" {
		path = config.DefaultPath
	}
	return config.Load(path, config.Default(), false)
}

// runEgress serves the egress proxy of the Docker daemon (ADR 0023), its own service on the
// node. It takes no configuration file: the address is fixed, and only a test may change it.
func runEgress(ctx context.Context, args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("shipkeep-agent egress", flag.ContinueOnError)
	fs.SetOutput(stderr)
	listen := fs.String("listen", egress.Address, "address to listen on; loopback only")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return exitUsage
	}
	address, err := netip.ParseAddrPort(*listen)
	if err != nil || !address.Addr().IsLoopback() {
		_, _ = fmt.Fprintln(stderr, "shipkeep-agent egress: --listen must be a loopback address and port")
		return exitUsage
	}
	logger, err := logging.New(stderr, "info", "json",
		slog.String("component", "shipkeep-egress"),
		slog.String("version", buildinfo.Version),
	)
	if err != nil {
		return exitError
	}
	var listenConfig net.ListenConfig
	listener, err := listenConfig.Listen(ctx, "tcp", address.String())
	if err != nil {
		logger.Error("egress proxy cannot listen", "error", err)
		return exitError
	}
	logger.Info("egress proxy listening", "address", listener.Addr().String())
	if err := egress.New(logger, egress.DefaultLimits).Serve(ctx, listener); err != nil {
		logger.Error("egress proxy failed", "error", err)
		return exitError
	}
	return exitOK
}
