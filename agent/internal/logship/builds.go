package logship

import (
	"sync"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// What the agent keeps of build output the control plane has not acknowledged yet (ADR 0032):
// beyond either bound, the oldest lines go first.
const (
	maxBuildLines = 8192
	maxBuildBytes = 8 << 20
)

// BuildOutput holds the lines of the server's builds and release tasks until the log stream
// acknowledges them. An action writes to it without ever waiting: a line that does not fit pushes
// the oldest out. A line sent on a stream that failed before its acknowledgement is sent again on
// the next one.
type BuildOutput struct {
	mu      sync.Mutex
	entries []buildEntry
	bytes   int
	next    uint64
	dropped uint64
	// last is the time of each action's stream's last line, so that their times increase, except
	// across a clock set back by more than docker.MaxTimeStepBack (see keep).
	last map[actionStream]lastLine
	// ready is signalled when a line arrives.
	ready chan struct{}
}

type buildEntry struct {
	seq   uint64
	entry *agentv1.LogEntry
}

// actionStream is one stream of an action's output.
type actionStream struct {
	action string
	stream agentv1.LogStream
}

// lastLine is the time of a stream's last line, and the line's place in the buffer's order.
type lastLine struct {
	at  time.Time
	seq uint64
}

// NewBuildOutput is an empty buffer.
func NewBuildOutput() *BuildOutput {
	return &BuildOutput{ready: make(chan struct{}, 1), last: map[actionStream]lastLine{}}
}

// Line keeps one line of an action's output, at the time it arrived (see keep).
func (b *BuildOutput) Line(actionID, line string) {
	b.line(actionID, line, time.Now())
}

func (b *BuildOutput) line(actionID, line string, at time.Time) {
	b.keep(&agentv1.LogEntry{ActionId: actionID, Stream: agentv1.LogStream_LOG_STREAM_STDOUT, Time: timestamppb.New(at), Line: line})
}

// TaskLine keeps one line of the container an action runs, a release task's, with its stream,
// Docker's time and whether it was cut. The line is already redacted and bounded.
func (b *BuildOutput) TaskLine(actionID string, line docker.LogLine) {
	stream := agentv1.LogStream_LOG_STREAM_STDOUT
	if line.Stream == docker.Stderr {
		stream = agentv1.LogStream_LOG_STREAM_STDERR
	}
	b.keep(&agentv1.LogEntry{ActionId: actionID, Stream: stream, Time: timestamppb.New(line.Time), Line: line.Text, Truncated: line.Truncated})
}

// keep buffers a line. One whose time is not after that of its stream's previous line, by at most
// docker.MaxTimeStepBack, takes that time plus a nanosecond: a coarse clock never puts a stream's
// lines out of the order they were written in (#667). A clock set back further keeps its times,
// rather than pinning every later line to the time before the step.
func (b *BuildOutput) keep(entry *agentv1.LogEntry) {
	b.mu.Lock()
	b.next++
	stream := actionStream{action: entry.GetActionId(), stream: entry.GetStream()}
	at := entry.GetTime().AsTime()
	if previous := b.last[stream]; !at.After(previous.at) && previous.at.Sub(at) <= docker.MaxTimeStepBack {
		at = previous.at.Add(time.Nanosecond)
		entry.Time = timestamppb.New(at)
	}
	b.last[stream] = lastLine{at: at, seq: b.next}
	b.forgetQuietStreams()
	b.entries = append(b.entries, buildEntry{seq: b.next, entry: entry})
	b.bytes += len(entry.GetLine())
	for len(b.entries) > maxBuildLines || b.bytes > maxBuildBytes {
		b.bytes -= len(b.entries[0].entry.GetLine())
		b.entries = b.entries[1:]
		b.dropped++
	}
	b.mu.Unlock()
	select {
	case b.ready <- struct{}{}:
	default:
	}
}

// forgetQuietStreams bounds what keep remembers: past twice maxBuildLines streams, it forgets those
// that wrote nothing in the last maxBuildLines lines, whose actions have most likely ended. It runs
// with b.mu held.
func (b *BuildOutput) forgetQuietStreams() {
	if len(b.last) <= 2*maxBuildLines {
		return
	}
	for stream, last := range b.last {
		if last.seq+maxBuildLines <= b.next {
			delete(b.last, stream)
		}
	}
}

// after returns up to limit lines that follow seq, oldest first.
func (b *BuildOutput) after(seq uint64, limit int) []buildEntry {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []buildEntry
	for _, entry := range b.entries {
		if entry.seq > seq {
			out = append(out, entry)
			if len(out) == limit {
				break
			}
		}
	}
	return out
}

// acknowledged forgets the lines up to seq: the control plane has them.
func (b *BuildOutput) acknowledged(seq uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	kept := 0
	for kept < len(b.entries) && b.entries[kept].seq <= seq {
		b.bytes -= len(b.entries[kept].entry.GetLine())
		kept++
	}
	b.entries = b.entries[kept:]
}

// Dropped is how many lines were pushed out before the stream took them.
func (b *BuildOutput) Dropped() uint64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.dropped
}
