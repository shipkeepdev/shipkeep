package commands

import (
	"net/http"
	"strings"
	"testing"
)

func assistantToken(w http.ResponseWriter, _ *http.Request) {
	answer(w, http.StatusOK, map[string]any{
		"name": "assistant", "expiresAt": "2027-01-01T00:00:00.000Z",
		"scopes": []any{map[string]string{
			"permission": "environment.read", "organizationId": org, "projectId": project, "environmentId": env,
		}},
	})
}

func TestMCPWritesNothingButTheProtocolToItsOutput(t *testing.T) {
	t.Parallel()
	h := newHarness(t, assistantToken)
	if code := h.run("mcp", "--read-only", "--env", env); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if h.out.Len() != 0 {
		t.Errorf("the output holds %q", h.out.String())
	}
	if text := h.err.String(); !strings.Contains(text, "MCP server") || !strings.Contains(text, "10 tools") {
		t.Errorf("the log says %q", text)
	}
	if len(h.requests) != 1 || h.requests[0] != "GET /api/v1/auth/api-token" {
		t.Errorf("requests: %q", h.requests)
	}
	h.noSecretPrinted(t, token)
}

func TestMCPRefusesToStartWhenItCouldNotWork(t *testing.T) {
	t.Parallel()
	for name, one := range map[string]struct {
		handler http.HandlerFunc
		args    []string
		want    string
		code    int
	}{
		"an environment that is not an ID": {assistantToken, []string{"--env", "../nodes"}, "--env is not a valid ID", 1},
		"an environment out of reach":      {assistantToken, []string{"--env", app1}, "does not reach", 1},
		"an extra argument":                {assistantToken, []string{"now"}, "unexpected argument", 2},
		"a token that expired": {func(w http.ResponseWriter, _ *http.Request) {
			answer(w, http.StatusUnauthorized, map[string]string{"code": "unauthenticated", "detail": "Sign in."})
		}, nil, "unauthenticated", 1},
	} {
		h := newHarness(t, one.handler)
		if code := h.run(append([]string{"mcp"}, one.args...)...); code != one.code || !strings.Contains(h.err.String(), one.want) {
			t.Errorf("%s: exit %d, %q", name, code, h.err.String())
		}
		if h.out.Len() != 0 {
			t.Errorf("%s: the output holds %q", name, h.out.String())
		}
		h.noSecretPrinted(t, token)
	}
}
