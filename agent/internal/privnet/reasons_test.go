package privnet

import (
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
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
			ret, ok := node.(*ast.ReturnStmt)
			if !ok {
				return true
			}
			// Every reason is one of the package's fixed errors, returned as it is: a wrapped or
			// built error would reach the control plane as a text it does not know.
			if len(ret.Results) != 1 {
				t.Fatal("capable has a return without exactly one result")
			}
			ident, ok := ret.Results[0].(*ast.Ident)
			if !ok {
				t.Fatalf("capable returns %s: return one of the fixed errors as it is", types.ExprString(ret.Results[0]))
			}
			if ident.Name != "nil" {
				returned = append(returned, ident.Name)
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

// mentions reports whether the AGENT_UNREADY_REASONS list of TypeScript source holds text as a
// string literal, in either quotes. Only the list counts, not a comment or another constant.
func mentions(source, text string) bool {
	list := reasonList(source)
	return strings.Contains(list, "'"+text+"'") || strings.Contains(list, strconv.Quote(text))
}

// reasonList is the entries of the AGENT_UNREADY_REASONS list, one per line: the lines of the
// array that start with a quote, so that an entry commented out does not count. Empty when the
// file has no such list.
func reasonList(source string) string {
	start := strings.Index(source, "export const AGENT_UNREADY_REASONS")
	if start < 0 {
		return ""
	}
	end := strings.Index(source[start:], "]);")
	if end < 0 {
		return ""
	}
	var entries []string
	for _, line := range strings.Split(source[start:start+end], "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "'") || strings.HasPrefix(line, `"`) {
			entries = append(entries, line)
		}
	}
	return strings.Join(entries, "\n")
}
