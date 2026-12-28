package volumesize

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// logs is a log the test reads while the watcher runs.
type logs struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (l *logs) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(p)
}

func (l *logs) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// engine is a Docker whose measurement takes as long as the test says.
type engine struct {
	mu       sync.Mutex
	managed  []docker.Volume
	sizes    []docker.VolumeSize
	takes    time.Duration
	err      error
	measures int
	// cancelled counts the measurements given up, whose walk Docker then stops.
	cancelled int
}

func (e *engine) DataRoot(context.Context) (string, error) { return "/var/lib/docker", nil }
func (e *engine) ManagedVolumes(context.Context) ([]docker.Volume, error) {
	return e.managed, nil
}

func (e *engine) VolumeSizes(ctx context.Context) ([]docker.VolumeSize, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.measures++
	select {
	case <-ctx.Done():
		e.cancelled++
		return nil, ctx.Err()
	case <-time.After(e.takes):
		return e.sizes, e.err
	}
}

// counts are the measurements begun and given up so far.
func (e *engine) counts() (measures, cancelled int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.measures, e.cancelled
}

// lasts sets how long the next measurements take.
func (e *engine) lasts(d time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.takes = d
}

func watcher(e *engine, log *logs) *Watcher {
	return &Watcher{Engine: e, Logger: slog.New(slog.NewTextHandler(log, nil)), Disk: func(path string) (uint64, uint64, error) {
		if path != "/var/lib/docker" {
			return 0, 0, errors.New("another file system")
		}
		return 100 << 30, 40 << 30, nil
	}, Builds: func(path string) (uint64, uint64) {
		if path != "/var/lib/docker" {
			return 0, 0
		}
		return 20 << 30, 3 << 30
	}}
}

func reported(w *Watcher, budget int) *agentv1.StateReport {
	report := &agentv1.StateReport{}
	w.Report(report, budget)
	return report
}

func names(report *agentv1.StateReport) []string {
	out := make([]string, 0, len(report.GetVolumes()))
	for _, volume := range report.GetVolumes() {
		out = append(out, fmt.Sprintf("%s=%d", volume.GetName(), volume.GetSizeBytes()))
	}
	return out
}

func TestReportsTheLastMeasurementWithItsTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := &engine{managed: []docker.Volume{{Name: "sk-b"}}, takes: 2 * time.Second, sizes: []docker.VolumeSize{
			{Name: "sk-b", Bytes: 10}, {Name: "sk-a", Bytes: 20}, {Name: "sk-a", Bytes: 30},
			// What an agent never creates, or Docker could not mean.
			{Name: "sk-../../etc", Bytes: 1}, {Name: "other", Bytes: 1}, {Name: "sk-c", Bytes: -5}, {Name: "sk-d", Bytes: 1 << 60},
		}}
		w := watcher(e, &logs{})
		go w.Run(t.Context())
		// Measuring never holds up a report: it answers with what is known, at once.
		synctest.Wait()
		before := time.Now()
		if report := reported(w, 1<<16); proto.Size(report) != 0 || !time.Now().Equal(before) {
			t.Fatalf("reported before a measurement: %v", report)
		}
		time.Sleep(3 * time.Second)
		synctest.Wait()
		report := reported(w, 1<<16)
		if got := names(report); !slices.Equal(got, []string{"sk-a=20", "sk-b=10"}) {
			t.Fatalf("volumes: %v", got)
		}
		if !report.GetVolumesMeasuredAt().AsTime().Equal(before.Add(2 * time.Second)) {
			t.Fatalf("measured at %v", report.GetVolumesMeasuredAt().AsTime())
		}
		if report.GetDiskBytes() != 100<<30 || report.GetDiskFreeBytes() != 40<<30 {
			t.Fatalf("disk: %d, %d", report.GetDiskBytes(), report.GetDiskFreeBytes())
		}
		if report.GetBuildDiskBytes() != 20<<30 || report.GetBuildDiskUsedBytes() != 3<<30 {
			t.Fatalf("builds: %d of %d", report.GetBuildDiskUsedBytes(), report.GetBuildDiskBytes())
		}
		// The same report until the next measurement: an unchanged one is not sent again.
		if !proto.Equal(report, reported(w, 1<<16)) {
			t.Fatal("the report changed without a measurement")
		}
		time.Sleep(Interval)
		synctest.Wait()
		if measures, _ := e.counts(); measures != 2 {
			t.Fatalf("measured %d times in ten minutes", measures)
		}
	})
}

func TestRestsAfterASlowMeasurementAndGivesUpOnAnEndlessOne(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		log := &logs{}
		e := &engine{managed: []docker.Volume{{Name: "sk-a"}}, takes: 4 * time.Minute, sizes: []docker.VolumeSize{{Name: "sk-a", Bytes: 7}}}
		w := watcher(e, log)
		go w.Run(t.Context())
		// Four minutes of walking are followed by twenty of rest, not by six.
		time.Sleep(23 * time.Minute)
		synctest.Wait()
		if measures, _ := e.counts(); measures != 1 {
			t.Fatalf("measured %d times in 23 minutes", measures)
		}
		// One that does not end is given up, and the last sizes stay, with their time.
		last := reported(w, 1<<16)
		e.lasts(24 * time.Hour)
		time.Sleep(10 * time.Minute)
		synctest.Wait()
		if measures, cancelled := e.counts(); measures != 2 || cancelled != 1 {
			t.Fatalf("measures %d, given up %d", measures, cancelled)
		}
		if report := reported(w, 1<<16); !proto.Equal(report, last) {
			t.Fatalf("after a failure: %v", report)
		}
		// Said when the failures start, not at each one.
		time.Sleep(2 * time.Hour)
		synctest.Wait()
		if _, cancelled := e.counts(); cancelled < 3 || strings.Count(log.String(), "volumes not measured") != 1 {
			t.Fatalf("given up %d times, log: %s", cancelled, log)
		}
		e.lasts(time.Second)
		time.Sleep(time.Hour)
		synctest.Wait()
		if strings.Count(log.String(), "volumes measured again") != 1 {
			t.Fatalf("log: %s", log)
		}
	})
}

func TestAServerWithoutManagedVolumesIsNotWalked(t *testing.T) {
	e := &engine{}
	w := watcher(e, &logs{})
	w.pass(t.Context())
	report := reported(w, 1<<16)
	if e.measures != 0 || report.GetVolumesMeasuredAt() == nil || len(report.GetVolumes()) != 0 || report.GetDiskFreeBytes() != 40<<30 {
		t.Fatalf("measures %d, report %v", e.measures, report)
	}
}

func TestAnErrorOfDockerIsNotLogged(t *testing.T) {
	log := &logs{}
	e := &engine{managed: []docker.Volume{{Name: "sk-a"}}, err: errors.New("open /var/lib/docker/volumes/secret-name")}
	w := watcher(e, log)
	w.pass(t.Context())
	if !strings.Contains(log.String(), "volumes not measured") || strings.Contains(log.String(), "secret-name") {
		t.Fatalf("log: %s", log)
	}
	// The free disk is read all the same.
	if report := reported(w, 1<<16); report.GetVolumesMeasuredAt() != nil || report.GetDiskFreeBytes() != 40<<30 {
		t.Fatalf("report: %v", report)
	}
}

func TestKeepsTheLargestVolumesWhenTheReportHasNoRoomForAll(t *testing.T) {
	e := &engine{managed: []docker.Volume{{Name: "sk-a"}}}
	for i := range 300 {
		e.sizes = append(e.sizes, docker.VolumeSize{Name: fmt.Sprintf("sk-%s-%03d", strings.Repeat("v", 50), i), Bytes: int64(1_000_000 + i)})
	}
	w := watcher(e, &logs{})
	w.pass(t.Context())
	if got := len(reported(w, 1<<20).GetVolumes()); got != MaxVolumes {
		t.Fatalf("%d volumes reported", got)
	}
	const budget = 2048
	report := reported(w, budget)
	kept := len(report.GetVolumes())
	if size := proto.Size(report); size > budget || kept < 20 {
		t.Fatalf("%d bytes for %d volumes", size, kept)
	}
	smallest := report.GetVolumes()[0].GetSizeBytes()
	for _, volume := range report.GetVolumes() {
		smallest = min(smallest, volume.GetSizeBytes())
	}
	if want := uint64(1_000_300 - kept); smallest != want { //nolint:gosec // a small count
		t.Fatalf("smallest kept %d, want %d", smallest, want)
	}
	// Without room even for the time, nothing: a list that does not say its age is no reading.
	if report := reported(w, 10); proto.Size(report) != 0 {
		t.Fatalf("reported without room: %v", report)
	}
}
