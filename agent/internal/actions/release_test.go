package actions

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/types/known/durationpb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/logship"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// taskSink records a release task's lines, as the log stream's buffer receives them.
type taskSink struct {
	mu    sync.Mutex
	lines []taskLine
}

type taskLine struct {
	action string
	line   docker.LogLine
}

func (s *taskSink) TaskLine(actionID string, line docker.LogLine) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lines = append(s.lines, taskLine{action: actionID, line: line})
}

func (s *taskSink) texts() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	texts := make([]string, 0, len(s.lines))
	for _, line := range s.lines {
		texts = append(texts, line.line.Text)
	}
	return texts
}

const taskSecret = "postgres://private-secret" //nolint:gosec // validSpec's fake value

// runTask runs a release task of validSpec, whose DATABASE_URL is taskSecret, with its output
// going to lines, if any, and answers its last update once the action has returned.
func runTask(t *testing.T, engine *fakeEngine, lines TaskLines, drain, timeout time.Duration, change ...func(*agentv1.ContainerSpec)) *agentv1.ActionUpdate {
	t.Helper()
	var options []Option
	if lines != nil {
		options = append(options, func(o *handlerOptions) { o.tasks = &taskOutput{lines: lines, drain: drain} })
	}
	d := &Dispatcher{Journal: open(t), Handlers: dockerHandlers(engine, nil, &fakeProber{}, nil, options...), Epoch: func() uint64 { return 3 }}
	out := &recorder{}
	spec := validSpec()
	spec.Name = "sk-api-r42-release"
	for _, apply := range change {
		apply(spec)
	}
	d.Handle(context.Background(), &agentv1.ActionRequest{ActionId: testID, IdempotencyKey: "d:task", LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(time.Minute).UnixMilli(),
		Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Spec: spec, Timeout: durationpb.New(timeout)}}}, out.send)
	return out.last(t)
}

func printed(at time.Time, texts ...string) []docker.LogLine {
	lines := make([]docker.LogLine, 0, len(texts))
	for i, text := range texts {
		lines = append(lines, docker.LogLine{Stream: docker.Stdout, Time: at.Add(time.Duration(i) * time.Millisecond), Text: text})
	}
	return lines
}

// Issue #265: a release task's output reaches the log stream under its action, with its stream
// and Docker's time, read from the container's start.
func TestReleaseTaskSendsItsOutputUnderItsAction(t *testing.T) {
	engine := newFakeEngine()
	engine.exitCode = 1
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	engine.output = append(printed(at, "Running migrations"), docker.LogLine{Stream: docker.Stderr, Time: at.Add(time.Second), Text: "relation already exists"})
	sink := &taskSink{}
	update := runTask(t, engine, sink, time.Second, time.Minute)
	if !succeeded(update) || update.GetResult().GetReleaseTask().GetExitCode() != 1 {
		t.Fatalf("release task: %v", update)
	}
	if len(sink.lines) != 2 || sink.lines[0].action != testID || sink.lines[1].action != testID ||
		sink.lines[0].line.Text != "Running migrations" || !sink.lines[0].line.Time.Equal(at) ||
		sink.lines[1].line.Stream != docker.Stderr || sink.lines[1].line.Text != "relation already exists" {
		t.Fatalf("lines = %+v", sink.lines)
	}
	if len(engine.since) != 1 || !engine.since[0].IsZero() {
		t.Fatalf("output not read from the container's start: %v", engine.since)
	}
	if engine.following != 0 || engine.removedFollowed != 0 || len(engine.containers) != 0 {
		t.Fatalf("follower left running (%d), container removed under it (%d) or kept (%d)", engine.following, engine.removedFollowed, len(engine.containers))
	}
	// Without a sink, nothing is followed.
	quiet := newFakeEngine()
	quiet.output = printed(at, "nobody reads this")
	if update := runTask(t, quiet, nil, time.Second, time.Minute); !succeeded(update) || len(quiet.since) != 0 {
		t.Fatalf("followed without a sink: %v %v", update, quiet.since)
	}
}

// The task's own secret values never leave the server, whole or as the start of a line cut at
// its bound; a line stays valid UTF-8 within the bound, and says when it was cut.
func TestReleaseTaskOutputIsRedactedAndBounded(t *testing.T) {
	engine := newFakeEngine()
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	full := strings.Repeat("a", docker.MaxLogLine-len(taskSecret)) + taskSecret
	// A secret of 8 bytes is shorter than "[redacted]": a full line of them grows past the bound.
	const short = "k8s-tok1"
	keys := strings.Repeat(short+" ", docker.MaxLogLine/(len(short)+1))
	engine.output = []docker.LogLine{
		{Stream: docker.Stdout, Time: at, Text: "connecting to " + taskSecret + "?sslmode=require"},
		// Docker cut this line at its bound in the middle of the secret.
		{Stream: docker.Stderr, Time: at, Text: strings.Repeat("b", docker.MaxLogLine-12) + taskSecret[:12], Truncated: true},
		// A full line whose secret is longer than "[redacted]": shorter, and not cut.
		{Stream: docker.Stdout, Time: at, Text: full},
		// Invalid UTF-8, as a broken daemon could send it, made valid, and longer: cut again.
		{Stream: docker.Stdout, Time: at, Text: "bad \xff\xfe byte"},
		{Stream: docker.Stdout, Time: at, Text: strings.Repeat("é", docker.MaxLogLine/2-1) + "\xff"},
		{Stream: docker.Stdout, Time: at, Text: "info"},
		{Stream: docker.Stdout, Time: at, Text: keys},
	}
	sink := &taskSink{}
	withKey := func(spec *agentv1.ContainerSpec) {
		spec.Secrets = append(spec.Secrets, &agentv1.SecretEnv{Name: "API_KEY", Version: 1, Value: []byte(short)})
	}
	if update := runTask(t, engine, sink, time.Second, time.Minute, withKey); !succeeded(update) {
		t.Fatalf("release task: %v", update)
	}
	texts := sink.texts()
	if len(texts) != 7 {
		t.Fatalf("lines = %q", texts)
	}
	for i, text := range texts {
		if strings.Contains(text, taskSecret[:logship.MinSecret]) || strings.Contains(text, short) {
			t.Fatalf("line %d holds a secret: %q", i, text[max(0, len(text)-64):])
		}
		if !utf8.ValidString(text) || len(text) > docker.MaxLogLine {
			t.Fatalf("line %d is not bounded UTF-8: %d bytes", i, len(text))
		}
	}
	if texts[0] != "connecting to [redacted]?sslmode=require" || !strings.HasSuffix(texts[1], "b[redacted]") || !sink.lines[1].line.Truncated {
		t.Fatalf("not redacted: %q, %q", texts[0], texts[1][len(texts[1])-16:])
	}
	if !strings.HasSuffix(texts[2], "a[redacted]") || sink.lines[2].line.Truncated {
		t.Fatalf("full line: %q truncated %t", texts[2][len(texts[2])-16:], sink.lines[2].line.Truncated)
	}
	if texts[3] != "bad "+string(utf8.RuneError)+" byte" || !sink.lines[4].line.Truncated || texts[5] != "info" || sink.lines[5].line.Truncated {
		t.Fatalf("not made valid and bounded: %q, %d bytes truncated %t", texts[3], len(texts[4]), sink.lines[4].line.Truncated)
	}
	if !strings.HasPrefix(texts[6], "[redacted] [redacted] ") || !sink.lines[6].line.Truncated {
		t.Fatalf("grown line: %q truncated %t", texts[6][:32], sink.lines[6].line.Truncated)
	}
}

// A task that exits before its follower attaches loses nothing: the output is read from the start.
func TestReleaseTaskOutputIsReadAfterAQuickExit(t *testing.T) {
	engine := newFakeEngine()
	engine.attachLate = true
	engine.output = printed(time.Now().Add(-time.Minute), "done in 3 ms")
	sink := &taskSink{}
	if update := runTask(t, engine, sink, 5*time.Second, time.Minute); !succeeded(update) {
		t.Fatalf("release task: %v", update)
	}
	if texts := sink.texts(); len(texts) != 1 || texts[0] != "done in 3 ms" {
		t.Fatalf("lines = %q", texts)
	}
}

// Following is best effort: its failure changes nothing of the task's result.
func TestReleaseTaskResultDoesNotDependOnItsOutput(t *testing.T) {
	engine := newFakeEngine()
	engine.exitCode = 3
	engine.followErr = errors.New("docker logs: status 500")
	sink := &taskSink{}
	update := runTask(t, engine, sink, time.Second, time.Minute)
	if !succeeded(update) || update.GetResult().GetReleaseTask().GetExitCode() != 3 || len(engine.containers) != 0 {
		t.Fatalf("release task: %v", update)
	}
	if len(sink.lines) != 0 || engine.following != 0 {
		t.Fatalf("lines = %v, following %d", sink.lines, engine.following)
	}
}

// The follower never outlives its step: a task that times out, or output that does not end once
// the task has exited, still ends with the follower stopped and the container removed.
func TestReleaseTaskStopsFollowingOnEveryPath(t *testing.T) {
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	hanging := newFakeEngine()
	hanging.hang = true
	hanging.followHang = true
	hanging.output = printed(at, "waiting for the database")
	sink := &taskSink{}
	if update := runTask(t, hanging, sink, 50*time.Millisecond, time.Second); succeeded(update) {
		t.Fatalf("a task past its timeout succeeded: %v", update)
	}
	if hanging.following != 0 || hanging.removedFollowed != 0 || len(hanging.stopped) != 1 || len(hanging.containers) != 0 || len(sink.texts()) != 1 {
		t.Fatalf("following %d, stopped %v, containers %d, lines %q", hanging.following, hanging.stopped, len(hanging.containers), sink.texts())
	}
	endless := newFakeEngine()
	endless.exitCode = 2
	endless.followHang = true
	endless.output = printed(at, "migrated")
	started := time.Now()
	update := runTask(t, endless, &taskSink{}, 50*time.Millisecond, time.Minute)
	if !succeeded(update) || update.GetResult().GetReleaseTask().GetExitCode() != 2 {
		t.Fatalf("release task: %v", update)
	}
	if endless.following != 0 || endless.removedFollowed != 0 || len(endless.containers) != 0 || time.Since(started) > 10*time.Second {
		t.Fatalf("following %d, containers %d, after %s", endless.following, len(endless.containers), time.Since(started))
	}
}

// A task never waits for its output: past the buffer's bounds, the oldest lines go.
func TestReleaseTaskFloodDoesNotBlockIt(t *testing.T) {
	engine := newFakeEngine()
	const flood = 20_000
	texts := make([]string, flood)
	for i := range texts {
		texts[i] = "row " + strings.Repeat("x", 64)
	}
	engine.output = printed(time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC), texts...)
	buffer := logship.NewBuildOutput()
	started := time.Now()
	if update := runTask(t, engine, buffer, 5*time.Second, time.Minute); !succeeded(update) {
		t.Fatalf("release task: %v", update)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("the task waited %s for its output", took)
	}
	// 8192 lines are kept for the log stream, which nobody reads here.
	if dropped := buffer.Dropped(); dropped != flood-8192 {
		t.Fatalf("dropped %d lines", dropped)
	}
}
