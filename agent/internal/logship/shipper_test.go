package logship

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

type fakeEngine struct {
	lines []docker.LogLine
	mu    sync.Mutex
	since []time.Time
	// listed replaces the running container c1 as what ManagedContainers lists; scans counts the
	// listings, and followed the containers FollowLogs read, in order.
	listed   func(scan int) []docker.ContainerSummary
	scans    int
	followed []string
	// followErr makes the first read of a stopped container fail; stops ends a running
	// container's output as when it stops.
	followErr error
	stops     chan struct{}
	// modes says, for each read in followed, whether it followed the output or read what Docker
	// held; runs gives a container's last start, which names its run.
	modes []string
	runs  map[string]string
	// inspectRunning overrides what inspecting a container says of it running.
	inspectRunning map[string]bool
	// labels and env replace the container's defaults when set.
	labels map[string]string
	env    []string
}

func (f *fakeEngine) ManagedContainers(context.Context) ([]docker.ContainerSummary, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scans++
	if f.listed != nil {
		return f.listed(f.scans), nil
	}
	return []docker.ContainerSummary{{ID: "c1", State: "running"}}, nil
}

// state is what the latest listing says of id.
func (f *fakeEngine) state(id string) string {
	if f.listed == nil {
		return "running"
	}
	for _, c := range f.listed(f.scans) {
		if c.ID == id {
			return c.State
		}
	}
	return ""
}

func (f *fakeEngine) Container(_ context.Context, id string) (docker.Container, error) {
	var container docker.Container
	container.ID = id
	f.mu.Lock()
	container.State.Running = f.state(id) == "running"
	if running, ok := f.inspectRunning[id]; ok {
		container.State.Running = running
	}
	container.State.StartedAt = f.runs[id]
	if container.State.StartedAt == "" {
		container.State.StartedAt = "2026-12-17T10:00:00Z"
	}
	f.mu.Unlock()
	container.Config.Labels = map[string]string{NameLabel: "sk-web-r1-0", SecretEnvLabel: "TOKEN"}
	container.Config.Env = []string{"TOKEN=sk_fake_abcdefgh"}
	if f.labels != nil {
		container.Config.Labels = f.labels
	}
	if f.env != nil {
		container.Config.Env = f.env
	}
	return container, nil
}

// ReadLogs sends what the container holds and returns, as Docker does without follow.
func (f *fakeEngine) ReadLogs(_ context.Context, id string, since time.Time, emit func(docker.LogLine) error) error {
	f.mu.Lock()
	f.since = append(f.since, since)
	f.followed = append(f.followed, id)
	f.modes = append(f.modes, "read")
	failure := f.followErr
	f.followErr = nil
	f.mu.Unlock()
	if failure != nil {
		return failure
	}
	for _, line := range f.lines {
		if err := emit(line); err != nil {
			return err
		}
	}
	return nil
}

func (f *fakeEngine) FollowLogs(ctx context.Context, id string, since time.Time, emit func(docker.LogLine) error) error {
	f.mu.Lock()
	f.since = append(f.since, since)
	f.followed = append(f.followed, id)
	f.modes = append(f.modes, "follow")
	stopped := f.state(id) != "running"
	failure := f.followErr
	if stopped {
		f.followErr = nil
	}
	stops := f.stops
	f.mu.Unlock()
	if stopped && failure != nil {
		return failure
	}
	for _, line := range f.lines {
		if err := emit(line); err != nil {
			return err
		}
	}
	if stopped {
		return nil // Docker ends the output of a stopped container once it sent what it holds
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-stops:
		return nil
	}
}

func (f *fakeEngine) follows() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.followed)
}

func (f *fakeEngine) readModes() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.modes)
}

type fakeCursors struct {
	mu   sync.Mutex
	at   map[string]time.Time
	sets int
}

func (f *fakeCursors) LogCursor(_ context.Context, container string) (time.Time, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	at, ok := f.at[container]
	return at, ok, nil
}

func (f *fakeCursors) SetLogCursor(_ context.Context, container string, at time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.at[container] = at
	f.sets++
	return nil
}

type fakeStream struct {
	mu   sync.Mutex
	sent []*agentv1.ShipLogsRequest
	acks chan *agentv1.ShipLogsResponse
	ctx  context.Context
}

func (f *fakeStream) Send(frame *agentv1.ShipLogsRequest) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, frame)
	return nil
}

func (f *fakeStream) Recv() (*agentv1.ShipLogsResponse, error) {
	select {
	case ack, ok := <-f.acks:
		if !ok {
			return nil, io.EOF
		}
		return ack, nil
	case <-f.ctx.Done():
		return nil, f.ctx.Err()
	}
}

func (f *fakeStream) batches() []*agentv1.LogBatch {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*agentv1.LogBatch
	for _, frame := range f.sent {
		if batch := frame.GetBatch(); batch != nil {
			out = append(out, batch)
		}
	}
	return out
}

func ack(seq uint64) *agentv1.ShipLogsResponse {
	return &agentv1.ShipLogsResponse{Frame: &agentv1.ShipLogsResponse_Ack{Ack: &agentv1.LogAck{Seq: seq}}}
}

var base = time.Date(2026, 11, 24, 12, 0, 0, 0, time.UTC)

func world(lines int) (*Shipper, *fakeEngine, *fakeCursors, *fakeStream, context.Context, context.CancelFunc) {
	engine := &fakeEngine{}
	for i := range lines {
		at := base.Add(time.Duration(i) * time.Millisecond)
		// Resume trails Time, as when a line of the other stream is still open.
		engine.lines = append(engine.lines, docker.LogLine{Stream: docker.Stdout, Time: at, Resume: at.Add(-time.Millisecond), Text: fmt.Sprintf("line %d token=sk_fake_abcdefgh", i)})
	}
	cursors := &fakeCursors{at: map[string]time.Time{"sk-web-r1-0": base.Add(-time.Hour)}}
	ctx, cancel := context.WithCancel(context.Background())
	stream := &fakeStream{acks: make(chan *agentv1.ShipLogsResponse, 16), ctx: ctx}
	shipper := &Shipper{Engine: engine, Cursors: cursors, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Scan: time.Hour, Flush: 10 * time.Millisecond}
	return shipper, engine, cursors, stream, ctx, cancel
}

func eventually(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("condition never met")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestShipperSendsRedactedLinesFromTheCursorAndMovesItOnAck(t *testing.T) {
	shipper, engine, cursors, stream, ctx, cancel := world(3)
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 7) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	stream.mu.Lock()
	open := stream.sent[0].GetOpen()
	stream.mu.Unlock()
	if open.GetLeaseEpoch() != 7 {
		t.Fatalf("first frame: %v", stream.sent[0])
	}
	batch := stream.batches()[0]
	if batch.GetSeq() != 1 || len(batch.GetEntries()) != 3 {
		t.Fatalf("batch: %v", batch)
	}
	for _, entry := range batch.GetEntries() {
		if entry.GetContainer() != "sk-web-r1-0" || strings.Contains(entry.GetLine(), "sk_fake") || !strings.Contains(entry.GetLine(), "[redacted]") {
			t.Fatalf("entry: %v", entry)
		}
	}
	// Followed from the cursor; the cursor moves only once the control plane kept the batch, to
	// where the last line says reading again loses nothing.
	if !engine.since[0].Equal(base.Add(-time.Hour)) {
		t.Fatalf("followed from %v", engine.since[0])
	}
	if cursors.sets != 0 {
		t.Fatal("a cursor moved before its acknowledgement")
	}
	stream.acks <- ack(1)
	eventually(t, func() bool {
		cursors.mu.Lock()
		defer cursors.mu.Unlock()
		return cursors.at["sk-web-r1-0"].Equal(base.Add(time.Millisecond))
	})
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestShipperBoundsBatchesAndWaitsForAcknowledgements(t *testing.T) {
	shipper, _, _, stream, ctx, cancel := world(MaxEntries*6 + 10)
	defer cancel()
	go func() { _ = shipper.Run(ctx, stream, 1) }()
	// Four batches in flight, then nothing until one is acknowledged.
	eventually(t, func() bool { return len(stream.batches()) == MaxInFlight })
	time.Sleep(50 * time.Millisecond)
	if got := len(stream.batches()); got != MaxInFlight {
		t.Fatalf("%d batches in flight", got)
	}
	for _, batch := range stream.batches() {
		if len(batch.GetEntries()) > MaxEntries {
			t.Fatalf("a batch of %d entries", len(batch.GetEntries()))
		}
	}
	stream.acks <- ack(1)
	eventually(t, func() bool { return len(stream.batches()) == MaxInFlight+1 })
}

func TestShipperStopsOnAnAcknowledgementOutOfOrder(t *testing.T) {
	shipper, _, _, stream, ctx, cancel := world(3)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	stream.acks <- ack(9)
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("an acknowledgement out of order was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the shipper went on")
	}
}

// shipped runs the shipper over one container's lines and returns what it sent.
func shipped(t *testing.T, labels map[string]string, env []string, lines ...docker.LogLine) []*agentv1.LogEntry {
	t.Helper()
	shipper, engine, _, stream, ctx, cancel := world(0)
	engine.labels, engine.env, engine.lines = labels, env, lines
	done := make(chan error, 1)
	go func() { done <- shipper.Run(ctx, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	return stream.batches()[0].GetEntries()
}

func output(text string, truncated bool) docker.LogLine {
	return docker.LogLine{Stream: docker.Stdout, Time: base, Resume: base, Text: text, Truncated: truncated}
}

// A container created before its secret names were recorded has no label: any value may be a
// secret, so all of them are redacted, from its backlog as from new lines (#470).
func TestShipperRedactsEveryValueOfAContainerWithoutTheLabel(t *testing.T) {
	entries := shipped(t, map[string]string{NameLabel: "sk-web-r1-0"}, []string{"TOKEN=sk_fake_upgrade_secret", "MODE=production"},
		output("token=sk_fake_upgrade_secret mode=production", false))
	if got := entries[0].GetLine(); got != "token=[redacted] mode=[redacted]" {
		t.Fatalf("line %q", got)
	}
}

// An empty label is known: the container has no secret, and its values are shipped as written.
func TestShipperKeepsTheValuesOfAContainerWithAnEmptyLabel(t *testing.T) {
	entries := shipped(t, map[string]string{NameLabel: "sk-web-r1-0", SecretEnvLabel: ""}, []string{"MODE=production"},
		output("mode=production", false))
	if got := entries[0].GetLine(); got != "mode=production" {
		t.Fatalf("line %q", got)
	}
}

// Each line of a multiline secret is redacted on its own line of output, CRLF included: Docker's
// reader drops the line ends (#471).
func TestShipperRedactsEachLineOfAMultilineSecret(t *testing.T) {
	entries := shipped(t, map[string]string{NameLabel: "sk-web-r1-0", SecretEnvLabel: "KEY"}, []string{"KEY=fake-key-line-one\r\nfake-key-line-two"},
		output("fake-key-line-one", false), output("fake-key-line-two", false))
	if entries[0].GetLine() != Redacted || entries[1].GetLine() != Redacted {
		t.Fatalf("lines %q %q", entries[0].GetLine(), entries[1].GetLine())
	}
}

// A line cut at its bound that ends inside a secret loses that start too, even when a shorter
// secret sits inside it (#471).
func TestShipperRedactsTheStartOfASecretAtTheEndOfACutLine(t *testing.T) {
	entries := shipped(t, map[string]string{NameLabel: "sk-web-r1-0", SecretEnvLabel: "LONG,SHORT"}, []string{"LONG=sk_fake_long_secret_value", "SHORT=sk_fake_"},
		output(strings.Repeat("x", 32)+"sk_fake_long_sec", true))
	if got := entries[0].GetLine(); got != strings.Repeat("x", 32)+Redacted || !entries[0].GetTruncated() {
		t.Fatalf("line %q truncated %v", got, entries[0].GetTruncated())
	}
}

// lateParent is a caller's context whose end reaches the contexts derived from it only once
// release is called: it holds open the moment, real but short, between the end of the context the
// shipper is given and that of the one it derives from it.
type lateParent struct {
	context.Context
	done  chan struct{}
	mu    sync.Mutex
	after []func()
}

func (p *lateParent) Done() <-chan struct{} { return p.done }

func (p *lateParent) Err() error {
	select {
	case <-p.done:
		return context.Canceled
	default:
		return nil
	}
}

// AfterFunc is how context.WithCancel hears of a parent's end that is not one of its own kind.
func (p *lateParent) AfterFunc(f func()) func() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.after = append(p.after, f)
	return func() bool { return true }
}

// end ends the caller's context, once, without telling the contexts derived from it.
func (p *lateParent) end() {
	p.mu.Lock()
	defer p.mu.Unlock()
	select {
	case <-p.done:
	default:
		close(p.done)
	}
}

// release tells the derived contexts that the caller's has ended, ending it first if a test stopped
// before it did: a context cancelled with no error makes context.WithCancel panic, which would stop
// every test of the package.
func (p *lateParent) release() {
	p.end()
	p.mu.Lock()
	after := p.after
	p.after = nil
	p.mu.Unlock()
	for _, f := range after {
		f()
	}
}

// The stream ends with the caller's context, which can be before the shipper's own context hears
// of it: that end is a stop, not a failure, whichever of the two the shipper sees first.
func TestShipperStopsWithoutAnErrorWhenItsStreamEndsWithItsCaller(t *testing.T) {
	shipper, _, _, _, _, cancel := world(1)
	defer cancel()
	parent := &lateParent{Context: context.Background(), done: make(chan struct{})}
	defer parent.release()
	stream := &fakeStream{acks: make(chan *agentv1.ShipLogsResponse, 16), ctx: parent}
	done := make(chan error, 1)
	go func() { done <- shipper.Run(parent, stream, 1) }()
	eventually(t, func() bool { return len(stream.batches()) == 1 })
	parent.end()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the shipper stopped with %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the shipper went on")
	}
}
