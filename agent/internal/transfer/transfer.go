// Package transfer sends one backup to the user's bucket, and reads one back (ADR 0038, sections 6
// and 7). What a tool prints is encrypted with age as it comes, cut in parts of one size and sent to
// addresses the control plane signs a few at a time. A restore goes the other way (Download). One
// part is in memory, and nothing is written to the server's disk.
//
// The control plane starts the upload, completes it once the copy succeeded, and aborts it when it
// failed: it alone holds the bucket's credentials. A copy that fails only stops sending.
package transfer

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"filippo.io/age"
	"github.com/google/uuid"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

const (
	minPart  = 16 << 20
	maxPart  = 64 << 20
	maxParts = 10_000
	// resends is how many times a part is sent again before the copy fails.
	resends    = 5
	maxAddress = 4096
	maxKey     = 1024
	// recipientLength is the one length of a hybrid key: 1,216 bytes in base 32, its prefix and checksum.
	recipientLength = 1959
)

// Error is why a copy stopped: a code for the journal and a fixed text, never an address, a key,
// or the words of a storage or of the control plane.
type Error struct{ cause, text string }

func (e Error) Error() string { return e.text }

// Cause is the code the journal keeps.
func (e Error) Cause() string { return e.cause }

// Why a copy stopped.
var (
	ErrStorageRefused     = Error{"storage_refused", "the storage refused the backup"}
	ErrStorageFull        = Error{"storage_full", "no space in the bucket"}
	ErrStorageUnreachable = Error{"storage_unreachable", "the storage does not answer"}
	ErrStorageUntrusted   = Error{"storage_untrusted", "the storage's certificate is not trusted by the server"}
	ErrStorageAddress     = Error{"storage_address_refused", "the storage is not at an address this server may reach"}
	ErrNoAddress          = Error{"transfer_unsigned", "the control plane gave no address for the backup's parts"}
	ErrSigning            = Error{"transfer_refused", "the control plane refused the backup's parts, or signed other ones"}
	ErrTooLarge           = Error{"archive_too_large", "the backup does not fit in the parts of one upload"}
	// The archive of a restore: not there, another one, or no longer what was sent.
	ErrArchiveMissing  = Error{"archive_missing", "the archive is not in the bucket"}
	ErrArchiveReplaced = Error{"archive_replaced", "the archive in the bucket is not this backup's"}
	ErrArchiveDamaged  = Error{"archive_damaged", "the archive is cut short, or was changed"}

	// ErrTarget refuses a target before anything starts. It names nothing of it.
	ErrTarget = errors.New("invalid backup target")
)

// Failures are all of them, for what tells the control plane.
var Failures = []Error{ErrStorageRefused, ErrStorageFull, ErrStorageUnreachable, ErrStorageUntrusted, ErrStorageAddress, ErrNoAddress, ErrSigning, ErrTooLarge, ErrArchiveMissing, ErrArchiveReplaced, ErrArchiveDamaged}

var (
	// endpointHost is `host` or `host:port`: a DNS name, an IPv4 address or an IPv6 one in brackets.
	endpointHost = regexp.MustCompile(`^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::([1-9][0-9]{0,4}))?$`)
	// objectKey is a path of plain segments, which needs no escaping in an address.
	objectKey = regexp.MustCompile(`^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$`)
	// recipient is a hybrid key of age, post-quantum: an archive stays for years in someone else's
	// bucket. Its length, recipientLength, is checked apart: too long for a regular expression.
	recipient = regexp.MustCompile(`^age1pq1[02-9ac-hj-np-z]+$`)
	// firstLine is `shipkeep-backup 1 <backup id> <subject> <32 random bytes in hexadecimal>`.
	firstLine = regexp.MustCompile(`^shipkeep-backup 1 [0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} (?:volume|(?:postgresql|mysql|mariadb|mongodb|redis)-[0-9]{1,2}(?:\.[0-9]{1,2})?) [0-9a-f]{64}$`)
)

// archive is one archive of a bucket, for the action that copies it: where it is, how it starts, and
// the size of its parts but the last.
type archive struct {
	action    string
	host, key string
	firstLine secret.String
	partSize  int
}

// newArchive validates what a backup and a restore have in common.
func newArchive(action string, target *agentv1.S3Target) (archive, error) {
	host, size := target.GetEndpointHost(), target.GetPartSizeBytes()
	port := endpointHost.FindStringSubmatch(host)
	if id, err := uuid.Parse(action); err != nil || id.Version() != 7 || id.String() != action ||
		len(host) > 260 || port == nil || len(port[1]) == 5 && port[1] > "65535" ||
		len(target.GetObjectKey()) > maxKey || !objectKey.MatchString(target.GetObjectKey()) || !firstLine.MatchString(target.GetFirstLine()) ||
		size < minPart || size > maxPart || size%(1<<20) != 0 ||
		// The fields that nothing sets any more stay unset.
		target.GetPresignedUrl() != "" || target.GetEncryptionKeyRef() != "" || target.GetExpiresAt() != nil { //nolint:staticcheck // deprecated: refused
		return archive{}, ErrTarget
	}
	return archive{action: action, host: host, key: target.GetObjectKey(), firstLine: secret.NewString(target.GetFirstLine()), partSize: int(size)}, nil
}

// Subject is what the archive's first line says it holds, such as `postgresql-18` or `volume`.
func (a archive) Subject() string { return strings.Fields(a.firstLine.Expose())[3] }

// address reads a signed address of this archive: over HTTPS, on the action's host, for its object.
func (a archive) address(raw string) (*url.URL, url.Values, error) {
	address, err := url.Parse(raw)
	if len(raw) > maxAddress || err != nil || address.Scheme != "https" || address.Host != a.host || address.User != nil ||
		address.Opaque != "" || address.Fragment != "" || address.RawPath != "" || !strings.HasSuffix(address.Path, "/"+a.key) {
		return nil, nil, ErrSigning
	}
	query, err := url.ParseQuery(address.RawQuery)
	if err != nil {
		return nil, nil, ErrSigning
	}
	return address, query, nil
}

// Job is one validated backup: where its archive goes, and for whom it is encrypted.
type Job struct {
	archive
	recipient *age.HybridRecipient
	maxParts  int
}

// NewJob validates the target of a backup, for the action that makes it.
func NewJob(action string, target *agentv1.S3Target) (Job, error) {
	common, err := newArchive(action, target)
	// A backup gets no identity.
	if err != nil || len(target.GetRecipient()) != recipientLength || !recipient.MatchString(target.GetRecipient()) || target.GetIdentity() != "" {
		return Job{}, ErrTarget
	}
	key, err := age.ParseHybridRecipient(target.GetRecipient())
	if err != nil {
		return Job{}, ErrTarget
	}
	return Job{archive: common, recipient: key, maxParts: maxParts}, nil
}

// allowed reads the signed address of a part of this job, and the upload it belongs to.
func (j Job) allowed(raw string, part int) (*url.URL, string, error) {
	address, query, err := j.address(raw)
	if err != nil || len(query["partNumber"]) != 1 || query.Get("partNumber") != strconv.Itoa(part) ||
		len(query["uploadId"]) != 1 || query.Get("uploadId") == "" {
		return nil, "", ErrSigning
	}
	return address, query.Get("uploadId"), nil
}

// Signer gives the signed addresses of a copy's next parts: the control plane (gateway.Streams).
type Signer interface {
	SignTransfer(ctx context.Context, actionID string, first, count uint32) (*agentv1.SignTransferResponse, error)
}

// Source writes what is backed up to archive, and returns once all of it is written. An error, its
// own or one of archive's, ends the copy without an archive.
type Source func(ctx context.Context, archive io.Writer) error

// Result is what the control plane compares with the storage before it completes the upload.
type Result struct {
	// Size and SHA256 are those of the archive as sent, encrypted.
	Size     int64
	SHA256   string
	Parts    uint32
	Duration time.Duration
}

// Client sends backups and reads them back. One at a time uses it (journal.CopyLane).
type Client struct {
	signer Signer
	logger *slog.Logger
	// opened are the private networks a storage may be on.
	opened []netip.Prefix
	tls    *tls.Config
	waits  waits
}

// New returns a client that gets its addresses from signer and connects to public addresses only,
// and to those of the private networks the server's operator opened.
func New(signer Signer, logger *slog.Logger, opened ...netip.Prefix) *Client {
	return &Client{signer: signer, logger: logger, opened: opened, tls: &tls.Config{MinVersion: tls.VersionTLS12}, waits: defaultWaits}
}

// Upload encrypts what source writes, sends it, and returns the archive's size and SHA-256 once the
// storage took every part. The archive ends only after source returned without an error: whatever
// was sent of one that failed cannot be opened to its end, and the upload is never completed.
func (c *Client) Upload(ctx context.Context, job Job, source Source) (Result, error) {
	started := time.Now()
	parts := &partWriter{ctx: ctx, client: c, addresses: addresses{client: c, action: job.action, last: job.maxParts, allowed: job.allowed}, job: job, buffer: make([]byte, 0, job.partSize), sum: sha256.New()}
	err := func() error {
		encrypted, err := age.Encrypt(parts, job.recipient)
		if err != nil {
			return fmt.Errorf("start the archive: %w", err)
		}
		if _, err := io.WriteString(encrypted, job.firstLine.Expose()+"\n"); err != nil {
			return fmt.Errorf("start the archive: %w", err)
		}
		if err := source(ctx, encrypted); err != nil {
			return err
		}
		if err := encrypted.Close(); err != nil {
			return fmt.Errorf("end the archive: %w", err)
		}
		return parts.flush()
	}()
	// The storage's failure first: a source only repeats it, or did not look.
	if parts.failed != nil {
		err = parts.failed
	}
	if err != nil {
		return Result{}, err
	}
	return Result{Size: parts.size, SHA256: hex.EncodeToString(parts.sum.Sum(nil)), Parts: uint32(parts.sent), Duration: time.Since(started)}, nil //nolint:gosec // at most maxParts
}

// partWriter gathers the encrypted archive in parts and sends each one before it takes more.
type partWriter struct {
	ctx       context.Context //nolint:containedctx // the writer lives as long as one Upload
	client    *Client
	addresses addresses
	job       Job
	buffer    []byte
	sum       hash.Hash
	size      int64
	sent      int
	// failed is the first failure: nothing is sent after it.
	failed error
}

func (w *partWriter) Write(data []byte) (int, error) {
	written := 0
	for len(data) > 0 {
		if len(w.buffer) == w.job.partSize {
			if err := w.flush(); err != nil {
				return written, err
			}
		}
		if w.failed != nil {
			return written, w.failed
		}
		taken := data[:min(len(data), w.job.partSize-len(w.buffer))]
		w.buffer = append(w.buffer, taken...)
		data, written = data[len(taken):], written+len(taken)
	}
	return written, nil
}

// flush sends the part gathered so far.
func (w *partWriter) flush() error {
	if w.failed != nil || len(w.buffer) == 0 {
		return w.failed
	}
	if w.sent == w.job.maxParts {
		w.failed = ErrTooLarge
		return w.failed
	}
	if w.failed = w.send(w.sent + 1); w.failed != nil {
		return w.failed
	}
	_, _ = w.sum.Write(w.buffer)
	w.size += int64(len(w.buffer))
	w.sent++
	w.buffer = w.buffer[:0]
	return nil
}

// send sends the gathered part.
func (w *partWriter) send(part int) error {
	return w.client.insist(w.ctx, &w.addresses, part, func(address *url.URL) answer { return w.client.put(w.ctx, address, w.buffer) })
}

// insist makes the request of one part, again up to resends times, to a new address each time: the
// one that failed may have expired.
func (c *Client) insist(ctx context.Context, addresses *addresses, part int, request func(*url.URL) answer) error {
	pause := c.waits.resend
	for try := 0; ; try++ {
		address, err := addresses.of(ctx, part)
		if err != nil {
			return err
		}
		answer := request(address)
		if answer.err == nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("the copy was interrupted: %w", err)
		}
		if answer.final || try == resends {
			return answer.err
		}
		c.logger.Warn("a part of a backup did not pass and is asked for again", "part", part, "try", try+1, "status", answer.status)
		addresses.drop()
		if err := sleep(ctx, pause); err != nil {
			return err
		}
		pause = min(2*pause, c.waits.resendMax)
	}
}

func sleep(ctx context.Context, pause time.Duration) error {
	timer := time.NewTimer(pause)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("the copy was interrupted: %w", ctx.Err())
	}
}
