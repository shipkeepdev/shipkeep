package transfer

import (
	"bytes"
	"context"
	"crypto/md5" //nolint:gosec // what S3 compares, not a security check
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"filippo.io/age"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/durationpb"
	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	testAction = "019d0000-0000-7000-8000-00000000000a"
	testKey    = "shipkeep/019d0000-0000-7000-8000-0000000000b1.age"
	testNonce  = "fa4e0000000000000000000000000000000000000000000000000000000fa4e0"
	testLine   = "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-18 " + testNonce
	// testSignature stands for what makes a URL a secret.
	testSignature = "fakesignature0123456789abcdef"
	testPart      = 64 << 10
)

// storage is an S3 storage that takes parts over TLS on the loopback.
type storage struct {
	*httptest.Server
	mu    sync.Mutex
	parts map[int][]byte
	// tries counts the requests for each part; answer, when set, decides each one's status and body.
	tries  map[int]int
	answer func(w http.ResponseWriter, part, try int) bool
	// discard keeps the parts' sizes only.
	discard bool
	size    int64
}

func newStorage(t *testing.T) *storage {
	t.Helper()
	s := &storage{parts: map[int][]byte{}, tries: map[int]int{}}
	s.Server = httptest.NewTLSServer(http.HandlerFunc(s.put))
	s.Config.ErrorLog = slog.NewLogLogger(slog.DiscardHandler, slog.LevelError)
	t.Cleanup(s.Close)
	return s
}

func (s *storage) put(w http.ResponseWriter, r *http.Request) {
	part, _ := strconv.Atoi(r.URL.Query().Get("partNumber"))
	s.mu.Lock()
	s.tries[part]++
	try, answer := s.tries[part], s.answer
	s.mu.Unlock()
	if answer != nil && answer(w, part, try) {
		return
	}
	var data []byte
	sum := md5.New() //nolint:gosec // what S3 compares
	var size int64
	if s.discard {
		size, _ = io.Copy(sum, r.Body)
	} else {
		data, _ = io.ReadAll(r.Body)
		size, _ = io.Copy(sum, bytes.NewReader(data))
	}
	if r.Method != http.MethodPut || r.URL.Path != "/bucket/"+testKey || r.ContentLength != size || r.Header.Get("Content-MD5") != base64.StdEncoding.EncodeToString(sum.Sum(nil)) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.parts[part] = data
	s.size += size
}

func (s *storage) requests() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	total := 0
	for _, tries := range s.tries {
		total += tries
	}
	return total
}

// archive joins the parts as the storage does once the upload is completed.
func (s *storage) archive(t *testing.T, parts uint32) []byte {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.parts) != int(parts) {
		t.Fatalf("%d parts stored, %d reported", len(s.parts), parts)
	}
	var all []byte
	for number := 1; number <= len(s.parts); number++ {
		all = append(all, s.parts[number]...)
	}
	return all
}

func (s *storage) host() string { return strings.TrimPrefix(s.URL, "https://") }

// signer answers as the control plane does; next, when set, replaces an answer.
type signer struct {
	mu    sync.Mutex
	base  string
	asked [][2]uint32
	next  func(call int, first, count uint32) (*agentv1.SignTransferResponse, error)
	// hangs keeps each question until its context ends.
	hangs bool
}

func (s *signer) address(part uint32) string {
	return fmt.Sprintf("%s/bucket/%s?X-Amz-Expires=900&X-Amz-Signature=%s&partNumber=%d&uploadId=upload-1", s.base, testKey, testSignature, part)
}

func (s *signer) sign(first, count uint32) *agentv1.SignTransferResponse {
	answer := &agentv1.SignTransferResponse{ValidFor: durationpb.New(15 * time.Minute)}
	for part := first; part < first+count; part++ {
		answer.Parts = append(answer.Parts, &agentv1.SignedPart{Number: part, Url: s.address(part)})
	}
	return answer
}

func (s *signer) SignTransfer(ctx context.Context, action string, first, count uint32) (*agentv1.SignTransferResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.hangs {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if action != testAction {
		return nil, status.Error(codes.NotFound, "transfer not found")
	}
	s.asked = append(s.asked, [2]uint32{first, count})
	if s.next != nil {
		return s.next(len(s.asked), first, count)
	}
	return s.sign(first, count), nil
}

func (s *signer) calls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.asked)
}

// world is a client, its storage, its signer and what it logged, with waits a test can bear.
type world struct {
	client   *Client
	storage  *storage
	signer   *signer
	logs     *bytes.Buffer
	identity *age.HybridIdentity
	job      Job
}

func newWorld(t *testing.T) *world {
	t.Helper()
	w := &world{storage: newStorage(t), logs: &bytes.Buffer{}}
	w.signer = &signer{base: w.storage.URL}
	roots := x509.NewCertPool()
	roots.AddCert(w.storage.Certificate())
	w.client = New(w.signer, slog.New(slog.NewTextHandler(w.logs, &slog.HandlerOptions{Level: slog.LevelDebug})), netip.MustParsePrefix("127.0.0.1/32"))
	w.client.tls.RootCAs = roots
	w.client.waits = waits{resend: time.Millisecond, resendMax: 2 * time.Millisecond, sign: time.Millisecond, signMax: 2 * time.Millisecond, patience: time.Second, stall: 5 * time.Second, answer: 5 * time.Second, attempt: 30 * time.Second}
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	w.identity = identity
	w.job = w.newJob(t, w.storage.host())
	return w
}

func (w *world) target(host string) *agentv1.S3Target {
	return &agentv1.S3Target{EndpointHost: host, ObjectKey: testKey, Recipient: w.identity.Recipient().String(), FirstLine: testLine, PartSizeBytes: 16 << 20}
}

func (w *world) newJob(t *testing.T, host string) Job {
	t.Helper()
	job, err := NewJob(testAction, w.target(host))
	if err != nil {
		t.Fatal(err)
	}
	job.partSize = testPart
	return job
}

// from is a source that writes data in pieces, as a tool does.
func from(data []byte) Source {
	return func(_ context.Context, archive io.Writer) error {
		for piece := range slices.Chunk(data, 7_001) {
			if _, err := archive.Write(piece); err != nil {
				return err
			}
		}
		return nil
	}
}

func random(t *testing.T, size int) []byte {
	t.Helper()
	data := make([]byte, size)
	_, _ = rand.Read(data)
	return data
}

// silent fails the test when a secret, or the storage's own words, left the client.
func (w *world) silent(t *testing.T, err error) {
	t.Helper()
	for where, text := range map[string]string{"error": fmt.Sprint(err), "log": w.logs.String()} {
		for _, secret := range []string{testSignature, testNonce, "X-Amz", "uploadId", testKey, w.identity.String(), "hostile words"} {
			if strings.Contains(text, secret) {
				t.Errorf("%q in the %s: %s", secret, where, text)
			}
		}
	}
}

// What reaches the bucket is one age archive, in parts of one size but the last, that the target's
// identity alone opens: its first line, then what the source wrote.
func TestUploadStoresAnEncryptedArchive(t *testing.T) {
	for name, size := range map[string]int{"nothing": 0, "less than a part": 1000, "many parts": 5*testPart + 123} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			data := random(t, size)
			result, err := w.client.Upload(t.Context(), w.job, from(data))
			if err != nil {
				t.Fatal(err)
			}
			archive := w.storage.archive(t, result.Parts)
			sum := sha256.Sum256(archive)
			if result.Size != int64(len(archive)) || result.SHA256 != hex.EncodeToString(sum[:]) {
				t.Fatalf("result = %+v for %d bytes of %x", result, len(archive), sum)
			}
			for number := 1; number < len(w.storage.parts); number++ {
				if len(w.storage.parts[number]) != testPart {
					t.Fatalf("part %d holds %d bytes", number, len(w.storage.parts[number]))
				}
			}
			if bytes.Contains(archive, []byte(testNonce)) || size > 64 && bytes.Contains(archive, data[:64]) {
				t.Fatal("the archive holds text in clear")
			}
			opened, err := age.Decrypt(bytes.NewReader(archive), w.identity)
			if err != nil {
				t.Fatal(err)
			}
			plain, err := io.ReadAll(opened)
			if err != nil || !bytes.Equal(plain, append([]byte(testLine+"\n"), data...)) {
				t.Fatalf("decrypted %d bytes: %v", len(plain), err)
			}
			w.silent(t, nil)
		})
	}
}

// A part is sent again up to five times, the same bytes to a new address each time; then the copy
// fails, and nothing more is sent.
func TestUploadSendsAPartAgain(t *testing.T) {
	w := newWorld(t)
	w.storage.answer = func(rw http.ResponseWriter, part, try int) bool {
		if part != 2 || try > 5 {
			return false
		}
		switch try {
		case 1:
			rw.WriteHeader(http.StatusInternalServerError)
		case 2:
			rw.WriteHeader(http.StatusForbidden) // an address that expired
		case 3:
			rw.WriteHeader(http.StatusTooManyRequests)
		case 4:
			panic(http.ErrAbortHandler) // the connection breaks
		default:
			// Taken without being read: the storage cannot have the part.
			rw.WriteHeader(http.StatusOK)
		}
		return true
	}
	data := random(t, 3*testPart)
	result, err := w.client.Upload(t.Context(), w.job, from(data))
	if err != nil || w.storage.tries[2] != 6 || w.storage.tries[1] != 1 {
		t.Fatalf("%v after %v", err, w.storage.tries)
	}
	opened, err := age.Decrypt(bytes.NewReader(w.storage.archive(t, result.Parts)), w.identity)
	if err != nil {
		t.Fatal(err)
	}
	if plain, err := io.ReadAll(opened); err != nil || !bytes.HasSuffix(plain, data) {
		t.Fatalf("a part sent again is another one: %v", err)
	}
	if calls := w.signer.calls(); calls != 6 {
		t.Fatalf("asked %d times for addresses", calls)
	}
	w.silent(t, nil)

	w = newWorld(t)
	w.storage.answer = func(rw http.ResponseWriter, part, _ int) bool {
		if part == 3 {
			http.Error(rw, "<Error><Code>InternalError</Code><Message>hostile words</Message></Error>", http.StatusInternalServerError)
		}
		return part == 3
	}
	_, err = w.client.Upload(t.Context(), w.job, from(random(t, 10*testPart)))
	if !errors.Is(err, ErrStorageRefused) || w.storage.tries[3] != 6 || w.storage.tries[4] != 0 {
		t.Fatalf("%v after %v", err, w.storage.tries)
	}
	w.silent(t, err)
}

// What sending again cannot change fails at once, with the reason the owner of the bucket can act on.
func TestUploadStopsAtOnceWhenTheStorageCannotTakeThePart(t *testing.T) {
	elsewhere := newStorage(t)
	for name, test := range map[string]struct {
		status int
		body   string
		want   error
	}{
		"moved":             {http.StatusMovedPermanently, "", ErrStorageRefused},
		"temporarily moved": {http.StatusTemporaryRedirect, "", ErrStorageRefused},
		"upload gone":       {http.StatusNotFound, "<Error><Code>NoSuchUpload</Code></Error>", ErrStorageRefused},
		"no parts":          {http.StatusNotImplemented, "", ErrStorageRefused},
		"disk full":         {http.StatusInsufficientStorage, "", ErrStorageFull},
		"quota":             {http.StatusForbidden, "<?xml version=\"1.0\"?><Error><Code>QuotaExceeded</Code><Message>hostile words</Message></Error>", ErrStorageFull},
		"MinIO's quota":     {http.StatusBadRequest, "<Error><Code>XMinioAdminBucketQuotaExceeded</Code></Error>", ErrStorageFull},
		"MinIO's disk":      {http.StatusInternalServerError, "<Error><Code>XMinioStorageFull</Code></Error>", ErrStorageFull},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			w.storage.answer = func(rw http.ResponseWriter, _, _ int) bool {
				rw.Header().Set("Location", elsewhere.URL+"/bucket/"+testKey+"?partNumber=1")
				rw.WriteHeader(test.status)
				_, _ = io.WriteString(rw, test.body)
				return true
			}
			_, err := w.client.Upload(t.Context(), w.job, from(random(t, 4*testPart)))
			if !errors.Is(err, test.want) || w.storage.requests() != 1 || elsewhere.requests() != 0 {
				t.Fatalf("%v after %d requests, %d elsewhere", err, w.storage.requests(), elsewhere.requests())
			}
			w.silent(t, err)
		})
	}
}

// A tool that fails halfway leaves no archive: its last part is never sent, and the error is its own.
func TestUploadOfAToolThatFailsNeverEnds(t *testing.T) {
	w := newWorld(t)
	broken := errors.New("pg_dump ended with 1")
	_, err := w.client.Upload(t.Context(), w.job, func(ctx context.Context, archive io.Writer) error {
		if err := from(random(t, 2*testPart+testPart/2))(ctx, archive); err != nil {
			return err
		}
		return broken
	})
	if !errors.Is(err, broken) || len(w.storage.parts) != 2 {
		t.Fatalf("%v, %d parts", err, len(w.storage.parts))
	}
	if _, err := age.Decrypt(bytes.NewReader(append(slices.Clone(w.storage.parts[1]), w.storage.parts[2]...)), w.identity); err != nil {
		t.Fatal(err)
	}
	// A tool that does not look at its writes does not hide a storage that failed.
	w = newWorld(t)
	w.storage.answer = func(rw http.ResponseWriter, part, _ int) bool {
		if part == 2 {
			rw.WriteHeader(http.StatusNotFound)
		}
		return part == 2
	}
	_, err = w.client.Upload(t.Context(), w.job, func(_ context.Context, archive io.Writer) error {
		for range 100 {
			_, _ = archive.Write(random(t, testPart))
		}
		return nil
	})
	if !errors.Is(err, ErrStorageRefused) || w.storage.tries[3] != 0 {
		t.Fatalf("%v after %v", err, w.storage.tries)
	}
}

// Only the parts of this archive, on the one host the action names, over HTTPS.
func TestUploadRefusesAForgedAddress(t *testing.T) {
	elsewhere := newStorage(t)
	for name, forge := range map[string]func(string) string{
		"another host":       func(string) string { return elsewhere.URL + "/bucket/" + testKey + "?partNumber=1&uploadId=upload-1" },
		"plain HTTP":         func(a string) string { return "http" + strings.TrimPrefix(a, "https") },
		"a user":             func(a string) string { return strings.Replace(a, "https://", "https://user:pass@", 1) },
		"a host as a user":   func(a string) string { return strings.Replace(a, "/bucket", "@attacker.example.com/bucket", 1) },
		"another port":       func(a string) string { return strings.Replace(a, "/bucket", "0/bucket", 1) },
		"another object":     func(a string) string { return strings.Replace(a, testKey, "shipkeep/other.age", 1) },
		"a longer key":       func(a string) string { return strings.Replace(a, "/"+testKey, "/x"+testKey, 1) },
		"an escaped path":    func(a string) string { return strings.Replace(a, "shipkeep/0", "shipkeep%2F0", 1) },
		"another part":       func(a string) string { return strings.Replace(a, "partNumber=1", "partNumber=2", 1) },
		"two part numbers":   func(a string) string { return a + "&partNumber=2" },
		"no part number":     func(a string) string { return strings.Replace(a, "&partNumber=1", "", 1) },
		"no upload":          func(a string) string { return strings.Replace(a, "&uploadId=upload-1", "", 1) },
		"a fragment":         func(a string) string { return a + "#x" },
		"a broken query":     func(a string) string { return a + "&x=%zz" },
		"a local file":       func(string) string { return "file:///etc/passwd?partNumber=1&uploadId=upload-1" },
		"not an address":     func(string) string { return "https://%zz" },
		"a line break":       func(a string) string { return a + "\r\nHost: attacker.example.com" },
		"an endless address": func(a string) string { return a + "&x=" + strings.Repeat("a", 5000) },
		"nothing":            func(string) string { return "" },
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			w.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
				answer := w.signer.sign(first, count)
				answer.Parts[0].Url = forge(answer.Parts[0].GetUrl())
				return answer, nil
			}
			_, err := w.client.Upload(t.Context(), w.job, from(random(t, 10)))
			if !errors.Is(err, ErrSigning) || w.storage.requests()+elsewhere.requests() != 0 {
				t.Fatalf("%v after %d requests", err, w.storage.requests()+elsewhere.requests())
			}
			w.silent(t, err)
		})
	}
	// Two uploads never share an archive.
	w := newWorld(t)
	w.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
		answer := w.signer.sign(first, count)
		answer.Parts[1].Url = strings.Replace(answer.Parts[1].GetUrl(), "upload-1", "upload-2", 1)
		return answer, nil
	}
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 3*testPart))); !errors.Is(err, ErrSigning) || w.storage.requests() != 1 {
		t.Fatalf("another upload: %v after %d requests", err, w.storage.requests())
	}
}

// Addresses are asked for 32 at a time, as they are needed, and again before they expire. A control
// plane that does not answer is waited for, not for ever; one that refuses is believed at once.
func TestUploadAsksForAddressesAsItGoes(t *testing.T) {
	w := newWorld(t)
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 40*testPart))); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(w.signer.asked, [][2]uint32{{1, 32}, {33, 32}}) {
		t.Fatalf("asked %v", w.signer.asked)
	}

	// Never past the last part there can be.
	w = newWorld(t)
	w.job.maxParts = 4
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 3*testPart))); err != nil || !slices.Equal(w.signer.asked, [][2]uint32{{1, 4}}) {
		t.Fatalf("%v, asked %v", err, w.signer.asked)
	}
	w = newWorld(t)
	w.job.maxParts = 4
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 9*testPart))); !errors.Is(err, ErrTooLarge) || w.storage.requests() > 4 {
		t.Fatalf("%v after %d parts", err, w.storage.requests())
	}

	// Addresses about to expire are replaced.
	w = newWorld(t)
	w.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
		answer := w.signer.sign(first, count)
		answer.ValidFor = durationpb.New(expiryMargin + 20*time.Millisecond)
		return answer, nil
	}
	if _, err := w.client.Upload(t.Context(), w.job, func(ctx context.Context, archive io.Writer) error {
		if err := from(random(t, 2*testPart))(ctx, archive); err != nil {
			return err
		}
		time.Sleep(30 * time.Millisecond)
		return from(random(t, 2*testPart))(ctx, archive)
	}); err != nil || w.signer.calls() < 2 {
		t.Fatalf("%v, asked %d times", err, w.signer.calls())
	}

	// Out of reach for a while: the copy goes on once it is back.
	w = newWorld(t)
	// The certificate of a server is renewed on the same connection: the old one is refused until the next
	// session, and what it asked meanwhile with it.
	outage := []error{errors.New("no gateway session"), status.Error(codes.Unauthenticated, "revoked"), status.Error(codes.Unavailable, "down"), status.Error(codes.DeadlineExceeded, "slow"), status.Error(codes.Internal, "hostile words")}
	w.signer.next = func(call int, first, count uint32) (*agentv1.SignTransferResponse, error) {
		if call <= len(outage) {
			return nil, outage[call-1]
		}
		return w.signer.sign(first, count), nil
	}
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); err != nil {
		t.Fatal(err)
	}
	w.client.waits.patience = 20 * time.Millisecond
	w.signer.next = func(int, uint32, uint32) (*agentv1.SignTransferResponse, error) { return nil, outage[2] }
	started := time.Now()
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); !errors.Is(err, ErrNoAddress) || time.Since(started) > 5*time.Second {
		t.Fatalf("%v after %v", err, time.Since(started))
	}
	// The patience covers the question itself, not only the pauses between two.
	w.signer.hangs = true
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := w.client.Upload(ctx, w.job, from(random(t, 10))); !errors.Is(err, ErrNoAddress) || ctx.Err() != nil {
		t.Fatalf("a question that hangs: %v", err)
	}

	for name, next := range map[string]func(answer *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error){
		"not a running copy": func(*agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			return nil, status.Error(codes.NotFound, "transfer not found")
		},
		"parts refused": func(*agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			return nil, status.Error(codes.InvalidArgument, "parts")
		},
		"no part": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.Parts = nil
			return a, nil
		},
		"fewer parts": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.Parts = a.Parts[:3]
			return a, nil
		},
		"other parts": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.Parts[4].Number = 9
			return a, nil
		},
		"no validity": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.ValidFor = nil
			return a, nil
		},
		"expired already": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.ValidFor = durationpb.New(time.Second)
			return a, nil
		},
		"valid for a year": func(a *agentv1.SignTransferResponse) (*agentv1.SignTransferResponse, error) {
			a.ValidFor = durationpb.New(365 * 24 * time.Hour)
			return a, nil
		},
	} {
		w := newWorld(t)
		w.signer.next = func(_ int, first, count uint32) (*agentv1.SignTransferResponse, error) {
			return next(w.signer.sign(first, count))
		}
		if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); !errors.Is(err, ErrSigning) || w.signer.calls() != 1 || w.storage.requests() != 0 {
			t.Errorf("%s: %v after %d questions", name, err, w.signer.calls())
		}
	}
}

// The address is checked on the connection itself: a name that leads to the server's own network, or
// a storage there that its operator did not open, gets nothing.
func TestUploadConnectsToPublicAddressesOnly(t *testing.T) {
	w := newWorld(t)
	_, port, _ := strings.Cut(w.storage.host(), ":")
	for _, host := range []string{w.storage.host(), "localhost:" + port, "[::1]:" + port, "169.254.169.254", "10.0.0.5:9000", "[fd00::5]"} {
		closed := New(w.signer, slog.New(slog.DiscardHandler))
		closed.tls, closed.waits = w.client.tls, w.client.waits
		w.signer.base = "https://" + host
		if _, err := closed.Upload(t.Context(), w.newJob(t, host), from(random(t, 10))); !errors.Is(err, ErrStorageAddress) {
			t.Errorf("%s: %v", host, err)
		}
	}
	if w.storage.requests() != 0 {
		t.Fatalf("%d requests reached a private address", w.storage.requests())
	}
	// A proxy of the environment never carries a copy.
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	w.signer.base = w.storage.URL
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); err != nil {
		t.Fatal(err)
	}
}

func TestUploadNamesWhyTheStorageIsNotReached(t *testing.T) {
	w := newWorld(t)
	w.client.tls.RootCAs = x509.NewCertPool()
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); !errors.Is(err, ErrStorageUntrusted) || w.signer.calls() != 1 {
		t.Fatalf("an unknown certificate: %v, asked %d times", err, w.signer.calls())
	}
	w = newWorld(t)
	w.storage.Close()
	if _, err := w.client.Upload(t.Context(), w.job, from(random(t, 10))); !errors.Is(err, ErrStorageUnreachable) || w.signer.calls() != 6 {
		t.Fatalf("a storage that is down: %v, asked %d times", err, w.signer.calls())
	}
	w.silent(t, nil)
	// One that stops reading, or that takes a part and never answers, does not hold the copy.
	for name, hold := range map[string]func(*http.Request){
		"stops reading": func(*http.Request) {},
		"never answers": func(r *http.Request) { _, _ = io.Copy(io.Discard, r.Body) },
	} {
		w := newWorld(t)
		w.client.waits.stall, w.client.waits.answer = 100*time.Millisecond, 100*time.Millisecond
		w.job.partSize = 16 << 20
		done := make(chan struct{})
		w.storage.Config.Handler = http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { hold(r); <-done })
		_, err := w.client.Upload(t.Context(), w.job, from(random(t, 16<<20)))
		close(done)
		if !errors.Is(err, ErrStorageUnreachable) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestUploadEndsWithItsAction(t *testing.T) {
	w := newWorld(t)
	ctx, cancel := context.WithCancel(t.Context())
	w.storage.answer = func(http.ResponseWriter, int, int) bool { cancel(); return false }
	if _, err := w.client.Upload(ctx, w.job, from(random(t, 50*testPart))); !errors.Is(err, context.Canceled) || w.storage.requests() > 2 {
		t.Fatalf("%v after %d requests", err, w.storage.requests())
	}
	// While it waits for an address too.
	w = newWorld(t)
	w.client.waits.patience, w.client.waits.sign, w.client.waits.signMax = time.Hour, time.Minute, time.Minute
	ctx, cancel = context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	w.signer.next = func(int, uint32, uint32) (*agentv1.SignTransferResponse, error) {
		return nil, status.Error(codes.Unavailable, "down")
	}
	if _, err := w.client.Upload(ctx, w.job, from(random(t, 10))); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

// One part is in memory at a time, whatever the size of what is copied.
func TestUploadKeepsOnePartInMemory(t *testing.T) {
	w := newWorld(t)
	w.storage.discard = true
	w.job.partSize = 16 << 20
	const total = 320 << 20
	var peak, stats = uint64(0), runtime.MemStats{}
	runtime.GC()
	runtime.ReadMemStats(&stats)
	before := stats.HeapInuse
	result, err := w.client.Upload(t.Context(), w.job, func(_ context.Context, archive io.Writer) error {
		piece := make([]byte, 1<<20)
		for range total / len(piece) {
			if _, err := archive.Write(piece); err != nil {
				return err
			}
			runtime.ReadMemStats(&stats)
			peak = max(peak, stats.HeapInuse)
		}
		return nil
	})
	if err != nil || result.Parts != 21 || w.storage.size != result.Size || result.Size < total {
		t.Fatalf("%+v of %d bytes: %v", result, w.storage.size, err)
	}
	if grown := int64(peak) - int64(before); grown > 48<<20 { //nolint:gosec // sizes of a test's heap
		t.Fatalf("the heap grew by %d MiB for parts of 16 MiB", grown>>20)
	}
}

func TestNewJobRefusesMaliciousTargets(t *testing.T) {
	w := newWorld(t)
	classic, err := age.GenerateX25519Identity() //nolint:staticcheck // the key this refuses
	if err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*agentv1.S3Target){
		"no host":                func(s *agentv1.S3Target) { s.EndpointHost = "" },
		"a URL as the host":      func(s *agentv1.S3Target) { s.EndpointHost = "https://s3.example.com" },
		"a path in the host":     func(s *agentv1.S3Target) { s.EndpointHost = "s3.example.com/bucket" },
		"a user in the host":     func(s *agentv1.S3Target) { s.EndpointHost = "user@s3.example.com" },
		"an upper-case host":     func(s *agentv1.S3Target) { s.EndpointHost = "S3.example.com" },
		"a line break in it":     func(s *agentv1.S3Target) { s.EndpointHost = "s3.example.com\r\nX: y" },
		"port 0":                 func(s *agentv1.S3Target) { s.EndpointHost = "s3.example.com:0" },
		"port 65536":             func(s *agentv1.S3Target) { s.EndpointHost = "s3.example.com:65536" },
		"a zone":                 func(s *agentv1.S3Target) { s.EndpointHost = "[fe80::1%eth0]:443" },
		"a long host":            func(s *agentv1.S3Target) { s.EndpointHost = strings.Repeat("a.", 200) + "com" },
		"no key":                 func(s *agentv1.S3Target) { s.ObjectKey = "" },
		"a key that climbs":      func(s *agentv1.S3Target) { s.ObjectKey = "shipkeep/../other" },
		"an absolute key":        func(s *agentv1.S3Target) { s.ObjectKey = "/shipkeep/a" },
		"a query in the key":     func(s *agentv1.S3Target) { s.ObjectKey = "a?partNumber=1" },
		"a long key":             func(s *agentv1.S3Target) { s.ObjectKey = strings.Repeat("a", 1025) },
		"no recipient":           func(s *agentv1.S3Target) { s.Recipient = "" },
		"an identity for it":     func(s *agentv1.S3Target) { s.Recipient = w.identity.String() },
		"an SSH recipient":       func(s *agentv1.S3Target) { s.Recipient = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA" },
		"an X25519 recipient":    func(s *agentv1.S3Target) { s.Recipient = classic.Recipient().String() },
		"its length padded":      func(s *agentv1.S3Target) { s.Recipient = classic.Recipient().String() + strings.Repeat("q", 1959-62) },
		"another kind of key":    func(s *agentv1.S3Target) { s.Recipient = strings.Replace(s.Recipient, "age1pq1", "age1tq1", 1) },
		"a key without its head": func(s *agentv1.S3Target) { s.Recipient = strings.TrimPrefix(s.Recipient, "age1") },
		"an upper-case key":      func(s *agentv1.S3Target) { s.Recipient = strings.ToUpper(s.Recipient) },
		"one character less":     func(s *agentv1.S3Target) { s.Recipient = s.Recipient[:len(s.Recipient)-1] },
		"one character more":     func(s *agentv1.S3Target) { s.Recipient += "q" },
		"a megabyte of key":      func(s *agentv1.S3Target) { s.Recipient += strings.Repeat("q", 1<<20) },
		"a changed recipient": func(s *agentv1.S3Target) {
			s.Recipient = s.Recipient[:1000] + flip(s.Recipient[1000]) + s.Recipient[1001:]
		},
		"a NUL in the recipient":  func(s *agentv1.S3Target) { s.Recipient = s.Recipient[:1000] + "\x00" + s.Recipient[1001:] },
		"a line break in the key": func(s *agentv1.S3Target) { s.Recipient = s.Recipient[:len(s.Recipient)-1] + "\n" },
		"an escape in the key":    func(s *agentv1.S3Target) { s.Recipient = s.Recipient[:1000] + "\x1b" + s.Recipient[1001:] },
		"a Cyrillic letter in it": func(s *agentv1.S3Target) { s.Recipient = s.Recipient[:1000] + "\u0430" + s.Recipient[1002:] },
		"two recipients":          func(s *agentv1.S3Target) { s.Recipient += "\n" + s.Recipient },
		"an identity in a backup": func(s *agentv1.S3Target) { s.Identity = w.identity.String() },
		"no first line":           func(s *agentv1.S3Target) { s.FirstLine = "" },
		"two first lines":         func(s *agentv1.S3Target) { s.FirstLine += "\nDROP TABLE users;" },
		"a short nonce":           func(s *agentv1.S3Target) { s.FirstLine = strings.TrimSuffix(s.FirstLine, "0") },
		"another engine":          func(s *agentv1.S3Target) { s.FirstLine = strings.Replace(s.FirstLine, "postgresql", "oracle", 1) },
		"another version":         func(s *agentv1.S3Target) { s.FirstLine = strings.Replace(s.FirstLine, "backup 1", "backup 2", 1) },
		"no part size":            func(s *agentv1.S3Target) { s.PartSizeBytes = 0 },
		"small parts":             func(s *agentv1.S3Target) { s.PartSizeBytes = 15 << 20 },
		"large parts":             func(s *agentv1.S3Target) { s.PartSizeBytes = 65 << 20 },
		"an odd part size":        func(s *agentv1.S3Target) { s.PartSizeBytes = 16<<20 + 1 },
		"a huge part size":        func(s *agentv1.S3Target) { s.PartSizeBytes = ^uint64(0) },
		"an expiry":               func(s *agentv1.S3Target) { s.ExpiresAt = timestamppb.Now() },             //nolint:staticcheck // deprecated, and refused
		"one URL":                 func(s *agentv1.S3Target) { s.PresignedUrl = "https://s3.example.com/a" }, //nolint:staticcheck // deprecated, and refused
		"a key reference":         func(s *agentv1.S3Target) { s.EncryptionKeyRef = "default" },              //nolint:staticcheck // deprecated, and refused
	} {
		target := w.target("s3.example.com")
		change(target)
		if _, err := NewJob(testAction, target); !errors.Is(err, ErrTarget) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := NewJob("../backups", w.target("s3.example.com")); !errors.Is(err, ErrTarget) {
		t.Error("an action id that is none")
	}
	if _, err := NewJob(testAction, nil); !errors.Is(err, ErrTarget) {
		t.Error("no target")
	}
	for _, host := range []string{"s3.eu-west-3.amazonaws.com", "bucket.s3.fr-par.scw.cloud:8443", "203.0.113.5", "[2001:db8::1]:9000", "storage"} {
		target := w.target(host)
		target.FirstLine = strings.Replace(testLine, "postgresql-18", "volume", 1)
		if _, err := NewJob(testAction, target); err != nil {
			t.Errorf("%s refused: %v", host, err)
		}
	}
}

// flip is another character of the same alphabet.
func flip(character byte) string {
	if character == 'q' {
		return "p"
	}
	return "q"
}

// Every failure is a code and a fixed text, for the journal and the control plane.
func TestFailuresAreCodes(t *testing.T) {
	seen := map[string]bool{}
	for _, failure := range []error{ErrStorageRefused, ErrStorageFull, ErrStorageUnreachable, ErrStorageUntrusted, ErrStorageAddress, ErrNoAddress, ErrSigning, ErrTooLarge, ErrArchiveMissing, ErrArchiveReplaced, ErrArchiveDamaged} {
		var cause interface{ Cause() string }
		if !errors.As(failure, &cause) || cause.Cause() == "" || len(cause.Cause()) > 32 || seen[cause.Cause()] {
			t.Errorf("%v has no cause of its own", failure)
			continue
		}
		seen[cause.Cause()] = true
	}
}

func FuzzAllowedAddress(f *testing.F) {
	job := Job{archive: archive{host: "s3.example.com", key: testKey}}
	good := "https://s3.example.com/bucket/" + testKey + "?X-Amz-Signature=a&partNumber=7&uploadId=u"
	for _, seed := range []string{good, strings.Replace(good, "s3.", "evil.", 1), good + "#", "https://s3.example.com@evil/" + testKey, "//" + testKey, ""} {
		f.Add(seed, 7)
	}
	f.Fuzz(func(t *testing.T, raw string, part int) {
		address, upload, err := job.allowed(raw, part)
		if err != nil {
			return
		}
		query, err := url.ParseQuery(address.RawQuery)
		if err != nil || address.Scheme != "https" || address.Host != "s3.example.com" || address.User != nil || address.Fragment != "" ||
			!strings.HasSuffix(address.EscapedPath(), "/"+testKey) || upload == "" || len(query["partNumber"]) != 1 || query.Get("partNumber") != strconv.Itoa(part) {
			t.Fatalf("accepted %q for part %d", raw, part)
		}
		request, err := http.NewRequestWithContext(t.Context(), http.MethodPut, address.String(), nil)
		if err != nil || request.URL.Host != "s3.example.com" || request.Host != "s3.example.com" {
			t.Fatalf("%q asks %v", raw, err)
		}
	})
}
