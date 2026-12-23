// Package client talks to the public REST API of a Shipkeep control plane with an API token.
package client

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

const (
	requestTimeout = 30 * time.Second
	// Largest response read, unless Accepting says otherwise; every other answer this CLI expects is
	// far smaller.
	maxResponseBytes = 4 << 20
)

// Program is what this binary runs as. Each request states it, and the control plane's audit log
// shows it beside the token (ADR 0040, section 7).
type Program string

// The programs that the control plane knows.
const (
	CLI Program = "cli"
	MCP Program = "mcp"
)

// ResourceID is a canonical UUIDv7, as the API accepts. An identifier becomes a segment of a path:
// one that does not match is never sent, whoever gave it.
var ResourceID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`)

// Client sends authenticated requests to one control plane. Create it with New.
type Client struct {
	base    *url.URL
	token   secret.String
	program Program
	http    *http.Client
	// largest is the most bytes of an answer that are read.
	largest int64
}

// ParseURL checks a control plane address. The token travels with every request, so plain HTTP is
// refused except on the loopback interface, and the address can hold nothing but scheme and host.
func ParseURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil {
		return nil, errors.New("the control plane URL is not valid")
	}
	if parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		parsed.Path != "" {
		return nil, errors.New("the control plane URL must look like https://shipkeep.example.com")
	}
	switch parsed.Scheme {
	case "https":
		return parsed, nil
	case "http":
		if isLoopback(parsed.Hostname()) {
			return parsed, nil
		}
		return nil, errors.New("the control plane URL must use https: a token would travel in clear")
	default:
		return nil, errors.New("the control plane URL must use https")
	}
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// New returns a client for an address already checked by ParseURL.
func New(base *url.URL, token secret.String, program Program) *Client {
	return &Client{
		base:    base,
		token:   token,
		program: program,
		largest: maxResponseBytes,
		http: &http.Client{
			Transport: transport(),
			// Never follow a redirect: it could carry the token elsewhere, and the API sends none.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

// Accepting returns the same client for answers of up to largest bytes, for a route whose own bound is
// above the usual one.
func (c *Client) Accepting(largest int64) *Client {
	other := *c
	other.largest = largest
	return &other
}

// Origin is the address of the control plane, which its web interface shares with the API.
func (c *Client) Origin() string {
	return c.base.String()
}

// transport has the standard settings and connections of its own. Whoever closes the idle connections
// of the shared one, as every httptest.Server.Close does, can lose the empty answer of another
// request: net/http puts its connection back just before it delivers that answer.
func transport() http.RoundTripper {
	if shared, ok := http.DefaultTransport.(*http.Transport); ok {
		return shared.Clone()
	}
	return http.DefaultTransport
}

// ProblemError is an RFC 9457 error answer from the API.
type ProblemError struct {
	Status int
	Code   string
	Detail string
	// Details is what the answer adds for a program to read, as JSON; nil when it adds nothing.
	Details json.RawMessage
}

func (p *ProblemError) Error() string {
	text := p.Detail
	if text == "" {
		text = http.StatusText(p.Status)
	}
	if p.Code != "" {
		return fmt.Sprintf("%s (%s)", Clean(text), Clean(p.Code))
	}
	return Clean(text)
}

// Clean removes control characters from text the server sent, so that a response cannot rewrite
// the terminal it is printed on.
func Clean(text string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7f && r < 0xa0) || r == 0x2028 || r == 0x2029 ||
			(r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069) {
			return -1
		}
		return r
	}, text)
}

// Do sends a request. A non-nil body is sent as JSON, a non-nil out receives the JSON answer, and
// any answer outside 2xx is returned as a *ProblemError.
func (c *Client) Do(ctx context.Context, method, path string, body, out any) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	var payload io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode request: %w", err)
		}
		payload = bytes.NewReader(encoded)
	}
	target := *c.base
	parsedPath, err := url.Parse(path)
	if err != nil {
		return errors.New("the request path is not valid")
	}
	target.Path = parsedPath.Path
	target.RawPath = parsedPath.RawPath
	target.RawQuery = parsedPath.RawQuery

	request, err := http.NewRequestWithContext(ctx, method, target.String(), payload)
	if err != nil {
		return errors.New("the request could not be created")
	}
	request.Header.Set("Authorization", "Bearer "+c.token.Expose())
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Shipkeep-Client", string(c.program))
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := c.http.Do(request)
	if err != nil {
		// A *url.Error names the address, never a header, so the token cannot appear here.
		return fmt.Errorf("%w: %w", errUnreachable, err)
	}
	defer func() { _ = response.Body.Close() }()

	data, err := io.ReadAll(io.LimitReader(response.Body, c.largest+1))
	if err != nil {
		return fmt.Errorf("%w: its answer was cut short: %w", errUnreachable, err)
	}
	if int64(len(data)) > c.largest {
		return ErrTooLarge
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return problemFrom(response.StatusCode, data)
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("the answer from the control plane is not valid: %w", err)
	}
	return nil
}

// ErrTooLarge is an answer of more bytes than the client accepts, which is never read. A list asked for with a
// smaller limit may fit.
var ErrTooLarge = errors.New("the answer from the control plane is too large")

// errUnreachable is every failure before a whole answer came.
var errUnreachable = errors.New("the control plane could not be reached")

// Passes reports whether the same request may succeed in a moment: the control plane could not be
// reached, its proxy had nothing behind it, or it asked to wait. Any other answer would be the same.
func Passes(err error) bool {
	var problem *ProblemError
	if errors.As(err, &problem) {
		switch problem.Status {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		default:
			return false
		}
	}
	// A certificate that is not trusted stays so.
	var untrusted *tls.CertificateVerificationError
	return errors.Is(err, errUnreachable) && !errors.As(err, &untrusted)
}

func problemFrom(status int, data []byte) *ProblemError {
	var document struct {
		Code    string          `json:"code"`
		Detail  string          `json:"detail"`
		Title   string          `json:"title"`
		Details json.RawMessage `json:"details"`
	}
	if json.Unmarshal(data, &document) != nil {
		return &ProblemError{Status: status}
	}
	detail := document.Detail
	if detail == "" {
		detail = document.Title
	}
	return &ProblemError{Status: status, Code: document.Code, Detail: detail, Details: document.Details}
}
