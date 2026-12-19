package client

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

// TestConnectionsAreItsOwn: with the shared transport, a test server that closes loses the empty
// answer of another test's request, about once in ten thousand on a busy machine.
func TestConnectionsAreItsOwn(t *testing.T) {
	t.Parallel()
	base := &url.URL{Scheme: "https", Host: "shipkeep.example.com"}
	one, other := New(base, secret.String{}).http.Transport, New(base, secret.String{}).http.Transport
	if one == nil || one == http.DefaultTransport || one == other {
		t.Fatal("the client shares its connections")
	}
}
