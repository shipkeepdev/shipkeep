package logship

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Bounds of a batch (ADR 0029, SPEC 3.1).
const (
	MaxEntries  = 256
	MaxBatch    = 60 << 10
	MaxInFlight = 4
)

// NameLabel is the managed container's name, which the control plane maps to its allocation.
const NameLabel = "sk.name"

// ScratchLabel marks the container of a restore test (actions.ScratchLabel).
const ScratchLabel = "sk.scratch"

// SecretEnvLabel names the container's secret variables (actions.SecretEnvLabel).
const SecretEnvLabel = "sk.secret_env" //nolint:gosec // a label name, not a credential

// Engine is the part of the Docker client the shipper reads.
type Engine interface {
	ManagedContainers(ctx context.Context) ([]docker.ContainerSummary, error)
	Container(ctx context.Context, ref string) (docker.Container, error)
	FollowLogs(ctx context.Context, ref string, since time.Time, emit func(docker.LogLine) error) error
	ReadLogs(ctx context.Context, ref string, since time.Time, emit func(docker.LogLine) error) error
}

// Cursors keeps, for each container, the time of its last line the control plane kept.
type Cursors interface {
	LogCursor(ctx context.Context, container string) (time.Time, bool, error)
	SetLogCursor(ctx context.Context, container string, at time.Time) error
}

// Stream is the agent's side of one ShipLogs RPC.
type Stream interface {
	Send(*agentv1.ShipLogsRequest) error
	Recv() (*agentv1.ShipLogsResponse, error)
}

// Shipper follows every managed container and sends its lines in acknowledged batches.
type Shipper struct {
	Engine  Engine
	Cursors Cursors
	Logger  *slog.Logger
	// Scan is how often running containers are listed; Flush how long a batch may wait.
	Scan  time.Duration
	Flush time.Duration
	// Builds, optional, holds the output of the server's builds, sent with the containers' lines
	// (ADR 0032).
	Builds *BuildOutput
	// legacy holds the containers without secret names already reported.
	legacy sync.Map
}

type line struct {
	container string
	entry     *agentv1.LogEntry
	// at is where to read the container again from once the line is kept (LogLine.Resume).
	at time.Time
	// build is the line's place in Builds, for an action's output.
	build uint64
}

type batch struct {
	seq    uint64
	latest map[string]time.Time
	// build is the last build line the batch holds: acknowledged, Builds forgets up to it.
	build uint64
}

// Run ships logs on stream until ctx ends or the stream fails. Running containers are followed
// from their cursor; a line arrives at least once, and none is lost while Docker still holds it.
func (s *Shipper) Run(caller context.Context, stream Stream, epoch uint64) error {
	ctx, cancel := context.WithCancel(caller)
	defer cancel()
	if err := stream.Send(&agentv1.ShipLogsRequest{Frame: &agentv1.ShipLogsRequest_Open{Open: &agentv1.LogsOpen{LeaseEpoch: epoch}}}); err != nil {
		return fmt.Errorf("open log stream: %w", err)
	}
	lines := make(chan line, MaxEntries)
	var following sync.WaitGroup
	defer following.Wait()
	defer cancel()
	following.Go(func() { s.follow(ctx, lines) })
	if s.Builds != nil {
		following.Go(func() { s.relayBuilds(ctx, lines) })
	}
	// Acknowledgements free places in flight and move cursors.
	inFlight := make(chan batch, MaxInFlight)
	acked := make(chan error, 1)
	go func() { acked <- s.acknowledge(ctx, stream, inFlight) }()
	var (
		seq     uint64
		pending []*agentv1.LogEntry
		latest  = map[string]time.Time{}
		size    int
		build   uint64
	)
	flush := time.NewTicker(s.every(s.Flush, time.Second))
	defer flush.Stop()
	send := func() error {
		if len(pending) == 0 {
			return nil
		}
		seq++
		// Taking a place first waits while four batches wait for their acknowledgement.
		select {
		case inFlight <- batch{seq: seq, latest: latest, build: build}:
		case <-ctx.Done():
			return ctx.Err()
		case err := <-acked:
			return stopped(caller, err)
		}
		if err := stream.Send(&agentv1.ShipLogsRequest{Frame: &agentv1.ShipLogsRequest_Batch{Batch: &agentv1.LogBatch{Seq: seq, Entries: pending}}}); err != nil {
			return fmt.Errorf("send log batch: %w", err)
		}
		pending, latest, size, build = nil, map[string]time.Time{}, 0, 0
		return nil
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-acked:
			return stopped(caller, err)
		case <-flush.C:
			if err := send(); err != nil {
				return stopped(caller, err)
			}
		case next := <-lines:
			cost := proto.Size(next.entry) + 8
			if len(pending) == MaxEntries || size+cost > MaxBatch {
				if err := send(); err != nil {
					return stopped(caller, err)
				}
			}
			pending = append(pending, next.entry)
			size += cost
			if next.container != "" && next.at.After(latest[next.container]) {
				latest[next.container] = next.at
			}
			build = max(build, next.build)
		}
	}
}

// acknowledge reads acknowledgements, which come in order, and records each batch's cursors.
func (s *Shipper) acknowledge(ctx context.Context, stream Stream, inFlight <-chan batch) error {
	for {
		response, err := stream.Recv()
		if err != nil {
			return fmt.Errorf("receive log acknowledgement: %w", err)
		}
		ack := response.GetAck()
		if ack == nil {
			return errors.New("log stream sent something else than an acknowledgement")
		}
		var sent batch
		select {
		case sent = <-inFlight:
		default:
			return errors.New("log acknowledgement for no batch")
		}
		if ack.GetSeq() != sent.seq {
			return errors.New("log acknowledgement out of order")
		}
		for container, at := range sent.latest {
			if err := s.Cursors.SetLogCursor(ctx, container, at); err != nil {
				return err
			}
		}
		if sent.build > 0 {
			s.Builds.acknowledged(sent.build)
		}
	}
}

// relayBuilds sends the build lines this stream has not sent yet, from the oldest one the control
// plane has not acknowledged, until ctx ends.
func (s *Shipper) relayBuilds(ctx context.Context, lines chan<- line) {
	var sent uint64
	idle := time.NewTicker(time.Second)
	defer idle.Stop()
	for {
		entries := s.Builds.after(sent, MaxEntries)
		for _, entry := range entries {
			select {
			case lines <- line{entry: entry.entry, build: entry.seq}:
				sent = entry.seq
			case <-ctx.Done():
				return
			}
		}
		if len(entries) > 0 {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-s.Builds.ready:
		case <-idle.C:
		}
	}
}

// maxDrains bounds the stopped containers read at once (#680): each holds a Docker log stream.
const maxDrains = 4

// follow starts a follower for every running managed container, and reads once from its cursor
// every run of a stopped one (#680), whose last lines may have been written while the stream was
// down, until ctx ends.
func (s *Shipper) follow(ctx context.Context, lines chan<- line) {
	var followers sync.WaitGroup
	defer followers.Wait()
	var mu sync.Mutex
	active := map[string]bool{}
	// read holds, for each stopped container this stream read to the end of its output, the run it
	// read (when it started): one started again since, even between two scans, has a new run to
	// read. Following a running container never counts, since Docker may close its stream before
	// it stops: once stopped, it is read from its cursor, and a line may arrive twice. Each
	// container is read again on the next stream, from its cursor, which moves only once the
	// control plane keeps its lines.
	read := map[string]string{}
	drains := make(chan struct{}, maxDrains)
	ticker := time.NewTicker(s.every(s.Scan, 10*time.Second))
	defer ticker.Stop()
	for {
		containers, err := s.Engine.ManagedContainers(ctx)
		if err != nil && ctx.Err() == nil {
			s.Logger.Warn("containers not listed for logs", "error", err)
		}
		listed := map[string]bool{}
		for _, container := range containers {
			// What an engine says of a restore test quotes the backup, and nobody looks for it here.
			if container.Labels[ScratchLabel] == "true" {
				continue
			}
			listed[container.ID] = true
			running := container.State == "running"
			stopped := container.State == "exited" || container.State == "dead"
			if !running && !stopped {
				continue
			}
			mu.Lock()
			start := !active[container.ID]
			if start {
				active[container.ID] = true
			}
			run, drained := read[container.ID]
			mu.Unlock()
			if !start {
				continue
			}
			followers.Go(func() {
				var err error
				if running {
					err = s.followOne(ctx, container.ID, lines)
				} else {
					var done string
					done, err = s.drain(ctx, container.ID, run, drained, drains, lines)
					if err == nil && done != "" {
						mu.Lock()
						read[container.ID] = done
						mu.Unlock()
					}
				}
				mu.Lock()
				delete(active, container.ID)
				mu.Unlock()
				// A failed read is tried again at the next scan.
				if err != nil && ctx.Err() == nil {
					s.Logger.Warn("container logs not followed", "container_id", container.ID, "error", err)
				}
			})
		}
		if err == nil {
			// A removed container has nothing left to read.
			mu.Lock()
			for id := range read {
				if !listed[id] {
					delete(read, id)
				}
			}
			mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// drain reads a stopped container's output from its cursor to what Docker holds, unless the run
// it stopped from is the one read already (run, when drained), holding one of the drains' places.
// It returns the run it read, or nothing when the container runs again: the scans that list it
// running follow it. The read never waits for more output, so a container started meanwhile
// cannot keep its place.
func (s *Shipper) drain(ctx context.Context, id, run string, drained bool, drains chan struct{}, lines chan<- line) (string, error) {
	container, err := s.Engine.Container(ctx, id)
	if err != nil {
		return "", fmt.Errorf("inspect container: %w", err)
	}
	if container.State.Running {
		return "", nil
	}
	if drained && container.State.StartedAt == run {
		return run, nil
	}
	select {
	case drains <- struct{}{}:
	case <-ctx.Done():
		return "", fmt.Errorf("wait to read a stopped container: %w", ctx.Err())
	}
	defer func() { <-drains }()
	if err := s.ship(ctx, container, false, lines); err != nil {
		return "", err
	}
	return container.State.StartedAt, nil
}

// followOne sends a running container's lines from its cursor until its output ends or ctx ends.
func (s *Shipper) followOne(ctx context.Context, id string, lines chan<- line) error {
	container, err := s.Engine.Container(ctx, id)
	if err != nil {
		return fmt.Errorf("inspect container: %w", err)
	}
	return s.ship(ctx, container, true, lines)
}

// ship sends a container's lines from its cursor: as they come when follow is set, else what Docker
// holds now.
func (s *Shipper) ship(ctx context.Context, container docker.Container, follow bool, lines chan<- line) error {
	id := container.ID
	name := container.Config.Labels[NameLabel]
	if name == "" {
		name = strings.TrimPrefix(container.Name, "/")
	}
	since, _, err := s.Cursors.LogCursor(ctx, name)
	if err != nil {
		return err
	}
	names, known := container.Config.Labels[SecretEnvLabel]
	redactor := NewRedactor(container.Config.Env, names)
	if !known {
		// Created before its secret names were recorded: any value may be a secret.
		redactor = LegacyRedactor(container.Config.Env)
		// Followed again after each stop: said once per container.
		if _, said := s.legacy.LoadOrStore(id, true); !said {
			s.Logger.Info("container predates its secret names: every environment value is redacted from its logs until it is redeployed", "container", name)
		}
	}
	read := s.Engine.ReadLogs
	if follow {
		read = s.Engine.FollowLogs
	}
	err = read(ctx, id, since, func(output docker.LogLine) error {
		stream := agentv1.LogStream_LOG_STREAM_STDOUT
		if output.Stream == docker.Stderr {
			stream = agentv1.LogStream_LOG_STREAM_STDERR
		}
		redact := redactor.Redact
		if output.Truncated {
			// Cut at its bound, the line may end with the start of a secret.
			redact = redactor.RedactCut
		}
		text := redact(output.Text)
		entry := &agentv1.LogEntry{Container: name, Stream: stream, Time: timestamppb.New(output.Time), Line: cut(text), Truncated: output.Truncated || len(text) > docker.MaxLogLine}
		select {
		case lines <- line{container: name, entry: entry, at: output.Resume}:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	if err != nil {
		return fmt.Errorf("read container logs: %w", err)
	}
	return nil
}

// cut keeps a redacted line within the bound: "[redacted]" can be longer than what it replaced.
func cut(text string) string {
	if len(text) <= docker.MaxLogLine {
		return text
	}
	end := docker.MaxLogLine
	for end > 0 && (text[end]&0xC0) == 0x80 {
		end--
	}
	return text[:end]
}

func (s *Shipper) every(value, fallback time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return fallback
}

// stopped is what Run returns when the stream stops: nothing when the caller's context ended,
// since the stream then fails with it, and the stream's error otherwise. It reads the caller's
// context, not the one Run derives from it: a context ends before those derived from it hear of it,
// and the stream, opened with the caller's, can fail in between.
func stopped(ctx context.Context, err error) error {
	select {
	case <-ctx.Done():
		return nil
	default:
		return err
	}
}
