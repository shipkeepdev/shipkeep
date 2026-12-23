package mcpserver

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

const image = "version: 1\nname: shop\nbuild:\n  type: image\n  image: nginx:1.27\nrun:\n  port: 80\n"

// The list of tools is closed: the ADR says each one, and this keeps the two the same.
func TestTheToolsAreThoseOfTheRecord(t *testing.T) {
	t.Parallel()
	record, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "adr", "0040-mcp-server-in-the-cli.md"))
	if err != nil {
		t.Fatal(err)
	}
	rows := regexp.MustCompile("(?m)^\\| `([a-z_]+)` ").FindAllStringSubmatch(string(record), -1)
	written, known := make([]string, 0, len(rows)), make([]string, 0, len(tools))
	for _, row := range rows {
		written = append(written, row[1])
	}
	for _, one := range tools {
		known = append(known, one.name)
	}
	if !slices.Equal(written, known) {
		t.Fatalf("ADR 0040 lists %q, and the server %q", written, known)
	}
}

func sentTo(t *testing.T, p *panel, request string) map[string]any {
	t.Helper()
	p.turn.Lock()
	defer p.turn.Unlock()
	var sent map[string]any
	if body := p.bodies[request]; body != "" {
		if err := json.Unmarshal([]byte(body), &sent); err != nil {
			t.Fatalf("%s: %q", request, body)
		}
	}
	return sent
}

func madeShop(config map[string]any) map[string]any {
	return map[string]any{"id": shop, "name": "shop", "source": "image", "config": config, "configSha": strings.Repeat("b", 64)}
}

func TestAnApplicationIsCreatedFromAnImage(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	p.answers["POST "+inStaging+"/applications"] = madeShop(map[string]any{"name": "shop", "secrets": []string{"MAIL_KEY"}})
	session := assistant(t, p, Options{})
	text := answered(t, session, "create_application", map[string]any{"config": image})[0]
	holds(t, text, `"id":"`+shop+`"`, `"secretsMissing":["MAIL_KEY"]`, "shipkeep secrets set NAME", "gives the secrets that are missing first")
	config, _ := sentTo(t, p, "POST "+inStaging+"/applications")["config"].(map[string]any)
	if config["name"] != "shop" {
		t.Errorf("sent %v", config)
	}
	if p.asked("POST " + inShop + "/deployments") {
		t.Error("it was deployed too")
	}
	sent := len(p.requests)
	for name, bad := range map[string]map[string]any{
		"nothing": {}, "both": {"config": image, "repository": "example/shop"},
		"an invalid file": {"config": "version: 1\nname: Shop!\n"}, "not a file": {"config": "{"},
	} {
		if texts, failed := call(t, session, "create_application", bad); !failed {
			t.Errorf("%s: %q", name, texts)
		}
	}
	if len(p.requests) != sent {
		t.Errorf("a wrong call reached the control plane: %q", p.requests[sent:])
	}
}

func TestAnApplicationIsCreatedFromARepository(t *testing.T) {
	t.Parallel()
	p := proposalPanel()
	path := "POST " + inStaging + "/applications/github"
	p.answers[path] = madeShop(map[string]any{"name": "shop"})
	session := assistant(t, p, Options{})
	holds(t, answered(t, session, "create_application", map[string]any{"repository": "example/shop"})[0], "deploy does it", "/applications/"+shop)
	sent := sentTo(t, p, path)
	if len(sent) != 3 || sent["installationId"] != 7.0 || sent["repositoryId"] != 42.0 || sent["branch"] != "main" {
		t.Errorf("sent %v", sent)
	}
	answered(t, session, "create_application", map[string]any{"repository": "example/shop", "branch": "next", "config_path": "web/shipkeep.yml"})
	if sent := sentTo(t, p, path); sent["branch"] != "next" || sent["configPath"] != "web/shipkeep.yml" {
		t.Errorf("sent %v", sent)
	}
	// Without organization.read, the token has no list of repositories.
	texts, failed := call(t, assistant(t, shopPanel(), Options{}), "create_application", map[string]any{"repository": "example/shop"})
	if !failed || !strings.Contains(texts[0], "organization.read") {
		t.Errorf("answer: %q", texts)
	}
}

func TestAConfigurationIsReplacedOnlyWhenItIsTheOneThatWasRead(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	path := "POST " + inShop + "/config"
	p.answers[path] = []any{
		madeShop(map[string]any{"name": "shop"}),
		problem{http.StatusConflict, map[string]any{"code": "application_config_changed", "detail": "It changed since."}},
	}
	session := assistant(t, p, Options{})
	change := map[string]any{"application": "shop", "config": image, "configuration_sha": strings.Repeat("a", 64)}
	holds(t, answered(t, session, "change_configuration", change)[0], strings.Repeat("b", 64), "next deployment")
	if sent := sentTo(t, p, path); sent["expectedConfigSha"] != strings.Repeat("a", 64) {
		t.Errorf("sent %v", sent)
	}
	if texts, failed := call(t, session, "change_configuration", change); !failed || !strings.Contains(texts[0], "application_config_changed") {
		t.Errorf("answer: %q", texts)
	}
	// The protocol refuses a call without the configuration that it replaces.
	if texts, failed := call(t, session, "change_configuration", map[string]any{"application": "shop", "config": image}); !failed {
		t.Errorf("answer: %q", texts)
	}

	git := shopPanel()
	one := madeShop(map[string]any{"name": "shop"})
	one["source"] = "git"
	git.answers["GET "+inStaging+"/applications"] = map[string]any{"items": []any{one}}
	texts, failed := call(t, assistant(t, git, Options{}), "change_configuration", change)
	if !failed || !strings.Contains(texts[0], "from its repository") || git.asked("POST") {
		t.Errorf("answer: %q", texts)
	}
}

func TestItDeploysAndReturnsToAnEarlierRelease(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	queued := map[string]any{"deployment": map[string]any{"id": second, "state": "queued", "trigger": "manual", "startedAt": "2026-12-23T10:00:00.000Z"}}
	p.answers["POST "+inShop+"/deployments"] = queued
	for _, id := range []string{first, second} {
		p.answers["POST "+inShop+"/deployments/"+id+"/rollback"] = queued
	}
	p.answers["GET "+inShop+"/deployments"] = map[string]any{"items": []any{
		map[string]any{"id": stranger, "state": "failed", "releaseId": "c"},
		map[string]any{"id": shop, "state": "succeeded", "releaseId": "b"},
		map[string]any{"id": org, "state": "succeeded", "releaseId": "b"},
		map[string]any{"id": proj, "state": "cancelled", "releaseId": "a"},
		// Left for a reason, and one that ran no version of its own: never chosen without being named.
		map[string]any{"id": live, "state": "rolled_back", "releaseId": "a"},
		map[string]any{"id": staging, "state": "succeeded", "releaseId": "a", "stop": true},
		map[string]any{"id": first, "state": "succeeded", "releaseId": "a"},
	}}
	session := assistant(t, p, Options{})
	holds(t, answered(t, session, "deploy", map[string]any{"application": "shop"})[0], second, `"state":"queued"`, "follow_deployment")

	answered(t, session, "roll_back", map[string]any{"application": "shop"})
	if !p.asked("POST " + inShop + "/deployments/" + first + "/rollback") {
		t.Errorf("requests: %q", p.requests)
	}
	answered(t, session, "roll_back", map[string]any{"application": "shop", "deployment": second})
	if !p.asked("POST " + inShop + "/deployments/" + second + "/rollback") {
		t.Errorf("requests: %q", p.requests)
	}
	if texts, failed := call(t, session, "roll_back", map[string]any{"application": "shop", "deployment": "../" + first}); !failed {
		t.Errorf("answer: %q", texts)
	}
	good := map[string]any{"id": first, "state": "succeeded", "releaseId": "a"}
	for want, listed := range map[string][]any{
		"no earlier good": {good},
		// A second return would otherwise go back to what the first one left, or change nothing.
		"already a return": {map[string]any{"id": second, "state": "succeeded", "releaseId": "c", "trigger": "rollback"}, good},
	} {
		p.answers["GET "+inShop+"/deployments"] = map[string]any{"items": listed}
		if texts, failed := call(t, session, "roll_back", map[string]any{"application": "shop"}); !failed || !strings.Contains(texts[0], want) {
			t.Errorf("answer: %q, want %q", texts, want)
		}
	}
}

func TestADeletionIsLeftToAPerson(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	config := map[string]any{
		"name": "shop", "volumes": []any{map[string]any{"name": "uploads"}}, "databases": []any{map[string]any{"ref": "shop-db", "env": "DATABASE_URL"}},
	}
	p.answers["GET "+inStaging+"/applications"] = map[string]any{"items": []any{madeShop(config)}}
	p.answers["GET "+inStaging+"/databases"] = map[string]any{"items": []any{
		map[string]any{"id": first, "name": "shop-db", "backup": map[string]any{"lastSucceededAt": nil}},
		map[string]any{"id": second, "name": "other-db", "backup": map[string]any{"lastSucceededAt": "2026-12-22T03:00:00.000Z"}},
	}}
	// It only reads, so a server that changes nothing offers it too.
	session := assistant(t, p, Options{ReadOnly: true})
	holds(t, answered(t, session, "request_deletion", map[string]any{"kind": "application", "name": "shop"})[0],
		"Nothing was deleted", "/applications/"+shop+"?tab=config&section=danger", `"volumesKept":["uploads"]`)
	holds(t, answered(t, session, "request_deletion", map[string]any{"kind": "database", "name": "shop-db"})[0],
		"Nothing was deleted", "/databases/"+first+"?section=danger", `"usedBy":["shop"]`, `"lastGoodBackup":null`)
	if text := answered(t, session, "request_deletion", map[string]any{"kind": "database", "name": "other-db"})[0]; strings.Contains(text, "usedBy") {
		t.Errorf("answer: %s", text)
	}
	for _, bad := range []map[string]any{
		{"kind": "environment", "name": "staging"}, {"kind": "application", "name": "nope"}, {"kind": "database", "name": "nope"}, {"kind": "application"},
	} {
		if texts, failed := call(t, session, "request_deletion", bad); !failed {
			t.Errorf("%v: %q", bad, texts)
		}
	}
	for _, request := range p.requests {
		if !strings.HasPrefix(request, "GET ") {
			t.Errorf("it sent %s", request)
		}
	}
}
