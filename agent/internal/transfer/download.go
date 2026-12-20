package transfer

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"filippo.io/age"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// identityLength is the one length of a hybrid identity: 32 bytes in base 32, its prefix and checksum.
const identityLength = 77

var (
	// identity is a hybrid identity of age, which opens what its recipient was sent.
	identity   = regexp.MustCompile(`^AGE-SECRET-KEY-PQ-1[02-9AC-HJ-NP-Z]+$`)
	archiveSum = regexp.MustCompile(`^[0-9a-f]{64}$`)

	// errUnread: a sink that says it succeeded before the archive proved to be whole.
	errUnread = errors.New("the archive was not read to its end")
	errClosed = errors.New("the archive is closed")
)

// Restore is one validated archive to read back: where it is, what opens it and what it must be.
type Restore struct {
	archive
	identity *age.HybridIdentity
	size     int64
	sum      string
}

// NewRestore validates the archive of a restore, for the action that makes it. size and sum are those
// of the archive as it was sent, encrypted.
func NewRestore(action string, target *agentv1.S3Target, size uint64, sum string) (Restore, error) {
	common, err := newArchive(action, target)
	// A restore encrypts nothing, so it gets no recipient.
	if err != nil || len(target.GetIdentity()) != identityLength || !identity.MatchString(target.GetIdentity()) || target.GetRecipient() != "" ||
		size == 0 || size > uint64(common.partSize)*maxParts || !archiveSum.MatchString(sum) { //nolint:gosec // at most maxPart
		return Restore{}, ErrTarget
	}
	key, err := age.ParseHybridIdentity(target.GetIdentity())
	if err != nil {
		return Restore{}, ErrTarget
	}
	return Restore{archive: common, identity: key, size: int64(size), sum: sum}, nil //nolint:gosec // at most maxParts of maxPart
}

// parts is how many requests read the archive.
func (r Restore) parts() int { return int((r.size + int64(r.partSize) - 1) / int64(r.partSize)) }

// span is the first and the last byte of a part.
func (r Restore) span(part int) (int64, int64) {
	first := int64(part-1) * int64(r.partSize)
	return first, min(first+int64(r.partSize), r.size) - 1
}

// allowed reads the signed address of a part. The range is one of the headers it signs, so the
// storage refuses it for any other: an address that reads one part reads nothing else.
func (r Restore) allowed(raw string, _ int) (*url.URL, string, error) {
	address, query, err := r.address(raw)
	if err != nil || len(query["X-Amz-SignedHeaders"]) != 1 || !slices.Contains(strings.Split(query.Get("X-Amz-SignedHeaders"), ";"), "range") ||
		query.Has("uploadId") || query.Has("partNumber") {
		return nil, "", ErrSigning
	}
	return address, "", nil
}

// Sink takes what a backup holds from archive, and returns once it needs no more of it. archive ends
// with io.EOF only when the whole of it was read, opened and compared: until then its last bytes are
// kept back. A Read that fails says that the rest will never come, and what was given is worth
// nothing. Closing archive ends the download.
type Sink func(ctx context.Context, archive io.ReadCloser) error

// Download reads an archive back, opens it and gives sink what its source once wrote. Nothing is
// given before the archive's first line proved that it is the backup the action names: not an older
// one, nor another's, nor one that somebody forged with the target's public key.
func (c *Client) Download(ctx context.Context, restore Restore, sink Sink) (Result, error) {
	started := time.Now()
	// The sink keeps its own context: it closes the archive, and goes on.
	fetching, cancel := context.WithCancel(ctx)
	defer cancel()
	parts := &partReader{
		ctx: fetching, client: c, addresses: addresses{client: c, action: restore.action, last: restore.parts(), allowed: restore.allowed},
		restore: restore, buffer: make([]byte, restore.partSize), sum: sha256.New(),
	}
	opened, err := openArchive(parts, restore)
	if err != nil {
		return Result{}, err
	}
	whole := &wholeArchive{opened: opened, parts: parts, cancel: cancel}
	err = sink(ctx, whole)
	whole.mu.Lock()
	defer whole.mu.Unlock()
	switch {
	case whole.failed != nil:
		// The archive's failure first: the tool that read it only repeats it.
		return Result{}, whole.failed
	case err != nil:
		return Result{}, err
	case !whole.ended:
		return Result{}, errUnread
	}
	return Result{Size: restore.size, SHA256: restore.sum, Parts: uint32(parts.got), Duration: time.Since(started)}, nil //nolint:gosec // at most maxParts
}

// openArchive opens the archive with the target's identity and compares its first line. age only gives
// what it authenticated, so nothing of an archive that was changed is ever read.
func openArchive(parts *partReader, restore Restore) (io.Reader, error) {
	opened, err := age.Decrypt(parts, restore.identity)
	if err == nil {
		want := []byte(restore.firstLine.Expose() + "\n")
		line := make([]byte, len(want))
		if _, err = io.ReadFull(opened, line); err == nil && subtle.ConstantTimeCompare(line, want) == 1 {
			return opened, nil
		}
	}
	if parts.failed != nil {
		return nil, parts.failed
	}
	// Another key, another backup, or no archive at all: their words are the file's.
	return nil, ErrArchiveReplaced
}

// partReader reads the encrypted archive in parts, each one whole before any of it is given.
type partReader struct {
	ctx       context.Context //nolint:containedctx // the reader lives as long as one Download
	client    *Client
	addresses addresses
	restore   Restore
	buffer    []byte
	rest      []byte
	got       int
	sum       hash.Hash
	// failed is the first failure: nothing is asked for after it.
	failed error
}

func (r *partReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for len(r.rest) == 0 {
		if r.failed != nil {
			return 0, r.failed
		}
		if r.got == r.restore.parts() {
			return 0, io.EOF
		}
		part := r.got + 1
		first, last := r.restore.span(part)
		data := r.buffer[:last-first+1]
		if r.failed = r.client.insist(r.ctx, &r.addresses, part, func(address *url.URL) answer {
			return r.client.get(r.ctx, address, first, r.restore.size, data)
		}); r.failed != nil {
			return 0, r.failed
		}
		_, _ = r.sum.Write(data)
		r.rest, r.got = data, part
	}
	n := copy(p, r.rest)
	r.rest = r.rest[n:]
	return n, nil
}

// wholeArchive gives what the archive holds one piece late: the last one only once the archive ended
// as age wants it, with the size and the SHA-256 of what was sent. A tool that needs all of its input
// thus never ends on an archive that was cut, even just before its end.
type wholeArchive struct {
	opened io.Reader
	parts  *partReader
	cancel context.CancelFunc
	// pieces are the one being given and the one kept back.
	pieces [2][32 << 10]byte
	ready  []byte
	held   []byte
	turn   int

	mu     sync.Mutex
	failed error
	ended  bool
	closed bool
}

func (w *wholeArchive) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for len(w.ready) == 0 {
		if err := w.state(); err != nil {
			return 0, err
		}
		piece := w.pieces[w.turn][:]
		n, err := w.opened.Read(piece)
		if n > 0 {
			w.ready, w.held, w.turn = w.held, piece[:n], 1-w.turn
		}
		if err != nil {
			w.end(err)
		}
	}
	n := copy(p, w.ready)
	w.ready = w.ready[n:]
	return n, nil
}

// state is why nothing more comes, if so.
func (w *wholeArchive) state() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.closed:
		return errClosed
	case w.failed != nil:
		return w.failed
	case w.ended:
		return io.EOF
	}
	return nil
}

// end reads how the archive ended, and gives its last piece when it is whole.
func (w *wholeArchive) end(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.closed:
		// Whoever closed it has its own reason.
	case w.parts.failed != nil:
		w.failed = w.parts.failed
	case !errors.Is(err, io.EOF) || hex.EncodeToString(w.parts.sum.Sum(nil)) != w.parts.restore.sum:
		// age's own words name nothing secret, and nothing useful either.
		w.failed = ErrArchiveDamaged
	default:
		w.ended = true
		w.ready, w.held = append(w.ready, w.held...), nil
	}
}

// Close ends the download, and whatever it waits for. The reader may be reading. An archive that
// ended or failed already stays so.
func (w *wholeArchive) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = !w.ended && w.failed == nil
	w.cancel()
	return nil
}

// get reads one part from its signed address into data, all of it or nothing.
func (c *Client) get(ctx context.Context, address *url.URL, first, size int64, data []byte) answer {
	ctx, cancel := context.WithTimeout(ctx, c.waits.attempt)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return answer{err: ErrSigning, final: true}
	}
	last := first + int64(len(data)) - 1
	request.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", first, last))
	response, err := c.client(c.waits.stall).Do(request)
	if err != nil {
		return failed(err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	switch code := response.StatusCode; {
	case code == http.StatusPartialContent && response.Header.Get("Content-Range") == fmt.Sprintf("bytes %d-%d/%d", first, last, size):
		if _, err := io.ReadFull(response.Body, data); err != nil {
			return failed(err)
		}
		return answer{}
	case code == http.StatusPartialContent && !strings.HasSuffix(response.Header.Get("Content-Range"), fmt.Sprintf("/%d", size)), code == http.StatusRequestedRangeNotSatisfiable:
		// An archive of another size is another archive.
		return answer{err: ErrArchiveReplaced, final: true, status: code}
	case code == http.StatusNotFound:
		return answer{err: ErrArchiveMissing, final: true, status: code}
	default:
		return answer{err: ErrStorageRefused, final: hopeless(code), status: code}
	}
}
