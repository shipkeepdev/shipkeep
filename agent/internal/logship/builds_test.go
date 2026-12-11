package logship

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const buildAction = "0192f0c0-0000-7000-8000-0000000000b1"

func buildEntries(batches []*agentv1.LogBatch) []*agentv1.LogEntry {
	var out []*agentv1.LogEntry
	for _, batch := range batches {
		for _, entry := range batch.GetEntries() {
			if entry.GetActionId() != "" {
				out = append(out, entry)
			}
		}
	}
	return out
}

// ADR 0032: a build's lines go out with the containers' ones, tagged with the action and with no
// container, and only an acknowledgement lets the agent forget them.
func TestShipperSendsBuildOutputAndForgetsItOnlyOnceAcknowledged(t *testing.T) {
	shipper, _, cursors, stream, ctx, cancel := world(0)
	builds := NewBuildOutput()
	shipper.Builds = builds
	builds.Line(buildAction, "#1 [internal] load git source")
	builds.Line(buildAction, "#2 RUN npm ci")
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 7) }()
	eventually(t, func() bool { return len(buildEntries(stream.batches())) == 2 })
	entries := buildEntries(stream.batches())
	if entries[0].GetContainer() != "" || entries[0].GetLine() != "#1 [internal] load git source" || entries[1].GetActionId() != buildAction || entries[0].GetTime() == nil {
		t.Fatalf("entries = %v", entries)
	}
	// A line written while the stream runs follows at once.
	builds.Line(buildAction, "#2 DONE")
	eventually(t, func() bool { return len(buildEntries(stream.batches())) == 3 })
	if len(builds.after(0, 10)) != 3 {
		t.Fatal("lines forgotten before their acknowledgement")
	}
	for seq := range uint64(len(stream.batches())) {
		stream.acks <- ack(seq + 1)
	}
	eventually(t, func() bool { return len(builds.after(0, 10)) == 0 })
	// No cursor is ever written for a build: it is no container.
	cursors.mu.Lock()
	_, cursor := cursors.at[""]
	cursors.mu.Unlock()
	if cursor {
		t.Fatal("a cursor was written for a build line")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// A stream that fails before acknowledging loses nothing: the next one sends those lines again.
func TestBuildOutputIsSentAgainOnTheNextStream(t *testing.T) {
	shipper, _, _, first, ctx, cancel := world(0)
	builds := NewBuildOutput()
	shipper.Builds = builds
	builds.Line(buildAction, "#1 RUN make")
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, first, 1) }()
	eventually(t, func() bool { return len(buildEntries(first.batches())) == 1 })
	close(first.acks)
	if err := <-done; err == nil {
		t.Fatal("a failed stream ended without an error")
	}
	cancel()
	shipper2, _, _, second, ctx2, cancel2 := world(0)
	defer cancel2()
	shipper2.Builds = builds
	go func() { _ = shipper2.Run(ctx2, second, 2) }()
	eventually(t, func() bool { return len(buildEntries(second.batches())) == 1 })
	if got := buildEntries(second.batches())[0].GetLine(); got != "#1 RUN make" {
		t.Fatalf("sent again: %q", got)
	}
}

// A build never waits for the stream: past its bounds, the buffer drops the oldest lines.
func TestBuildOutputDropsTheOldestLinesPastItsBounds(t *testing.T) {
	builds := NewBuildOutput()
	at := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)
	for i := range maxBuildLines + 5 {
		builds.line(buildAction, fmt.Sprintf("line %d", i), at)
	}
	kept := builds.after(0, maxBuildLines+10)
	if len(kept) != maxBuildLines || kept[0].entry.GetLine() != "line 5" || builds.Dropped() != 5 {
		t.Fatalf("kept %d from %q, dropped %d", len(kept), kept[0].entry.GetLine(), builds.Dropped())
	}
	big := NewBuildOutput()
	line := strings.Repeat("x", 16<<10)
	for range maxBuildBytes/len(line) + 3 {
		big.line(buildAction, line, at)
	}
	if got := len(big.after(0, maxBuildLines)); got != maxBuildBytes/len(line) {
		t.Fatalf("kept %d lines of 16 KiB", got)
	}
	// Writing never blocks, even with nobody reading.
	finished := make(chan struct{})
	go func() {
		for range 1000 {
			builds.Line(buildAction, "more")
		}
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("a build waited for its output to be read")
	}
}

// A release task's line keeps its stream, Docker's time and whether it was cut (issue #265).
func TestBuildOutputKeepsATaskLineAsDockerStampedIt(t *testing.T) {
	builds := NewBuildOutput()
	at := time.Date(2026, 12, 1, 9, 0, 0, 123, time.UTC)
	builds.TaskLine(buildAction, docker.LogLine{Stream: docker.Stderr, Time: at, Text: "migration failed", Truncated: true})
	builds.TaskLine(buildAction, docker.LogLine{Stream: docker.Stdout, Time: at, Text: "done"})
	kept := builds.after(0, 10)
	if len(kept) != 2 {
		t.Fatalf("kept %d lines", len(kept))
	}
	first, second := kept[0].entry, kept[1].entry
	if first.GetActionId() != buildAction || first.GetContainer() != "" || first.GetStream() != agentv1.LogStream_LOG_STREAM_STDERR ||
		!first.GetTime().AsTime().Equal(at) || first.GetLine() != "migration failed" || !first.GetTruncated() {
		t.Fatalf("first = %v", first)
	}
	if second.GetStream() != agentv1.LogStream_LOG_STREAM_STDOUT || second.GetTruncated() {
		t.Fatalf("second = %v", second)
	}
}

// The lines of one action's stream ship with strictly increasing times, whatever the clock gives
// (issue #667); other streams and other actions keep their own.
func TestBuildOutputGivesTheLinesOfAStreamIncreasingTimes(t *testing.T) {
	builds := NewBuildOutput()
	at := func(nsec int) time.Time { return time.Date(2026, 12, 11, 9, 0, 0, nsec, time.UTC) }
	const other = "01JDACTIONOTHER0000000000"
	builds.line(buildAction, "Step 1/3", at(500))
	// A coarse clock: the same time again.
	builds.line(buildAction, "Step 2/3", at(500))
	// A clock set back.
	builds.line(buildAction, "Step 3/3", at(100))
	// The task's stdout follows the build's own lines; its stderr and another action do not.
	builds.TaskLine(buildAction, docker.LogLine{Stream: docker.Stdout, Time: at(200), Text: "migrated"})
	builds.TaskLine(buildAction, docker.LogLine{Stream: docker.Stderr, Time: at(200), Text: "warning"})
	builds.line(other, "other", at(300))
	// A line already after the previous one keeps its time.
	builds.line(buildAction, "done", at(900))
	want := []struct {
		action, line string
		nsec         int
	}{
		{buildAction, "Step 1/3", 500},
		{buildAction, "Step 2/3", 501},
		{buildAction, "Step 3/3", 502},
		{buildAction, "migrated", 503},
		{buildAction, "warning", 200},
		{other, "other", 300},
		{buildAction, "done", 900},
	}
	kept := builds.after(0, 10)
	if len(kept) != len(want) {
		t.Fatalf("kept %d lines", len(kept))
	}
	for i, line := range want {
		entry := kept[i].entry
		if entry.GetActionId() != line.action || entry.GetLine() != line.line || !entry.GetTime().AsTime().Equal(at(line.nsec)) {
			t.Errorf("line %d = %v, want %q at %d ns", i, entry, line.line, line.nsec)
		}
	}
}

// A clock set back further than docker.MaxTimeStepBack keeps its times (issue #667).
func TestBuildOutputKeepsTheTimesOfAClockSetBack(t *testing.T) {
	builds := NewBuildOutput()
	at := time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)
	builds.line(buildAction, "before the step", at)
	builds.line(buildAction, "an hour back", at.Add(-time.Hour))
	builds.line(buildAction, "same time after it", at.Add(-time.Hour))
	builds.line(buildAction, "a second back exactly", at.Add(-time.Hour-time.Second+time.Nanosecond))
	want := []time.Time{at, at.Add(-time.Hour), at.Add(-time.Hour + time.Nanosecond), at.Add(-time.Hour + 2*time.Nanosecond)}
	kept := builds.after(0, 10)
	if len(kept) != len(want) {
		t.Fatalf("kept %d lines", len(kept))
	}
	for i, line := range kept {
		if got := line.entry.GetTime().AsTime(); !got.Equal(want[i]) {
			t.Errorf("line %d (%s): got %s, want %s", i, line.entry.GetLine(), got, want[i])
		}
	}
}

// What keeps a stream's times increasing stays bounded: streams quiet for maxBuildLines lines are
// forgotten once there are more than twice that many, and a stream that wrote since is not.
func TestBuildOutputForgetsQuietStreams(t *testing.T) {
	builds := NewBuildOutput()
	at := time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)
	builds.line(buildAction, "first", at)
	for i := range 2 * maxBuildLines {
		builds.line(fmt.Sprintf("action-%d", i), "one line", at)
		if i == 3*maxBuildLines/2 {
			builds.line(buildAction, "again", at)
		}
	}
	if len(builds.last) != maxBuildLines {
		t.Fatalf("remembers %d streams", len(builds.last))
	}
	builds.line(buildAction, "still in order", at)
	last := builds.after(0, maxBuildLines+10)
	if got := last[len(last)-1].entry; got.GetLine() != "still in order" || !got.GetTime().AsTime().Equal(at.Add(2*time.Nanosecond)) {
		t.Fatalf("last line = %v", got)
	}
}
