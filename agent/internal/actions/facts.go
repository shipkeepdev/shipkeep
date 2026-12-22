package actions

import (
	"bufio"
	"context"
	gobuildinfo "debug/buildinfo"
	"os"
	"regexp"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/cpu"
	"golang.org/x/sys/unix"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/wireguard"
	"github.com/shipkeepdev/shipkeep/lib/buildinfo"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Versions reports the daemon versions the agent depends on.
type Versions interface {
	DockerVersion(ctx context.Context) (string, error)
}

// Reservation is the share of the machine the agent reports as kept for the control plane and the
// system, from its local configuration (ADR 0021), with the machine's role (ADR 0028).
type Reservation struct {
	CPUMillis   uint32
	MemoryBytes uint64
	// Role is what the machine is for, from the local configuration as well.
	Role agentv1.NodeRole
}

// hostNetworks lists the server's networks, read from the kernel over netlink; tests replace it.
var hostNetworks = wireguard.NetlinkLink{}.Networks

// FactsHandler reports host facts (CollectFacts). It reads only kernel interfaces and the local
// daemons; it never runs a command.
func FactsHandler(stateDir string, versions Versions, reservation Reservation) Handler {
	return Handler{
		Plan: func(*agentv1.ActionRequest) (journal.Plan, error) {
			return journal.Plan{Version: "collect-facts-v1", Steps: []journal.Step{{
				Name:       "collect",
				RetrySafe:  true,
				Apply:      func(context.Context) (journal.Outcome, error) { return journal.Outcome{}, nil },
				Compensate: func(context.Context) error { return nil },
			}}}, nil
		},
		// Facts are cheap and current: they are read when the result is reported, not journaled.
		Result: func(journal.Outcome) *agentv1.ActionResult {
			return &agentv1.ActionResult{Result: &agentv1.ActionResult_Facts{Facts: Facts(context.Background(), stateDir, versions, reservation)}}
		},
	}
}

// Facts reads hardware and software facts of this node. CPU and memory are the machine's; the
// reservation is reported beside them, for placement to subtract.
func Facts(ctx context.Context, stateDir string, versions Versions, reservation Reservation) *agentv1.NodeFacts {
	hostname, _ := os.Hostname() // an unknown hostname is reported empty
	facts := &agentv1.NodeFacts{
		Hostname:     truncate(hostname, 253),
		Os:           runtime.GOOS,
		Architecture: runtime.GOARCH,
		CpuCount:     uint32(runtime.NumCPU()), //nolint:gosec // CPU counts fit
		MemoryBytes:  memoryBytes(),
		AgentVersion: truncate(buildinfo.Version, 64),

		ReservedCpuMillis:   reservation.CPUMillis,
		ReservedMemoryBytes: reservation.MemoryBytes,
		Role:                reservation.Role,
	}
	var name unix.Utsname
	if unix.Uname(&name) == nil {
		facts.KernelVersion = truncate(unix.ByteSliceToString(name.Release[:]), 128)
		if strings.Contains(unix.ByteSliceToString(name.Version[:]), "Ubuntu") {
			signature, _ := os.ReadFile("/proc/version_signature") // without it, nothing is known
			facts.KernelUpstreamVersion = upstreamVersion(string(signature))
		}
	}
	facts.CpuFeatures = cpuFeatures()
	var disk unix.Statfs_t
	if unix.Statfs(stateDir, &disk) == nil {
		facts.DiskBytes = disk.Blocks * uint64(disk.Bsize)     //nolint:gosec // block size is positive
		facts.DiskFreeBytes = disk.Bavail * uint64(disk.Bsize) //nolint:gosec // block size is positive
	}
	if versions != nil {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if version, err := versions.DockerVersion(ctx); err == nil {
			facts.DockerVersion = truncate(version, 64)
		}
	}
	facts.CaddyVersion = caddyVersion(caddyBinary)
	facts.PrivatePrefixes = privatePrefixes(ctx)
	return facts
}

// caddyBinary is where the installer puts Caddy, from Caddy's own apt repository; tests replace it.
var caddyBinary = "/usr/bin/caddy"

// caddyModule is Caddy's Go module: its version is the version of Caddy.
const caddyModule = "github.com/caddyserver/caddy/v2"

// caddyVersion is the version of Caddy built into its binary, read from the Go build information
// the binary carries, as `go version -m` reads it: nothing runs. Empty without a binary, as on a
// machine that only runs the control plane, or for a build that names no version of Caddy.
func caddyVersion(path string) string {
	info, err := gobuildinfo.ReadFile(path)
	if err != nil {
		return ""
	}
	return caddyVersionOf(info)
}

// caddyVersionOf finds Caddy's version in build information, as Caddy itself does: the main module
// when Caddy was built from its own repository, else its dependency in a build such as the apt
// package's, whose main module is a small `caddy` program.
func caddyVersionOf(info *debug.BuildInfo) string {
	version := ""
	if info.Main.Path == caddyModule {
		version = info.Main.Version
	}
	for _, dependency := range info.Deps {
		if dependency.Path != caddyModule {
			continue
		}
		version = dependency.Version
		if dependency.Replace != nil && dependency.Replace.Version != "" {
			version = dependency.Replace.Version
		}
	}
	if version == "" || version == "(devel)" {
		return ""
	}
	return truncate(strings.TrimPrefix(version, "v"), 64)
}

// ubuntuSignature is how Ubuntu signs its kernels: its name, its own version, then kernel.org's.
var ubuntuSignature = regexp.MustCompile(`^Ubuntu \S+ ([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})(?:[^0-9.]\S*)?\s*$`)

// upstreamVersion is the kernel.org version in what Ubuntu signed; empty for anything else.
func upstreamVersion(text string) string {
	if found := ubuntuSignature.FindStringSubmatch(text); found != nil {
		return found[1]
	}
	return ""
}

// cpuFeatures is what this processor has of what a database engine can need: the official images are
// built for it, and die at the first instruction it lacks.
func cpuFeatures() []string {
	switch {
	case cpu.X86.HasAVX:
		return []string{"avx"}
	// The kernel names no version of the architecture: each of these came with ARMv8.2-A, or later.
	case cpu.ARM64.HasFPHP, cpu.ARM64.HasDCPOP, cpu.ARM64.HasSHA3, cpu.ARM64.HasSM3, cpu.ARM64.HasSM4,
		cpu.ARM64.HasASIMDDP, cpu.ARM64.HasSHA512, cpu.ARM64.HasSVE:
		return []string{"armv8.2-a"}
	default:
		return nil
	}
}

// privatePrefixes are the server's networks in private space, for the control plane to choose its
// organization's WireGuard range around them (ADR 0037). None when the kernel cannot list them:
// the organization then gets the lowest range, as from an agent before them.
func privatePrefixes(ctx context.Context) []string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	networks, err := hostNetworks(ctx)
	if err != nil {
		return nil
	}
	return wireguard.PrivatePrefixes(networks)
}

func memoryBytes() uint64 {
	file, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0
	}
	defer file.Close() //nolint:errcheck // read-only file
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) == 3 && fields[0] == "MemTotal:" && fields[2] == "kB" {
			kilobytes, err := strconv.ParseUint(fields[1], 10, 64)
			if err == nil {
				return kilobytes * 1024
			}
		}
	}
	return 0
}

func truncate(value string, limit int) string {
	if len(value) > limit {
		return value[:limit]
	}
	return value
}
