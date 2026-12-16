package logship

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
)

func exited(id string) func(int) []docker.ContainerSummary {
	return func(int) []docker.ContainerSummary { return []docker.ContainerSummary{{ID: id, State: "exited"}} }
}

// #680: a container that stopped while the stream was down, here before the first scan, has its
// retained lines read from its cursor, once for the stream, however many scans list it.
func TestShipperReadsAStoppedContainerFromItsCursorOnce(t *testing.T) {
	shipper, engine, cursors, stream, ctx, cancel := world(2)
	engine.listed = exited("c2")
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
	engine.listed = exited("c2")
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
	engine.listed = exited("c2")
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

// A container followed while it ran, then stopped, was read to its end: the scans that list it
// stopped do not read it again; started again, it is followed again.
func TestShipperDoesNotReadAgainAContainerFollowedUntilItStopped(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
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
	scans := func() int {
		engine.mu.Lock()
		defer engine.mu.Unlock()
		return engine.scans
	}
	after := scans()
	eventually(t, func() bool { return scans() > after+5 })
	if follows := engine.follows(); len(follows) != 1 {
		t.Fatalf("read %v after it stopped", follows)
	}
	engine.mu.Lock()
	state = "running"
	engine.stops = make(chan struct{})
	engine.mu.Unlock()
	eventually(t, func() bool { return len(engine.follows()) == 2 })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Containers that are neither running nor stopped with output, such as created or paused ones,
// are not read.
func TestShipperLeavesOtherStatesAlone(t *testing.T) {
	shipper, engine, _, stream, ctx, cancel := world(1)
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
