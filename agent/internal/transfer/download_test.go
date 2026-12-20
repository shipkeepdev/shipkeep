package transfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/durationpb"
	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// shelf serves one object by ranges, as a bucket does.
type shelf struct {
	*world
	object []byte
	// asked are the ranges asked for; answer, when set, decides an answer.
	asked  []string
	answer func(w http.ResponseWriter, r *http.Request, try int) bool
	// given is what the sink read.
	given []byte
}

// sealed is an archive of data that starts with line, for recipient.
func sealed(t *testing.T, recipient age.Recipient, line string, data []byte) []byte {
	t.Helper()
	var sealed bytes.Buffer
	archive, err := age.Encrypt(&sealed, recipient)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write(append([]byte(line), data...)); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return sealed.Bytes()
}

func newShelf(t *testing.T, object []byte) *shelf {
	t.Helper()
	s := &shelf{world: newWorld(t), object: object}
	s.storage.Config.Handler = http.HandlerFunc(s.get)
	s.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
		return s.sign(first, count), nil
	}
	return s
}

// put replaces the object by an archive of data for this target, and is that archive's restore.
func (s *shelf) put(t *testing.T, data []byte) Restore {
	t.Helper()
	s.object = sealed(t, s.identity.Recipient(), testLine+"\n", data)
	return s.restoreOf(t, s.object)
}

// restoreOf is the restore of an archive of which size and SHA-256 were recorded.
func (s *shelf) restoreOf(t *testing.T, object []byte) Restore {
	t.Helper()
	sum := sha256.Sum256(object)
	restore, err := NewRestore(testAction, s.source(s.storage.host()), uint64(len(object)), hex.EncodeToString(sum[:]))
	if err != nil {
		t.Fatal(err)
	}
	restore.partSize = testPart
	return restore
}

func (s *shelf) source(host string) *agentv1.S3Target {
	return &agentv1.S3Target{EndpointHost: host, ObjectKey: testKey, Identity: s.identity.String(), FirstLine: testLine, PartSizeBytes: 16 << 20}
}

func (s *shelf) sign(first, count uint32) *agentv1.SignTransferResponse {
	answer := &agentv1.SignTransferResponse{ValidFor: durationpb.New(15 * time.Minute)}
	for part := first; part < first+count; part++ {
		answer.Parts = append(answer.Parts, &agentv1.SignedPart{Number: part, Url: s.signer.base + "/bucket/" + testKey + "?X-Amz-Signature=" + testSignature + "&X-Amz-SignedHeaders=host%3Brange"})
	}
	return answer
}

func (s *shelf) get(w http.ResponseWriter, r *http.Request) {
	s.asked = append(s.asked, r.Header.Get("Range"))
	if s.answer != nil && s.answer(w, r, len(s.asked)) {
		return
	}
	if r.Method != http.MethodGet || r.URL.Path != "/bucket/"+testKey || r.Header.Get("Range") == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(s.object))
}

// download gives the archive to a sink that keeps what it read.
func (s *shelf) download(ctx context.Context, restore Restore) (Result, error) {
	s.given = nil
	return s.client.Download(ctx, restore, func(_ context.Context, archive io.ReadCloser) error {
		var err error
		s.given, err = io.ReadAll(archive)
		return err
	})
}

// What was sent comes back, part by part, whatever its size, and nothing secret is said.
func TestDownloadGivesWhatWasSent(t *testing.T) {
	for name, size := range map[string]int{"nothing": 0, "a byte": 1, "less than a part": 1000, "a whole chunk": 64<<10 - len(testLine) - 1, "a chunk and a byte": 64<<10 - len(testLine), "many parts": 5*testPart + 123} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			data := random(t, size)
			sent, err := w.client.Upload(t.Context(), w.job, from(data))
			if err != nil {
				t.Fatal(err)
			}
			s := newShelf(t, w.storage.archive(t, sent.Parts))
			s.identity = w.identity
			restore, err := NewRestore(testAction, s.source(s.storage.host()), uint64(sent.Size), sent.SHA256) //nolint:gosec // an archive's size
			if err != nil {
				t.Fatal(err)
			}
			restore.partSize = testPart
			got, err := s.download(t.Context(), restore)
			if err != nil || !bytes.Equal(s.given, data) {
				t.Fatalf("%d bytes of %d: %v", len(s.given), size, err)
			}
			if got.Size != sent.Size || got.SHA256 != sent.SHA256 || int(got.Parts) != len(s.asked) || got.Parts != sent.Parts {
				t.Fatalf("%+v in %d requests, sent %+v", got, len(s.asked), sent)
			}
			if restore.Subject() != "postgresql-18" {
				t.Fatalf("subject %q", restore.Subject())
			}
			s.silent(t, nil)
		})
	}
}

// Before its first line proved which backup it is, nothing of an archive reaches the sink: not of one
// that someone with the public key made, nor of an older one, nor of another database's.
func TestDownloadRefusesAnotherArchive(t *testing.T) {
	stranger, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	const nonce = "0000000000000000000000000000000000000000000000000000000000000000"
	data := []byte("DROP TABLE users;")
	for name, object := range map[string]func(s *shelf) []byte{
		"a forged one": func(s *shelf) []byte {
			return sealed(t, s.identity.Recipient(), strings.Replace(testLine, testNonce, nonce, 1)+"\n", data)
		},
		"an older one": func(s *shelf) []byte {
			return sealed(t, s.identity.Recipient(), strings.Replace(testLine, "0b1", "0b0", 1)+"\n", data)
		},
		"another database's": func(s *shelf) []byte {
			return sealed(t, s.identity.Recipient(), strings.Replace(testLine, "postgresql-18", "postgresql-17", 1)+"\n", data)
		},
		"without a first line": func(s *shelf) []byte { return sealed(t, s.identity.Recipient(), "", data) },
		"a first line, longer": func(s *shelf) []byte { return sealed(t, s.identity.Recipient(), testLine+" \n", data) },
		"a first line, cut":    func(s *shelf) []byte { return sealed(t, s.identity.Recipient(), testLine[:20], nil) },
		"for another key":      func(*shelf) []byte { return sealed(t, stranger.Recipient(), testLine+"\n", data) },
		"in clear":             func(*shelf) []byte { return append([]byte(testLine+"\n"), data...) },
		"an endless age header": func(*shelf) []byte {
			return append([]byte("age-encryption.org/v1\n-> "), bytes.Repeat([]byte("a"), 3<<20)...)
		},
		"a single byte": func(*shelf) []byte { return []byte("a") },
	} {
		t.Run(name, func(t *testing.T) {
			s := newShelf(t, nil)
			s.object = object(s)
			_, err := s.client.Download(t.Context(), s.restoreOf(t, s.object), func(context.Context, io.ReadCloser) error {
				t.Error("the sink was asked")
				return nil
			})
			if !errors.Is(err, ErrArchiveReplaced) {
				t.Fatal(err)
			}
			s.silent(t, err)
		})
	}
	// One of another size is known before a byte of it is read.
	s := newShelf(t, nil)
	restore := s.put(t, random(t, 3*testPart))
	for name, object := range map[string][]byte{"shorter": s.object[:len(s.object)-testPart], "shorter than a part": s.object[:10], "longer": append(slices.Clone(s.object), 0)} {
		s.object = object
		if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrArchiveReplaced) || s.given != nil {
			t.Errorf("%s: %v, %d bytes given", name, err, len(s.given))
		}
	}
}

// An archive that was cut or changed ends with an error, and its last bytes are never given: a tool
// that needs all of its input fails with it.
func TestDownloadNeverEndsADamagedArchive(t *testing.T) {
	data := random(t, 5*testPart+123)
	for name, damage := range map[string]func(archive []byte) []byte{
		"cut in a chunk":            func(a []byte) []byte { return a[:len(a)-5000] },
		"cut by a byte":             func(a []byte) []byte { return a[:len(a)-1] },
		"cut after a whole chunk":   func(a []byte) []byte { return a[:len(a)-(len(testLine)+1+len(data))%(64<<10)-16] },
		"cut after its first chunk": func(a []byte) []byte { return a[:70_000] },
		"a bit changed at the end":  func(a []byte) []byte { a[len(a)-1] ^= 1; return a },
		"a bit changed inside":      func(a []byte) []byte { a[3*testPart] ^= 1; return a },
		"longer":                    func(a []byte) []byte { return append(a, 0) },
		"twice":                     func(a []byte) []byte { return append(a, a...) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newShelf(t, nil)
			s.put(t, data)
			// Its size and its sum are those of what is there: only age tells.
			s.object = damage(s.object)
			_, err := s.download(t.Context(), s.restoreOf(t, s.object))
			if !errors.Is(err, ErrArchiveDamaged) || len(s.given) >= len(data) || !bytes.HasPrefix(data, s.given) {
				t.Fatalf("%v with %d bytes given of %d", err, len(s.given), len(data))
			}
			s.silent(t, err)
		})
	}
	// Whole for age, and not what was sent all the same.
	s := newShelf(t, nil)
	restore := s.put(t, data)
	restore.sum = strings.Repeat("ab", 32)
	if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrArchiveDamaged) || len(s.given) >= len(data) {
		t.Fatalf("%v with %d bytes given", err, len(s.given))
	}
	// Two archives of one target, one after the other: the second half of another backup is no end.
	s = newShelf(t, nil)
	s.put(t, data)
	other := slices.Clone(s.object)
	restore = s.put(t, data)
	s.object = append(slices.Clone(s.object[:3*testPart]), other[3*testPart:]...)
	if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrArchiveDamaged) || len(s.given) > 3*testPart {
		t.Fatalf("%v with %d bytes given", err, len(s.given))
	}
}

// A part is asked for again up to five times, at a new address, and no more than what it misses.
func TestDownloadAsksForAPartAgain(t *testing.T) {
	s := newShelf(t, nil)
	data := random(t, 3*testPart)
	restore := s.put(t, data)
	s.answer = func(w http.ResponseWriter, _ *http.Request, try int) bool {
		switch try {
		case 2:
			w.WriteHeader(http.StatusInternalServerError)
		case 3:
			w.WriteHeader(http.StatusForbidden) // an address that expired
		case 4:
			panic(http.ErrAbortHandler)
		case 5:
			// The connection breaks in the middle of the part.
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", testPart, 2*testPart-1, len(s.object)))
			w.Header().Set("Content-Length", "65536")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(random(t, 1000))
			panic(http.ErrAbortHandler)
		case 6:
			// Another range than the one asked for.
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", testPart-1, len(s.object)))
			w.WriteHeader(http.StatusPartialContent)
		default:
			return false
		}
		return true
	}
	if _, err := s.download(t.Context(), restore); err != nil || !bytes.Equal(s.given, data) || len(s.asked) != 9 {
		t.Fatalf("%v after %v", err, s.asked)
	}
	want := fmt.Sprintf("bytes=%d-%d", testPart, 2*testPart-1)
	if s.asked[0] != fmt.Sprintf("bytes=0-%d", testPart-1) || !slices.Equal(s.asked[1:7], slices.Repeat([]string{want}, 6)) || s.asked[8] != fmt.Sprintf("bytes=%d-%d", 3*testPart, len(s.object)-1) {
		t.Fatalf("asked %v", s.asked)
	}
	// The addresses of the parts the archive has, and no other.
	if !slices.Equal(s.signer.asked[:2], [][2]uint32{{1, 4}, {2, 3}}) {
		t.Fatalf("asked for the addresses of %v", s.signer.asked)
	}
	s.silent(t, nil)

	s = newShelf(t, nil)
	restore = s.put(t, data)
	s.answer = func(w http.ResponseWriter, _ *http.Request, _ int) bool {
		http.Error(w, "<Error><Code>InternalError</Code><Message>hostile words</Message></Error>", http.StatusInternalServerError)
		return true
	}
	if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrStorageRefused) || len(s.asked) != 6 {
		t.Fatalf("%v after %d requests", err, len(s.asked))
	}
	s.silent(t, nil)
}

func TestDownloadStopsAtOnceWhenAskingAgainIsUseless(t *testing.T) {
	elsewhere := newStorage(t)
	for name, test := range map[string]struct {
		status int
		want   error
	}{
		"deleted":           {http.StatusNotFound, ErrArchiveMissing},
		"another one":       {http.StatusRequestedRangeNotSatisfiable, ErrArchiveReplaced},
		"moved":             {http.StatusMovedPermanently, ErrStorageRefused},
		"temporarily moved": {http.StatusTemporaryRedirect, ErrStorageRefused},
		"no ranges":         {http.StatusNotImplemented, ErrStorageRefused},
	} {
		s := newShelf(t, nil)
		restore := s.put(t, random(t, 100))
		s.answer = func(w http.ResponseWriter, _ *http.Request, _ int) bool {
			w.Header().Set("Location", elsewhere.URL+"/bucket/"+testKey)
			w.WriteHeader(test.status)
			_, _ = io.WriteString(w, "<Error><Code>NoSuchKey</Code><Message>hostile words</Message></Error>")
			return true
		}
		_, err := s.download(t.Context(), restore)
		if !errors.Is(err, test.want) || len(s.asked) != 1 || elsewhere.requests() != 0 || s.given != nil {
			t.Errorf("%s: %v after %d requests, %d elsewhere", name, err, len(s.asked), elsewhere.requests())
		}
		s.silent(t, err)
	}
	// A storage that ignores the range would send the whole archive for each part.
	s := newShelf(t, nil)
	restore := s.put(t, random(t, 3*testPart))
	s.answer = func(w http.ResponseWriter, _ *http.Request, _ int) bool { _, _ = w.Write(s.object); return true }
	if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrStorageRefused) || s.given != nil {
		t.Fatal(err)
	}
}

// Only this archive, on the one host the action names, over HTTPS, and by the range it signs.
func TestDownloadRefusesAForgedAddress(t *testing.T) {
	elsewhere := newStorage(t)
	for name, forge := range map[string]func(string) string{
		"another host":       func(string) string { return elsewhere.URL + "/bucket/" + testKey + "?X-Amz-SignedHeaders=host%3Brange" },
		"plain HTTP":         func(a string) string { return "http" + strings.TrimPrefix(a, "https") },
		"a user":             func(a string) string { return strings.Replace(a, "https://", "https://user:pass@", 1) },
		"another port":       func(a string) string { return strings.Replace(a, "/bucket", "0/bucket", 1) },
		"another object":     func(a string) string { return strings.Replace(a, testKey, "shipkeep/other.age", 1) },
		"an escaped path":    func(a string) string { return strings.Replace(a, "shipkeep/0", "shipkeep%2F0", 1) },
		"a fragment":         func(a string) string { return a + "#x" },
		"a broken query":     func(a string) string { return a + "&x=%zz" },
		"an unsigned range":  func(a string) string { return strings.Replace(a, "%3Brange", "", 1) },
		"another header":     func(a string) string { return strings.Replace(a, "%3Brange", "%3Bx-range", 1) },
		"no signed header":   func(a string) string { return strings.Replace(a, "X-Amz-SignedHeaders", "X", 1) },
		"two lists of them":  func(a string) string { return a + "&X-Amz-SignedHeaders=host" },
		"an upload's":        func(a string) string { return a + "&uploadId=upload-1&partNumber=1" },
		"a part by number":   func(a string) string { return a + "&partNumber=1" },
		"a local file":       func(string) string { return "file:///etc/passwd?X-Amz-SignedHeaders=range" },
		"a line break":       func(a string) string { return a + "\r\nHost: attacker.example.com" },
		"an endless address": func(a string) string { return a + "&x=" + strings.Repeat("a", 5000) },
		"nothing":            func(string) string { return "" },
	} {
		s := newShelf(t, nil)
		restore := s.put(t, random(t, 10))
		s.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
			answer := s.sign(first, count)
			answer.Parts[0].Url = forge(answer.Parts[0].GetUrl())
			return answer, nil
		}
		_, err := s.download(t.Context(), restore)
		if !errors.Is(err, ErrSigning) || len(s.asked)+elsewhere.requests() != 0 || s.given != nil {
			t.Errorf("%s: %v after %d requests", name, err, len(s.asked)+elsewhere.requests())
		}
		s.silent(t, err)
	}
}

func TestDownloadConnectsToPublicAddressesOnly(t *testing.T) {
	s := newShelf(t, nil)
	s.put(t, random(t, 10))
	_, port, _ := strings.Cut(s.storage.host(), ":")
	for _, host := range []string{s.storage.host(), "localhost:" + port, "[::1]:" + port, "169.254.169.254", "10.0.0.5:9000", "[fd00::5]"} {
		closed := New(s.signer, slog.New(slog.DiscardHandler))
		closed.tls, closed.waits = s.client.tls, s.client.waits
		s.signer.base = "https://" + host
		restore, err := NewRestore(testAction, s.source(host), 100, strings.Repeat("ab", 32))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := closed.Download(t.Context(), restore, nil); !errors.Is(err, ErrStorageAddress) {
			t.Errorf("%s: %v", host, err)
		}
	}
	if len(s.asked) != 0 {
		t.Fatalf("%d requests reached a private address", len(s.asked))
	}
}

// What the sink does is its own: an early end is no success, its errors are said, and it can stop a
// download that waits for the storage.
func TestDownloadEndsWithItsSink(t *testing.T) {
	s := newShelf(t, nil)
	restore := s.put(t, random(t, 5*testPart))
	broken := errors.New("pg_restore ended with 1")
	for name, test := range map[string]struct {
		sink Sink
		want error
	}{
		"reads nothing": {func(context.Context, io.ReadCloser) error { return nil }, errUnread},
		"stops before the end": {func(_ context.Context, archive io.ReadCloser) error {
			_, err := io.CopyN(io.Discard, archive, 4*testPart)
			return err
		}, errUnread},
		"fails": {func(_ context.Context, archive io.ReadCloser) error {
			_, _ = io.CopyN(io.Discard, archive, testPart)
			return broken
		}, broken},
		"closes it and fails": {func(ctx context.Context, archive io.ReadCloser) error {
			_ = archive.Close()
			if ctx.Err() != nil {
				t.Error("closing the archive ended the sink's own work")
			}
			if _, err := io.ReadAll(archive); !errors.Is(err, errClosed) {
				t.Errorf("a closed archive: %v", err)
			}
			return broken
		}, broken},
	} {
		if _, err := s.client.Download(t.Context(), restore, test.sink); !errors.Is(err, test.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// It closes the archive while another goroutine waits for the next part.
	hung := make(chan struct{})
	s.asked = nil
	s.answer = func(_ http.ResponseWriter, r *http.Request, try int) bool {
		if try < 3 {
			return false
		}
		close(hung)
		<-r.Context().Done()
		return true
	}
	if _, err := s.client.Download(t.Context(), restore, func(_ context.Context, archive io.ReadCloser) error {
		go func() { <-hung; _ = archive.Close() }()
		_, err := io.Copy(io.Discard, archive)
		return fmt.Errorf("%w: %w", broken, err)
	}); !errors.Is(err, broken) {
		t.Fatal(err)
	}
	// A storage that failed is named, whatever the sink says after it.
	s.answer = func(w http.ResponseWriter, _ *http.Request, try int) bool {
		if try > 2 {
			w.WriteHeader(http.StatusNotFound)
		}
		return try > 2
	}
	s.asked = nil
	if _, err := s.client.Download(t.Context(), restore, func(_ context.Context, archive io.ReadCloser) error {
		_, _ = io.Copy(io.Discard, archive)
		_ = archive.Close()
		return broken
	}); !errors.Is(err, ErrArchiveMissing) {
		t.Fatal(err)
	}
}

func TestDownloadWaitsForNobodyForEver(t *testing.T) {
	// A storage that stops sending.
	s := newShelf(t, nil)
	restore := s.put(t, random(t, 3*testPart))
	s.client.waits.stall = 50 * time.Millisecond
	done := make(chan struct{})
	s.answer = func(w http.ResponseWriter, _ *http.Request, _ int) bool {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", testPart-1, len(s.object)))
		w.Header().Set("Content-Length", "65536")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(s.object[:1000])
		_ = http.NewResponseController(w).Flush()
		<-done
		return true
	}
	_, err := s.download(t.Context(), restore)
	close(done)
	if !errors.Is(err, ErrStorageUnreachable) || len(s.asked) != 6 {
		t.Fatalf("%v after %d requests", err, len(s.asked))
	}
	// The end of the action, between two parts.
	s = newShelf(t, nil)
	restore = s.put(t, random(t, 50*testPart))
	ctx, cancel := context.WithCancel(t.Context())
	s.answer = func(http.ResponseWriter, *http.Request, int) bool { cancel(); return false }
	if _, err := s.download(ctx, restore); !errors.Is(err, context.Canceled) || len(s.asked) > 2 {
		t.Fatalf("%v after %d requests", err, len(s.asked))
	}
	// A control plane that cancelled the restore.
	s.signer.next = func(int, uint32, uint32) (*agentv1.SignTransferResponse, error) {
		return nil, status.Error(codes.NotFound, "transfer not found")
	}
	if _, err := s.download(t.Context(), restore); !errors.Is(err, ErrSigning) {
		t.Fatal(err)
	}
}

func TestDownloadKeepsOnePartInMemory(t *testing.T) {
	s := newShelf(t, nil)
	restore := s.put(t, make([]byte, 160<<20))
	restore.partSize = 16 << 20
	runtime.GC()
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	before, peak := stats.HeapInuse, uint64(0)
	result, err := s.client.Download(t.Context(), restore, func(_ context.Context, archive io.ReadCloser) error {
		piece := make([]byte, 1<<20)
		for {
			_, err := io.ReadFull(archive, piece)
			runtime.ReadMemStats(&stats)
			peak = max(peak, stats.HeapInuse)
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil
			}
			if err != nil {
				return err
			}
		}
	})
	if err != nil || result.Parts != 11 {
		t.Fatalf("%+v: %v", result, err)
	}
	if grown := int64(peak) - int64(before); grown > 48<<20 { //nolint:gosec // sizes of a test's heap
		t.Fatalf("the heap grew by %d MiB for parts of 16 MiB", grown>>20)
	}
}

func TestNewRestoreRefusesMaliciousTargets(t *testing.T) {
	s := newShelf(t, nil)
	classic, err := age.GenerateX25519Identity() //nolint:staticcheck // the key this refuses
	if err != nil {
		t.Fatal(err)
	}
	sum := strings.Repeat("ab", 32)
	for name, change := range map[string]func(*agentv1.S3Target){
		"no host":                 func(s *agentv1.S3Target) { s.EndpointHost = "" },
		"a URL as the host":       func(s *agentv1.S3Target) { s.EndpointHost = "https://s3.example.com" },
		"a key that climbs":       func(s *agentv1.S3Target) { s.ObjectKey = "shipkeep/../other" },
		"no identity":             func(s *agentv1.S3Target) { s.Identity = "" },
		"an X25519 identity":      func(s *agentv1.S3Target) { s.Identity = classic.String() },
		"a recipient as identity": func(r *agentv1.S3Target) { r.Identity = s.identity.Recipient().String() },
		"a lower-case identity":   func(s *agentv1.S3Target) { s.Identity = strings.ToLower(s.Identity) },
		"a changed identity": func(s *agentv1.S3Target) {
			s.Identity = s.Identity[:40] + strings.ToUpper(flip(s.Identity[40]|0x20)) + s.Identity[41:]
		},
		"a longer identity":   func(s *agentv1.S3Target) { s.Identity += "Q" },
		"a line break in it":  func(s *agentv1.S3Target) { s.Identity = s.Identity[:76] + "\n" },
		"two identities":      func(s *agentv1.S3Target) { s.Identity += "\n" + s.Identity },
		"a plugin's identity": func(s *agentv1.S3Target) { s.Identity = "AGE-PLUGIN-SH-1" + strings.Repeat("Q", 62) },
		"a recipient too":     func(r *agentv1.S3Target) { r.Recipient = s.identity.Recipient().String() },
		"no first line":       func(s *agentv1.S3Target) { s.FirstLine = "" },
		"two first lines":     func(s *agentv1.S3Target) { s.FirstLine += "\nx" },
		"no part size":        func(s *agentv1.S3Target) { s.PartSizeBytes = 0 },
		"large parts":         func(s *agentv1.S3Target) { s.PartSizeBytes = 65 << 20 },
		"an expiry":           func(s *agentv1.S3Target) { s.ExpiresAt = timestamppb.Now() },             //nolint:staticcheck // deprecated, and refused
		"one URL":             func(s *agentv1.S3Target) { s.PresignedUrl = "https://s3.example.com/a" }, //nolint:staticcheck // deprecated, and refused
	} {
		target := s.source("s3.example.com")
		change(target)
		if _, err := NewRestore(testAction, target, 1000, sum); !errors.Is(err, ErrTarget) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, test := range map[string]struct {
		action string
		size   uint64
		sum    string
	}{
		"an action id that is none": {"../backups", 1000, sum},
		"no size":                   {testAction, 0, sum},
		"more than an upload holds": {testAction, 16<<20*maxParts + 1, sum},
		"an endless size":           {testAction, ^uint64(0), sum},
		"no sum":                    {testAction, 1000, ""},
		"a short sum":               {testAction, 1000, sum[1:]},
		"an upper-case sum":         {testAction, 1000, strings.ToUpper(sum)},
		"a sum with a prefix":       {testAction, 1000, "sha256:" + sum[7:]},
	} {
		if _, err := NewRestore(test.action, s.source("s3.example.com"), test.size, test.sum); !errors.Is(err, ErrTarget) {
			t.Errorf("%s: %v", name, err)
		}
	}
	restore, err := NewRestore(testAction, s.source("s3.example.com"), 16<<20*maxParts, sum)
	if err != nil || restore.parts() != maxParts {
		t.Fatalf("the largest archive: %d parts, %v", restore.parts(), err)
	}
	if first, last := restore.span(maxParts); last != restore.size-1 || last-first != 16<<20-1 {
		t.Fatalf("its last part: %d to %d", first, last)
	}
}

func FuzzArchiveAddress(f *testing.F) {
	restore := Restore{archive: archive{host: "s3.example.com", key: testKey}}
	good := "https://s3.example.com/bucket/" + testKey + "?X-Amz-Signature=a&X-Amz-SignedHeaders=host%3Brange"
	for _, seed := range []string{good, strings.Replace(good, "s3.", "evil.", 1), good + "#", good + "&uploadId=u", "https://s3.example.com@evil/" + testKey, ""} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		address, _, err := restore.allowed(raw, 1)
		if err != nil {
			return
		}
		query, err := url.ParseQuery(address.RawQuery)
		if err != nil || address.Scheme != "https" || address.Host != "s3.example.com" || address.User != nil || address.Fragment != "" ||
			!strings.HasSuffix(address.EscapedPath(), "/"+testKey) || query.Has("uploadId") || !strings.Contains(query.Get("X-Amz-SignedHeaders"), "range") {
			t.Fatalf("accepted %q", raw)
		}
	})
}
