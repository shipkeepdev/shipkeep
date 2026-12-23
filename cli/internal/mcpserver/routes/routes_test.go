package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/lib/secret"
)

type operation struct {
	Security    []map[string]any `json:"security"`
	RequestBody struct {
		Content map[string]struct {
			Schema struct {
				Ref string `json:"$ref"`
			} `json:"schema"`
		} `json:"content"`
	} `json:"requestBody"`
}

type contract struct {
	Paths      map[string]map[string]json.RawMessage `json:"paths"`
	Components struct {
		Schemas map[string]json.RawMessage `json:"schemas"`
	} `json:"components"`
}

func readContract(t *testing.T) contract {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "apps", "api", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	var document contract
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

func (d contract) operation(t *testing.T, to Route) operation {
	t.Helper()
	raw, ok := d.Paths[to.path][strings.ToLower(to.method)]
	if !ok {
		t.Fatalf("%s %s is not in openapi.json", to.method, to.path)
	}
	var found operation
	if err := json.Unmarshal(raw, &found); err != nil {
		t.Fatal(err)
	}
	return found
}

// refusedPaths are those that delete, remove, restore, stop, confirm, or give access.
var refusedPaths = regexp.MustCompile(
	`delete|deletion|remove|removal|restore|stop|confirm|rotate|exec|session|member|invitation|api-tokens|password|credential|deploy-key`)

// refusedFields are those of a request that carries a secret, or the confirmation of a person.
var refusedFields = regexp.MustCompile(`(?i)"(confirmation|password|value|token|secret|accessKey[a-z]*|privateKey)"\s*:`)

// writes are the requests that are not a GET, with why each is allowed.
var writes = map[Route]string{
	Proposals:            "reads a repository; its body names it",
	CreateApplication:    "adds an application, and replaces nothing",
	CreateFromRepository: "adds an application, and replaces nothing",
	ChangeConfiguration:  "keeps the releases made before, which can come back",
	Deploy:               "what it replaces can come back",
	RollBack:             "what it replaces can come back",
}

func TestTheRoutesAreThoseOfTheContractAndNoneIsRefused(t *testing.T) {
	t.Parallel()
	document := readContract(t)
	if len(table) == 0 {
		t.Fatal("the table is empty")
	}
	seen := map[Route]bool{}
	for _, to := range table {
		if seen[to] {
			t.Errorf("%s %s is there twice", to.method, to.path)
		}
		seen[to] = true
		found := document.operation(t, to)
		if !slices.ContainsFunc(found.Security, func(way map[string]any) bool { _, ok := way["apiToken"]; return ok }) {
			t.Errorf("%s %s refuses an API token", to.method, to.path)
		}
		if refusedPaths.MatchString(to.path) {
			t.Errorf("%s %s is not for an assistant", to.method, to.path)
		}
		if to.method == http.MethodGet {
			continue
		}
		if to.method != http.MethodPost || writes[to] == "" {
			t.Errorf("%s %s changes something, and nothing says why it may", to.method, to.path)
		}
		for _, content := range found.RequestBody.Content {
			schema := document.Components.Schemas[strings.TrimPrefix(content.Schema.Ref, "#/components/schemas/")]
			if len(schema) == 0 {
				t.Errorf("%s %s: its body has no schema", to.method, to.path)
			}
			if refusedFields.Match(schema) {
				t.Errorf("%s %s takes a secret or a confirmation", to.method, to.path)
			}
		}
	}
	for to := range writes {
		if !seen[to] {
			t.Errorf("%s %s is allowed and not in the table", to.method, to.path)
		}
	}
}

// The two rules above say nothing if they match nothing: these are requests that they refuse.
func TestTheRulesRefuseWhatTheyAreFor(t *testing.T) {
	t.Parallel()
	document := readContract(t)
	paths, bodies := 0, 0
	for path, methods := range document.Paths {
		if refusedPaths.MatchString(path) {
			paths++
		}
		for method := range methods {
			if method != "post" {
				continue
			}
			for _, content := range document.operation(t, Route{method: http.MethodPost, path: path}).RequestBody.Content {
				if refusedFields.Match(document.Components.Schemas[strings.TrimPrefix(content.Schema.Ref, "#/components/schemas/")]) {
					bodies++
				}
			}
		}
	}
	if paths < 20 || bodies < 10 {
		t.Fatalf("the rules refuse %d paths and %d bodies of the API", paths, bodies)
	}
	if !refusedFields.Match(document.Components.Schemas["SetSecretDto"]) {
		t.Error("the body that sets a secret is not refused")
	}
}

func TestCallRefusesAnythingButAnIdentifierInAPath(t *testing.T) {
	t.Parallel()
	const id = "0190f5a8-7b1c-7e2d-8f3a-0123456789a1"
	var reached []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = append(reached, r.Method+" "+r.URL.RequestURI()+" "+r.Header.Get("Shipkeep-Client"))
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	base, err := client.ParseURL(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	caller := New(client.New(base, secret.NewString("fixture"), client.MCP))
	for _, bad := range []string{
		"", "..", "../nodes", id + "/remove", id + "?x=1", strings.ToUpper(id), id + "\n", "%2e%2e", strings.Repeat("a", 5000),
	} {
		if err := caller.Call(t.Context(), Servers, Place{Organization: bad}, nil, nil, nil); err == nil {
			t.Errorf("%q was sent", bad)
		}
	}
	if err := caller.Call(t.Context(), Route{}, Place{}, nil, nil, nil); err == nil {
		t.Error("a request outside the table was sent")
	}
	if len(reached) != 0 {
		t.Fatalf("requests left: %q", reached)
	}
	if err := caller.Call(t.Context(), Servers, Place{Organization: id}, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if want := "GET /api/v1/organizations/" + id + "/nodes mcp"; len(reached) != 1 || reached[0] != want {
		t.Fatalf("requests: %q, want %q", reached, want)
	}
}
