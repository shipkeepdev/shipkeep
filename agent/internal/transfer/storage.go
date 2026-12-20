package transfer

import (
	"context"
	"crypto/md5" //nolint:gosec // the checksum S3 asks for, not a security check
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/egress"
)

// maxProblem is how much of a refusal is read to find its code.
const maxProblem = 8 << 10

// problemCode is the code of an S3 error. Its message may quote the request and is never read.
var problemCode = regexp.MustCompile(`<Code>([A-Za-z0-9._-]{1,64})</Code>`)

// answer is what came of one request. final says that sending the part again would change nothing.
type answer struct {
	err    error
	final  bool
	status int
}

// client makes one request: over HTTPS, to an address checked on the connection itself, through no
// proxy, and never to where a redirect points. It gives up on a storage that stops reading, and on
// one that stops sending for reads when it is not 0.
func (c *Client) client(reads time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second, Control: egress.Guard(c.opened...)}
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				conn, err := dialer.DialContext(ctx, network, address)
				if err != nil {
					return nil, err //nolint:wrapcheck // classified by failed, which keeps no text
				}
				return stallingConn{Conn: conn, stall: c.waits.stall, reads: reads}, nil
			},
			TLSClientConfig:       c.tls.Clone(),
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: c.waits.answer,
			// A storage that does not know the question gets the part after this moment.
			ExpectContinueTimeout: time.Second,
			DisableCompression:    true,
			// A part is large: one connection each costs little, and none goes stale in between.
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// stallingConn gives up on a storage that stops reading, or sending.
type stallingConn struct {
	net.Conn
	stall, reads time.Duration
}

func (c stallingConn) Read(data []byte) (int, error) {
	if c.reads > 0 {
		if err := c.SetReadDeadline(time.Now().Add(c.reads)); err != nil {
			return 0, err //nolint:wrapcheck // classified by failed
		}
	}
	return c.Conn.Read(data) //nolint:wrapcheck // classified by failed
}

func (c stallingConn) Write(data []byte) (int, error) {
	if err := c.SetWriteDeadline(time.Now().Add(c.stall)); err != nil {
		return 0, err //nolint:wrapcheck // classified by failed
	}
	return c.Conn.Write(data) //nolint:wrapcheck // classified by failed
}

// lent is a part given to one request. Once taken back nothing reads it any more, although net/http
// may still do so after it answered: the part is about to be filled again.
type lent struct {
	mu   sync.Mutex
	rest []byte
	back bool
}

func (l *lent) Read(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch {
	case l.back:
		return 0, io.ErrClosedPipe
	case len(l.rest) == 0:
		return 0, io.EOF
	}
	n := copy(p, l.rest)
	l.rest = l.rest[n:]
	return n, nil
}

// Close leaves the loan to takeBack: net/http may close a body while it still reads it.
func (l *lent) Close() error { return nil }

// takeBack ends the loan and reports how much was never read.
func (l *lent) takeBack() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.back = true
	return len(l.rest)
}

// put sends one part to its signed address.
func (c *Client) put(ctx context.Context, address *url.URL, data []byte) answer {
	ctx, cancel := context.WithTimeout(ctx, c.waits.attempt)
	defer cancel()
	body := &lent{rest: data}
	defer body.takeBack()
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, address.String(), body)
	if err != nil {
		return answer{err: ErrSigning, final: true}
	}
	request.ContentLength = int64(len(data))
	// A bucket that locks its objects takes no part without it, and any storage then compares.
	// nosemgrep: go.lang.security.audit.crypto.use_of_weak_crypto.use-of-md5 -- the checksum S3 asks for: age and the SHA-256 protect the archive
	sum := md5.Sum(data) //nolint:gosec // what S3 compares
	request.Header.Set("Content-MD5", base64.StdEncoding.EncodeToString(sum[:]))
	// A storage that refuses says so before it gets the part, not by closing the connection on it.
	request.Header.Set("Expect", "100-continue")
	response, err := c.client(0).Do(request)
	if err != nil {
		return failed(err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	problem, _ := io.ReadAll(io.LimitReader(response.Body, maxProblem))
	switch code := response.StatusCode; {
	case code == http.StatusOK && body.takeBack() == 0:
		return answer{}
	case code == http.StatusInsufficientStorage || full(problem):
		return answer{err: ErrStorageFull, final: true, status: code}
	default:
		return answer{err: ErrStorageRefused, final: hopeless(code), status: code}
	}
}

// failed names why a request got no answer. The error itself holds the signed address: dropped.
func failed(err error) answer {
	var untrusted *tls.CertificateVerificationError
	switch {
	case errors.Is(err, egress.ErrNotPublic):
		return answer{err: ErrStorageAddress, final: true}
	case errors.As(err, &untrusted):
		return answer{err: ErrStorageUntrusted, final: true}
	default:
		return answer{err: ErrStorageUnreachable}
	}
}

// full reads whether the storage, or its quota, has no room. Each kind of storage has its own code.
func full(problem []byte) bool {
	code := problemCode.FindSubmatch(problem)
	return code != nil && (strings.Contains(string(code[1]), "QuotaExceeded") || strings.Contains(string(code[1]), "StorageFull"))
}

// hopeless are the answers that the same part would get again: a redirect, an upload or a bucket
// that is gone, a storage without uploads in parts.
func hopeless(code int) bool {
	switch code {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusRequestEntityTooLarge, http.StatusNotImplemented:
		return true
	default:
		return code >= 300 && code < 400
	}
}
