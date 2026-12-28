// Package volumesize measures what the managed volumes hold, and the disk they share (ADR 0038,
// section 9), for the control plane to reserve what each has not used yet and to warn before one
// is full. It only measures: no volume is bounded by it, and nothing is ever stopped.
//
// Docker answers by walking every file of every volume of the server, the agent's or not: a second
// or two for half a million files in memory, far longer on a cold, slow disk. So the walk has its
// own goroutine, which neither the reconciler nor a state report waits for; a limit, at which
// Docker stops it; and a rest after it, longer than the walk itself. A server without a managed
// volume is not walked at all.
package volumesize

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// Interval between two measurements.
	Interval = 10 * time.Minute
	// MaxVolumes bounds what is kept and reported, the largest first.
	MaxVolumes = 256
	// limit of one measurement.
	limit = 5 * time.Minute
	// rest is how many times its own duration a measurement is followed by, at least: however slow
	// the disk, it is walked a sixth of the time at most.
	rest = 5
	// maxBytes is 1 PiB: no volume holds more.
	maxBytes = 1 << 50
)

var volumeName = regexp.MustCompile(`^sk-[a-z0-9-]{1,60}$`)

// Engine is the part of the Docker client the watcher uses.
type Engine interface {
	DataRoot(ctx context.Context) (string, error)
	ManagedVolumes(ctx context.Context) ([]docker.Volume, error)
	VolumeSizes(ctx context.Context) ([]docker.VolumeSize, error)
}

// Watcher keeps the last measurement.
type Watcher struct {
	Engine Engine
	Logger *slog.Logger
	// Disk reads the size and the free space of the file system that holds a path; FileSystem
	// outside tests.
	Disk func(path string) (total, free uint64, err error)
	// Builds reads what builds may take of that file system, and what they take now; nil, or zeros,
	// when they take none of it (agent/internal/builddisk).
	Builds func(path string) (size, taken uint64)

	failing bool // used only by the goroutine that measures

	mu sync.Mutex
	// volumes of the last measurement that succeeded, the largest first, and its time.
	volumes    []*agentv1.VolumeStatus
	measuredAt time.Time
	disk       disk
}

// disk is the file system that holds Docker's data, and the builds' part of it.
type disk struct {
	total, free             uint64
	buildsSize, buildsTaken uint64
}

// Run measures until ctx ends: at once, then every Interval.
func (w *Watcher) Run(ctx context.Context) {
	for {
		started := time.Now()
		w.pass(ctx)
		elapsed := time.Since(started)
		timer := time.NewTimer(max(Interval-elapsed, rest*elapsed))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// pass measures once. A failure keeps the last sizes with their time, and is logged when failures
// start and when they end; Docker's own words may hold paths, so they are not.
func (w *Watcher) pass(ctx context.Context) {
	volumes, err := w.measure(ctx)
	// Read after the sizes, which it must agree with: what a volume wrote is then in both. Read
	// after a failure too: images and logs fill the same disk.
	space, diskErr := w.space(ctx)
	if ctx.Err() != nil {
		return
	}
	w.mu.Lock()
	if err == nil {
		w.volumes, w.measuredAt = volumes, time.Now()
	}
	if diskErr == nil {
		w.disk = space
	}
	w.mu.Unlock()
	failed := err != nil || diskErr != nil
	if failed && !w.failing {
		w.Logger.Warn("volumes not measured")
	} else if !failed && w.failing {
		w.Logger.Info("volumes measured again")
	}
	w.failing = failed
}

func (w *Watcher) measure(ctx context.Context) ([]*agentv1.VolumeStatus, error) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	managed, err := w.Engine.ManagedVolumes(ctx)
	if err != nil || len(managed) == 0 {
		return nil, err
	}
	sizes, err := w.Engine.VolumeSizes(ctx)
	if err != nil {
		return nil, err
	}
	volumes := make([]*agentv1.VolumeStatus, 0, len(sizes))
	seen := map[string]bool{}
	for _, size := range sizes {
		if !volumeName.MatchString(size.Name) || seen[size.Name] || size.Bytes < 0 || size.Bytes > maxBytes {
			continue
		}
		seen[size.Name] = true
		volumes = append(volumes, &agentv1.VolumeStatus{Name: size.Name, SizeBytes: uint64(size.Bytes)})
	}
	slices.SortFunc(volumes, func(a, b *agentv1.VolumeStatus) int {
		return cmp.Or(cmp.Compare(b.GetSizeBytes(), a.GetSizeBytes()), cmp.Compare(a.GetName(), b.GetName()))
	})
	return volumes[:min(len(volumes), MaxVolumes)], nil
}

func (w *Watcher) space(ctx context.Context) (disk, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	root, err := w.Engine.DataRoot(ctx)
	if err != nil {
		return disk{}, err
	}
	total, free, err := w.Disk(root)
	if err != nil {
		return disk{}, err
	}
	space := disk{total: total, free: free}
	if w.Builds != nil {
		space.buildsSize, space.buildsTaken = w.Builds(root)
	}
	return space, nil
}

// FileSystem reads the size of the file system that holds path, and what is free for new files.
func FileSystem(path string) (total, free uint64, err error) {
	var fs unix.Statfs_t
	if err := unix.Statfs(path, &fs); err != nil {
		return 0, 0, fmt.Errorf("statfs: %w", err)
	}
	block := uint64(fs.Bsize) //nolint:gosec // a block size is positive
	return fs.Blocks * block, fs.Bavail * block, nil
}

// Report adds the last measurement to report in at most budget bytes, the largest volumes first.
// It never measures and never waits for it: the workload inventory is what a report is for.
func (w *Watcher) Report(report *agentv1.StateReport, budget int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	head := &agentv1.StateReport{
		DiskBytes: w.disk.total, DiskFreeBytes: w.disk.free,
		BuildDiskBytes: w.disk.buildsSize, BuildDiskUsedBytes: w.disk.buildsTaken,
	}
	if !w.measuredAt.IsZero() {
		head.VolumesMeasuredAt = timestamppb.New(w.measuredAt)
	}
	budget -= proto.Size(head)
	if budget < 0 {
		return
	}
	for _, volume := range w.volumes {
		// The field's tag, the entry's length, then the entry itself.
		budget -= protowire.SizeTag(volumesField) + protowire.SizeBytes(proto.Size(volume))
		if budget < 0 {
			break
		}
		head.Volumes = append(head.Volumes, volume)
	}
	slices.SortFunc(head.Volumes, func(a, b *agentv1.VolumeStatus) int { return cmp.Compare(a.GetName(), b.GetName()) })
	proto.Merge(report, head)
}

// volumesField is the number of StateReport.volumes, read from the generated code.
var volumesField = (&agentv1.StateReport{}).ProtoReflect().Descriptor().Fields().ByName("volumes").Number()
