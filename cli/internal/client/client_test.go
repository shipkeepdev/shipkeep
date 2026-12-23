package client

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// TestConnectionsAreItsOwn: with the shared transport, a test server that closes loses the empty
// answer of another test's request, about once in ten thousand on a busy machine.
func TestConnectionsAreItsOwn(t *testing.T) {
	t.Parallel()
	base := &url.URL{Scheme: "https", Host: "shipkeep.example.com"}
	one, other := New(base, secret.String{}, CLI).http.Transport, New(base, secret.String{}, CLI).http.Transport
	if one == nil || one == http.DefaultTransport || one == other {
		t.Fatal("the client shares its connections")
	}
}

func TestPassesTellsWhatMaySucceedInAMoment(t *testing.T) {
	t.Parallel()
	for status, want := range map[int]bool{
		400: false, 401: false, 403: false, 404: false, 409: false, 500: false, 429: true, 502: true, 503: true, 504: true,
	} {
		if got := Passes(fmt.Errorf("read: %w", &ProblemError{Status: status})); got != want {
			t.Errorf("%d: %v, want %v", status, got, want)
		}
	}
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	untrusted := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(untrusted.Close)
	for address, want := range map[string]bool{gone.URL: true, untrusted.URL: false} {
		base, err := ParseURL(address)
		if err != nil {
			t.Fatal(err)
		}
		if err := New(base, secret.String{}, CLI).Do(t.Context(), http.MethodGet, "/", nil, nil); err == nil || Passes(err) != want {
			t.Errorf("%s: %v passes: %v, want %v", address, err, !want, want)
		}
	}
	if Passes(errors.New("the answer from the control plane is too large")) {
		t.Error("an answer that is too large would be so again")
	}
}

// The audit log shows which program used the token (ADR 0040, section 7).
func TestEachRequestSaysWhichProgramMakesIt(t *testing.T) {
	t.Parallel()
	var said []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		said = append(said, r.Header.Get("Shipkeep-Client"))
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	base, err := ParseURL(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, program := range []Program{CLI, MCP} {
		if err := New(base, secret.String{}, program).Do(t.Context(), http.MethodGet, "/", nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	if len(said) != 2 || said[0] != "cli" || said[1] != "mcp" {
		t.Fatalf("programs: %q", said)
	}
}
