package logship

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
)

// exitedC2 lists one stopped container, c2.
func exitedC2(int) []docker.ContainerSummary {
	return []docker.ContainerSummary{{ID: "c2", State: "exited"}}
}

// #680: a container that stopped while the stream was down, here before the first scan, has its
// retained lines read from its cursor, once for the stream, however many scans list it.
func TestShipperReadsAStoppedContainerFromItsCursorOnce(t *testing.T) {
	shipper, engine, cursors, stream, ctx, cancel := world(2)
	defer cancel()
	engine.listed = exitedC2
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	eventually(t, func() bool {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans > 5
	})
	if follows := engine.follows(); !slices.Equal(follows, []string{"c2"}) {
		t.Fatalf("read %v, want c2 once", follows)
	}
	if !engine.since[0].Equal(base.Add(-time.Hour)) || len(stream.batches()[0].GetEntries()) != 2 {
		t.Fatalf("read from %v, batch %v", engine.since[0], stream.batches()[0])
	}
	// Kept by the control plane: its cursor moves, as for a running container.
	stream.acks <- ack(1)
	eventually(t, func() bool {
		cursors.mu.Lock()
		defer cursors.mu.Unlock()
		return cursors.at["sk-web-r1-0"].Equal(base) // where the last line says reading again loses nothing
	})
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// #680: lines sent but never acknowledged, as when the stream is replaced while draining, are read
// again by the next stream, from the cursor that did not move.
func TestShipperReadsAStoppedContainerAgainOnTheNextStream(t *testing.T) {
	shipper, engine, cursors, stream, ctx, cancel := world(2)
	defer cancel()
	engine.listed = exitedC2
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if cursors.sets != 0 {
		t.Fatal("a cursor moved without an acknowledgement")
	}
	shipper2, _, _, stream2, ctx2, cancel2 := world(0)
	defer cancel2()
	shipper2.Engine, shipper2.Cursors = engine, cursors
	done2 := make(chan error, 1)
	go func() { done2 <- shipper2.Run(ctx2, stream2, 2) }()
	eventually(t, func() bool { return len(stream2.batches()) == 1 })
	cancel2()
	if err := <-done2; err != nil {
		t.Fatal(err)
	}
	if follows := engine.follows(); !slices.Equal(follows, []string{"c2", "c2"}) || !engine.since[1].Equal(base.Add(-time.Hour)) {
		t.Fatalf("read %v, the second time from %v", follows, engine.since[1])
	}
}

// A read that fails is tried again at the next scan.
func TestShipperRetriesAStoppedContainerWhoseReadFailed(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
	defer cancel()
	engine.listed = exitedC2
	engine.followErr = errors.New("daemon busy")
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if follows := engine.follows(); len(follows) != 2 {
		t.Fatalf("read %v, want a failed read and a retry", follows)
	}
}

// A container followed while it ran, then stopped, is read once more from its cursor, with a read
// that never waits: Docker may have closed the followed stream before it stopped, and a line may
// arrive twice. Later scans do not read that run again; started again, it is followed again.
func TestShipperReadsOnceAContainerFollowedUntilItStopped(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
	defer cancel()
	stopped := make(chan struct{})
	engine.stops = stopped
	state := "running"
	engine.listed = func(int) []docker.ContainerSummary {
		return []docker.ContainerSummary{{ID: "c1", State: state}}
	}
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(engine.follows()) == 1 })
	engine.mu.Lock()
	state = "exited"
	engine.mu.Unlock()
	close(stopped)
	eventually(t, func() bool { return len(engine.follows()) == 2 })
	scans := func() int {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans
	}
	after := scans()
	eventually(t, func() bool { return scans() > after+5 })
	if modes := engine.readModes(); !slices.Equal(modes, []string{"follow", "read"}) {
		t.Fatalf("reads %v after it stopped, want one follow then one read", modes)
	}
	engine.mu.Lock()
	state = "running"
	engine.stops = make(chan struct{})
	engine.mu.Unlock()
	eventually(t, func() bool { return len(engine.follows()) == 3 })
	if modes := engine.readModes(); modes[2] != "follow" {
		t.Fatalf("started again, read with %v", modes)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// CodeRabbit on #685: a stopped container read to its end, started again between two scans, then
// stopped again, has a new run whose lines are read; the run read already is not read again.
func TestShipperReadsTheNewRunOfAContainerRestartedBetweenScans(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
	defer cancel()
	engine.listed = exitedC2
	engine.runs = map[string]string{"c2": "2026-12-17T10:00:00Z"}
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(engine.follows()) == 1 })
	scans := func() int {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans
	}
	after := scans()
	eventually(t, func() bool { return scans() > after+5 })
	if reads := engine.follows(); len(reads) != 1 {
		t.Fatalf("the run read already was read %d times", len(reads))
	}
	// Started, written to and stopped between two scans: the scans only ever list it stopped.
	engine.mu.Lock()
	engine.runs["c2"] = "2026-12-17T10:05:00Z"
	engine.mu.Unlock()
	eventually(t, func() bool { return len(engine.follows()) == 2 })
	after = scans()
	eventually(t, func() bool { return scans() > after+5 })
	if modes := engine.readModes(); !slices.Equal(modes, []string{"read", "read"}) {
		t.Fatalf("reads %v, want one per run", modes)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// CodeRabbit on #685: a container listed stopped that runs again by the time it is read is left to
// the scans that list it running, which follow it; no read of a stopped container ever follows its
// output, so none keeps a place of the drains.
func TestShipperNeverFollowsAContainerListedStopped(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
	defer cancel()
	// Listed exited, running when inspected: started meanwhile.
	listing := "exited"
	engine.listed = func(int) []docker.ContainerSummary {
		return []docker.ContainerSummary{{ID: "c1", State: listing}}
	}
	engine.inspectRunning = map[string]bool{"c1": true}
	engine.stops = make(chan struct{})
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	scans := func() int {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans
	}
	eventually(t, func() bool { return scans() > 5 })
	if reads := engine.follows(); len(reads) != 0 {
		t.Fatalf("a container running when inspected was read as stopped: %v", engine.readModes())
	}
	// The next scans list it running: followed.
	engine.mu.Lock()
	listing = "running"
	engine.mu.Unlock()
	eventually(t, func() bool { return len(engine.follows()) == 1 })
	// Five stopped containers: every one is read, with reads that do not wait for more output.
	engine.mu.Lock()
	engine.inspectRunning = nil
	engine.listed = func(int) []docker.ContainerSummary {
		list := make([]docker.ContainerSummary, 0, 5)
		for _, id := range []string{"s1", "s2", "s3", "s4", "s5"} {
			list = append(list, docker.ContainerSummary{ID: id, State: "exited"})
		}
		return list
	}
	engine.mu.Unlock()
	eventually(t, func() bool { return len(engine.follows()) == 6 })
	for i, mode := range engine.readModes()[1:] {
		if mode != "read" {
			t.Fatalf("stopped container %d read with %s", i, mode)
		}
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Containers that are neither running nor stopped with output, such as created or paused ones,
// are not read.
func TestShipperLeavesOtherStatesAlone(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
	defer cancel()
	engine.listed = func(int) []docker.ContainerSummary {
		return []docker.ContainerSummary{{ID: "a", State: "created"}, {ID: "b", State: "paused"}, {ID: "c", State: "restarting"}}
	}
	shipper.Scan = time.Millisecond
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans > 5
	})
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if follows := engine.follows(); len(follows) != 0 {
		t.Fatalf("read %v", follows)
	}
}
