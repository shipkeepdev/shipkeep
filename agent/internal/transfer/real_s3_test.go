//go:build integration

package transfer

// A backup sent to a real S3-compatible storage (ADR 0038, #229), with s3test as the control plane. Run
// with `go test -tags integration ./agent/internal/transfer/`. SHIPKEEP_IT_S3_BYTES, optional, is the
// size of what is sent.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/netip"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// stream is size bytes that can be made again, without holding them.
func stream(size int64) io.Reader {
	return io.LimitReader(rand.NewChaCha8([32]byte{1}), size)
}

// realStorage is a storage with an upload under way, a client of it, and a backup for a new target.
func realStorage(t *testing.T) (*s3test.ControlPlane, *Client, *age.HybridIdentity, Job) {
	t.Helper()
	control := s3test.New(t, testKey)
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	job, err := NewJob(testAction, &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), FirstLine: testLine, PartSizeBytes: 16 << 20})
	if err != nil {
		t.Fatal(err)
	}
	control.Start()
	// The storage is on the loopback, which no configuration can open.
	return control, New(control, slog.New(slog.NewTextHandler(os.Stderr, nil)), netip.MustParsePrefix("127.0.0.0/8")), identity, job
}

func TestRealS3KeepsAnArchiveOnlyItsTargetOpens(t *testing.T) {
	control, client, identity, job := realStorage(t)
	size := int64(40<<20 + 7)
	if text := os.Getenv("SHIPKEEP_IT_S3_BYTES"); text != "" {
		var err error
		if size, err = strconv.ParseInt(text, 10, 64); err != nil {
			t.Fatal(err)
		}
	}
	var peak uint64
	result, err := client.Upload(t.Context(), job, func(_ context.Context, archive io.Writer) error {
		source, piece, stats := stream(size), make([]byte, 1<<20), runtime.MemStats{}
		for {
			n, err := source.Read(piece)
			if _, failed := archive.Write(piece[:n]); failed != nil {
				return failed
			}
			runtime.ReadMemStats(&stats)
			peak = max(peak, stats.HeapInuse)
			if errors.Is(err, io.EOF) {
				return nil
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d bytes in %d parts in %v, %d MiB of heap at most", result.Size, result.Parts, result.Duration.Round(time.Millisecond), peak>>20)
	if peak > 80<<20 {
		t.Errorf("%d MiB of heap for parts of 16 MiB", peak>>20)
	}

	control.Complete(result.Parts, result.Size)
	// The agent reads it back by ranges, other ones than it was sent in, and gives what was sent.
	source := &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Identity: identity.String(), FirstLine: testLine, PartSizeBytes: 17 << 20}
	restore, err := NewRestore(testAction, source, uint64(result.Size), result.SHA256) //nolint:gosec // an archive's size
	if err != nil {
		t.Fatal(err)
	}
	reader := s3test.Reader{ControlPlane: control, Size: result.Size, PartSize: 17 << 20}
	back, given := New(reader, slog.New(slog.NewTextHandler(os.Stderr, nil)), netip.MustParsePrefix("127.0.0.0/8")), sha256.New()
	read, err := back.Download(t.Context(), restore, func(_ context.Context, archive io.ReadCloser) error {
		n, err := io.Copy(given, archive)
		if n != size {
			t.Errorf("%d bytes given of %d", n, size)
		}
		return err
	})
	if err != nil || read.SHA256 != result.SHA256 {
		t.Fatalf("%+v: %v", read, err)
	}
	t.Logf("read back in %d parts in %v", read.Parts, read.Duration.Round(time.Millisecond))
	// The storage itself refuses an address for another range than the one it signs.
	reader.Size--
	back = New(reader, slog.New(slog.DiscardHandler), netip.MustParsePrefix("127.0.0.0/8"))
	back.waits.resend, back.waits.resendMax = time.Millisecond, time.Millisecond
	if _, err := back.Download(t.Context(), restore, func(_ context.Context, archive io.ReadCloser) error {
		_, err := io.Copy(io.Discard, archive)
		return err
	}); !errors.Is(err, ErrStorageRefused) {
		t.Fatalf("another range: %v", err)
	}
	// Read back, it has the size and the SHA-256 of the copy, and opens to what was sent.
	response := control.Do(http.MethodGet, nil, nil, "")
	defer response.Body.Close() //nolint:errcheck // read-only body
	archive := sha256.New()
	opened, err := age.Decrypt(io.TeeReader(response.Body, archive), identity)
	if err != nil {
		t.Fatal(err)
	}
	line := make([]byte, len(testLine)+1)
	if _, err := io.ReadFull(opened, line); err != nil || string(line) != testLine+"\n" {
		t.Fatalf("first line %q: %v", line, err)
	}
	got, want := sha256.New(), sha256.New()
	if n, err := io.Copy(got, opened); err != nil || n != size {
		t.Fatalf("opened %d bytes of %d: %v", n, size, err)
	}
	_, _ = io.Copy(want, stream(size))
	if !bytes.Equal(got.Sum(nil), want.Sum(nil)) || !bytes.Equal(given.Sum(nil), want.Sum(nil)) || hex.EncodeToString(archive.Sum(nil)) != result.SHA256 {
		t.Fatal("the archive is not the one that was sent")
	}
}

// An upload the control plane aborted takes no more parts, and one that fails leaves no object.
func TestRealS3UploadThatWasAbortedTakesNothing(t *testing.T) {
	control, client, _, job := realStorage(t)
	// The storage compares a part with its Content-MD5, although the address does not sign that header.
	wrong := control.Do(http.MethodPut, control.Upload(1), map[string]string{"Content-MD5": "1B2M2Y8AsgTpgAmY7PhCfg=="}, "not empty")
	if _ = wrong.Body.Close(); wrong.StatusCode != http.StatusBadRequest {
		t.Fatalf("a changed part is taken: %d", wrong.StatusCode)
	}
	_, err := client.Upload(t.Context(), job, func(_ context.Context, archive io.Writer) error {
		for piece := range 4 {
			if piece == 2 {
				if err := control.Abort(); err != nil { //nolint:contextcheck // the control plane's request, not the copy's
					return err
				}
			}
			if _, err := io.Copy(archive, stream(16<<20)); err != nil {
				return err
			}
		}
		return nil
	})
	if !errors.Is(err, ErrStorageRefused) {
		t.Fatalf("an aborted upload: %v", err)
	}
	if control.Stored() {
		t.Fatal("an object is there")
	}
}
