package buildkit

import (
	"bytes"
	"fmt"
	"strings"
	"testing"

	"github.com/moby/buildkit/client"
	digest "github.com/opencontainers/go-digest"
)

func patternedBytes(seed, n int) []byte {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
	out := make([]byte, n)
	for i := range out {
		out[i] = alphabet[(seed+i)%len(alphabet)]
	}
	return out
}

func TestPrinterBoundsPendingAfterLargeNewlineFreeUpdate(t *testing.T) {
	var got []string
	p := newPrinter(func(line string) { got = append(got, line) })
	vertex := digest.FromString("step-large")

	payload := patternedBytes(1, 3*maxPending+7)
	p.update(&client.SolveStatus{
		Logs: []*client.VertexLog{{Vertex: vertex, Data: payload}},
	})

	if len(got) != 3 {
		t.Fatalf("got %d emitted pieces before flush, want 3", len(got))
	}
	for i := range 3 {
		want := fmt.Sprintf("#1 %s", payload[i*maxPending:(i+1)*maxPending])
		if got[i] != want {
			t.Fatalf("piece %d mismatch (got len %d, want len %d)", i, len(got[i]), len(want))
		}
	}
	pending := p.pending[vertex]
	if pending == nil || pending.Len() != 7 {
		gotLen := 0
		if pending != nil {
			gotLen = pending.Len()
		}
		t.Fatalf("pending length = %d, want 7", gotLen)
	}
	if !bytes.Equal(pending.Bytes(), payload[3*maxPending:]) {
		t.Fatalf("pending tail = %q, want %q", pending.Bytes(), payload[3*maxPending:])
	}

	p.flush()
	if len(got) != 4 {
		t.Fatalf("got %d emitted pieces after flush, want 4", len(got))
	}
	wantTail := fmt.Sprintf("#1 %s", payload[3*maxPending:])
	if got[3] != wantTail {
		t.Fatalf("flushed tail = %q, want %q", got[3], wantTail)
	}
	if pending.Len() != 0 {
		t.Fatalf("pending length after flush = %d, want 0", pending.Len())
	}
}

func TestPrinterMaxPendingBoundaries(t *testing.T) {
	t.Run("exact limit stays pending until flush", func(t *testing.T) {
		var got []string
		p := newPrinter(func(line string) { got = append(got, line) })
		vertex := digest.FromString("step-exact")

		payload := patternedBytes(7, maxPending)
		p.update(&client.SolveStatus{
			Logs: []*client.VertexLog{{Vertex: vertex, Data: payload}},
		})

		if len(got) != 0 {
			t.Fatalf("got %d lines at exact limit, want 0", len(got))
		}
		if p.pending[vertex].Len() != maxPending {
			t.Fatalf("pending length = %d, want %d", p.pending[vertex].Len(), maxPending)
		}

		p.flush()
		if len(got) != 1 || got[0] != fmt.Sprintf("#1 %s", payload) {
			t.Fatalf("after flush got %d lines, want single #1 line matching payload", len(got))
		}
	})

	t.Run("one byte above limit emits one piece and keeps one byte pending", func(t *testing.T) {
		var got []string
		p := newPrinter(func(line string) { got = append(got, line) })
		vertex := digest.FromString("step-over")

		payload := patternedBytes(13, maxPending+1)
		p.update(&client.SolveStatus{
			Logs: []*client.VertexLog{{Vertex: vertex, Data: payload}},
		})

		if len(got) != 1 {
			t.Fatalf("got %d lines, want 1", len(got))
		}
		if got[0] != fmt.Sprintf("#1 %s", payload[:maxPending]) {
			t.Fatalf("first piece did not match expected #1 prefix and first maxPending bytes")
		}
		if p.pending[vertex].Len() != 1 || !bytes.Equal(p.pending[vertex].Bytes(), payload[maxPending:]) {
			t.Fatalf("pending = %q (len %d), want %q", p.pending[vertex].Bytes(), p.pending[vertex].Len(), payload[maxPending:])
		}

		p.flush()
		if len(got) != 2 || got[1] != fmt.Sprintf("#1 %s", payload[maxPending:]) {
			t.Fatalf("flushed tail = %v, want %q", got[1:], fmt.Sprintf("#1 %s", payload[maxPending:]))
		}
	})

	t.Run("exact multiple of maxPending leaves maxPending pending", func(t *testing.T) {
		var got []string
		p := newPrinter(func(line string) { got = append(got, line) })
		vertex := digest.FromString("step-triple")

		payload := patternedBytes(19, 3*maxPending)
		p.update(&client.SolveStatus{
			Logs: []*client.VertexLog{{Vertex: vertex, Data: payload}},
		})

		if len(got) != 2 {
			t.Fatalf("got %d lines, want 2", len(got))
		}
		if got[0] != fmt.Sprintf("#1 %s", payload[:maxPending]) {
			t.Fatalf("first piece did not match first maxPending bytes")
		}
		if got[1] != fmt.Sprintf("#1 %s", payload[maxPending:2*maxPending]) {
			t.Fatalf("second piece did not match second maxPending bytes")
		}
		if p.pending[vertex].Len() != maxPending {
			t.Fatalf("pending length = %d, want %d", p.pending[vertex].Len(), maxPending)
		}
	})
}

func TestPrinterPreservesCompleteLinesAndCRLF(t *testing.T) {
	var got []string
	p := newPrinter(func(line string) { got = append(got, line) })
	vertex := digest.FromString("step-crlf")

	tail := patternedBytes(29, 2*maxPending+5)
	chunk := append([]byte("alpha\nbeta\r\ngamma\r\n"), tail...)
	p.update(&client.SolveStatus{
		Logs: []*client.VertexLog{{Vertex: vertex, Data: chunk}},
	})

	if len(got) != 5 {
		t.Fatalf("got %d lines, want 5", len(got))
	}
	wantHead := []string{"#1 alpha", "#1 beta", "#1 gamma"}
	for i, want := range wantHead {
		if got[i] != want {
			t.Fatalf("line %d = %q, want %q", i, got[i], want)
		}
	}
	if got[3] != fmt.Sprintf("#1 %s", tail[:maxPending]) {
		t.Fatalf("first oversized tail piece mismatch")
	}
	if got[4] != fmt.Sprintf("#1 %s", tail[maxPending:2*maxPending]) {
		t.Fatalf("second oversized tail piece mismatch")
	}
	if p.pending[vertex].Len() != 5 {
		t.Fatalf("pending length = %d, want 5", p.pending[vertex].Len())
	}

	// Completing the pending tail with CRLF emits it cleanly without trailing CR.
	p.update(&client.SolveStatus{
		Logs: []*client.VertexLog{{Vertex: vertex, Data: []byte("\r\npart-")}},
	})
	p.update(&client.SolveStatus{
		Logs: []*client.VertexLog{{Vertex: vertex, Data: []byte("two\r\n")}},
	})

	if len(got) != 7 {
		t.Fatalf("got %d lines after completing tail, want 7", len(got))
	}
	if got[5] != fmt.Sprintf("#1 %s", tail[2*maxPending:]) {
		t.Fatalf("completed tail = %q, want %q", got[5], fmt.Sprintf("#1 %s", tail[2*maxPending:]))
	}
	if got[6] != "#1 part-two" {
		t.Fatalf("split CRLF line = %q, want %q", got[6], "#1 part-two")
	}
	if p.pending[vertex].Len() != 0 {
		t.Fatalf("pending length = %d, want 0", p.pending[vertex].Len())
	}
}

func TestPrinterInterleavesTwoVerticesAndFlushesOnce(t *testing.T) {
	var got []string
	p := newPrinter(func(line string) { got = append(got, line) })
	v1 := digest.FromString("step-one")
	v2 := digest.FromString("step-two")

	// Distinct payloads across multiple updates, including multi-chunk newline-free writes.
	v1Chunks := [][]byte{
		patternedBytes(3, 2*maxPending+11),
		patternedBytes(17, maxPending+4),
		patternedBytes(31, 9),
	}
	v2Chunks := [][]byte{
		patternedBytes(5, 13),
		patternedBytes(23, 3*maxPending+3),
		patternedBytes(41, 6),
	}

	updates := []*client.VertexLog{
		{Vertex: v1, Data: v1Chunks[0]},
		{Vertex: v2, Data: v2Chunks[0]},
		{Vertex: v2, Data: v2Chunks[1]},
		{Vertex: v1, Data: v1Chunks[1]},
		{Vertex: v1, Data: v1Chunks[2]},
		{Vertex: v2, Data: v2Chunks[2]},
	}
	for i, entry := range updates {
		p.update(&client.SolveStatus{Logs: []*client.VertexLog{entry}})
		for _, v := range []digest.Digest{v1, v2} {
			if buf := p.pending[v]; buf != nil && buf.Len() > maxPending {
				t.Fatalf("after update %d, vertex %s pending = %d, exceeds maxPending (%d)", i, v, buf.Len(), maxPending)
			}
		}
	}

	p.flush()
	afterFirstFlush := len(got)
	p.flush()
	if len(got) != afterFirstFlush {
		t.Fatalf("second flush emitted %d extra lines, want 0", len(got)-afterFirstFlush)
	}

	var rebuilt1, rebuilt2 strings.Builder
	for _, line := range got {
		switch {
		case strings.HasPrefix(line, "#1 "):
			rebuilt1.WriteString(strings.TrimPrefix(line, "#1 "))
		case strings.HasPrefix(line, "#2 "):
			rebuilt2.WriteString(strings.TrimPrefix(line, "#2 "))
		default:
			t.Fatalf("unexpected step prefix in line %q", line)
		}
	}

	want1 := string(bytes.Join(v1Chunks, nil))
	want2 := string(bytes.Join(v2Chunks, nil))
	if rebuilt1.String() != want1 {
		t.Fatalf("reconstructed step 1 len = %d, want %d", rebuilt1.Len(), len(want1))
	}
	if rebuilt2.String() != want2 {
		t.Fatalf("reconstructed step 2 len = %d, want %d", rebuilt2.Len(), len(want2))
	}
}
