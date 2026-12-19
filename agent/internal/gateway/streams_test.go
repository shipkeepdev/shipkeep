package gateway

import (
	"context"
	"errors"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	nodecredentials "github.com/shipkeepdev/shipkeep/agent/internal/credentials"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func TestNoExecStreamBetweenSessions(t *testing.T) {
	var streams Streams
	if _, err := streams.OpenExec(context.Background()); !errors.Is(err, errNoSession) {
		t.Fatalf("got %v", err)
	}
	streams.use(nil)
	if _, err := streams.OpenExec(context.Background()); !errors.Is(err, errNoSession) {
		t.Fatalf("after a session: %v", err)
	}
}

// SignTransfer goes over the session's own connection, with the node's certificate, and keeps the
// gateway's status: the copy tells a refusal from an outage by it.
func TestSignTransferUsesTheSession(t *testing.T) {
	var streams Streams
	if _, err := streams.SignTransfer(t.Context(), "copy", 1, 32); !errors.Is(err, errNoSession) {
		t.Fatalf("between sessions: %v", err)
	}
	address, server := startGateway(t, true)
	bundle, err := Enroll(t.Context(), Endpoint{Address: address}, nodecredentials.Fingerprint(server.ca), false, testToken, nil, "test", "")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := Open(Endpoint{Address: address}, bundle)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close() //nolint:errcheck // test connection
	streams.use(agentv1.NewAgentGatewayServiceClient(conn))
	answer, err := streams.SignTransfer(t.Context(), "copy", 33, 32)
	if err != nil || len(answer.GetParts()) != 2 || answer.GetParts()[0].GetNumber() != 33 || answer.GetParts()[1].GetNumber() != 64 {
		t.Fatalf("answer = %v, %v", answer, err)
	}
	if _, err := streams.SignTransfer(t.Context(), "another", 1, 1); status.Code(err) != codes.NotFound {
		t.Fatalf("another copy: %v", err)
	}
}
