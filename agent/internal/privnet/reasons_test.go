package privnet

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// controlPlaneReasons is the control plane's list of the agent's unready texts: it records any
// other text as a placeholder, so that a node writes nothing of its choosing into the audit log.
var controlPlaneReasons = filepath.Join("..", "..", "..", "apps", "api", "src", "modules", "fleet", "domain", "private-network.ts")

// The control plane must know every reason capable() gives, as Unready sends it. This runs in
// the Go job, on every pull request, so an agent change that adds a reason fails here.
func TestTheControlPlaneKnowsEveryUnreadyReason(t *testing.T) {
	known := map[string]error{
		"errFirewallNotSet": errFirewallNotSet,
		"errPoolOverlaps":   errPoolOverlaps,
		"errNoBindService":  errNoBindService,
		"errNoAcceptMark":   errNoAcceptMark,
	}
	file, err := parser.ParseFile(token.NewFileSet(), "network.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var returned []string
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "capable" || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(node ast.Node) bool {
			if ret, ok := node.(*ast.ReturnStmt); ok && len(ret.Results) == 1 {
				if ident, ok := ret.Results[0].(*ast.Ident); ok && ident.Name != "nil" {
					returned = append(returned, ident.Name)
				}
			}
			return true
		})
	}
	if len(returned) < 4 {
		t.Fatalf("capable returns %v: the test no longer reads it", returned)
	}
	source, err := os.ReadFile(controlPlaneReasons)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range returned {
		reason, ok := known[name]
		if !ok {
			t.Fatalf("capable returns %s: add it here and to AGENT_UNREADY_REASONS in %s", name, controlPlaneReasons)
		}
		if !mentions(string(source), reason.Error()) {
			t.Errorf("AGENT_UNREADY_REASONS in %s lacks %q", controlPlaneReasons, reason.Error())
		}
	}
}

// mentions reports whether TypeScript source holds text as a string literal, in either quotes.
func mentions(source, text string) bool {
	return strings.Contains(source, "'"+text+"'") || strings.Contains(source, strconv.Quote(text))
}
