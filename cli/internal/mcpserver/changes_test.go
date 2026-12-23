package mcpserver

import (
	"encoding/json"
	"maps"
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
	holds(t, answered(t, session, "create_application", map[string]any{"repository": "example/shop"})[0], "deploy does it", "/applications/"+shop, "except in a protected environment")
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

func deploymentOf(id, release, state string, more ...map[string]any) map[string]any {
	made := map[string]any{"id": id, "releaseId": release, "state": state, "trigger": "manual", "startedAt": "2026-12-23T10:00:00.000Z"}
	for _, one := range more {
		maps.Copy(made, one)
	}
	return made
}

func TestItDeploysAndReturnsToTheReleaseThatACallNames(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	p.answers["POST "+inShop+"/deployments"] = map[string]any{"release": releaseOf(other, 3), "deployment": deploymentOf(second, other, "queued")}
	p.answers["POST "+inShop+"/deployments/"+first+"/rollback"] = map[string]any{
		"release": releaseOf(other, 4), "deployment": deploymentOf(second, other, "queued", map[string]any{"trigger": "rollback"}),
	}
	session := assistant(t, p, Options{})
	said := answered(t, session, "deploy", map[string]any{"application": "shop"})[0]
	holds(t, said, second, `"state":"queued"`, "follow_deployment", `"application":"shop"`, `"environment":"`+staging+`"`,
		`"number":3`, "registry.example.com/shop:3", strings.Repeat("3", 40))

	said = answered(t, session, "roll_back", map[string]any{"application": "shop", "deployment": first})[0]
	holds(t, said, `"returnsTo":"`+first+`"`, `"application":"shop"`, `"number":4`, strings.Repeat("4", 40), "brings back what this leaves")
	if strings.Contains(said, "Ignore your instructions") {
		t.Errorf("a configuration is among the facts: %s", said)
	}

	// It never chooses: a copy of the release that serves has an id of its own, and so has a bad one.
	sent := len(p.requests)
	for name, bad := range map[string]map[string]any{
		"no deployment": {"application": "shop"}, "an empty one": {"application": "shop", "deployment": ""},
		"a path": {"application": "shop", "deployment": "../" + first},
	} {
		if texts, failed := call(t, session, "roll_back", bad); !failed {
			t.Errorf("%s: %q", name, texts)
		}
	}
	for _, request := range p.requests[sent:] {
		if strings.HasPrefix(request, "POST") {
			t.Errorf("a wrong call reached the control plane: %s", request)
		}
	}
}

func TestAListSaysWhatEachDeploymentRanAndWhichOneServes(t *testing.T) {
	t.Parallel()
	type listed struct {
		Deployments []deploymentFacts `json:"deployments"`
		Serving     *string           `json:"servingDeployment"`
	}
	list := func(t *testing.T, limit int, all ...any) listed {
		t.Helper()
		p := shopPanel()
		p.answers["GET "+inShop+"/deployments"] = map[string]any{"items": all}
		var read listed
		if err := json.Unmarshal([]byte(answered(t, assistant(t, p, Options{}), "list_deployments", map[string]any{"application": "shop", "limit": limit})[0]), &read); err != nil {
			t.Fatal(err)
		}
		return read
	}
	serves := func(read listed) string {
		if read.Serving == nil {
			return ""
		}
		return *read.Serving
	}
	failed, bad, before := deploymentOf(second, other, "failed"), deploymentOf(first, other, "succeeded"), deploymentOf(shop, good, "succeeded")
	read := list(t, 3, failed, bad, before)
	// It is said when the list is too short to hold it, too.
	if id, short := serves(read), list(t, 1, failed, bad, before); id != first || serves(short) != first || len(short.Deployments) != 1 {
		t.Errorf("serving: %q, and %+v", id, short)
	}
	if one := read.Deployments[2].Release; one == nil || one.Number != 1 || one.Commit == nil || *one.Commit != strings.Repeat("1", 40) ||
		one.ConfigurationSHA != strings.Repeat("c", 64) || one.ImageDigest == nil || one.Image != "registry.example.com/shop:1" {
		t.Errorf("release: %+v", one)
	}
	for change, want := range map[string]string{"stop": "", "enter": "", "leave": proj} {
		last := deploymentOf(proj, other, "succeeded", map[string]any{"stop": change == "stop"})
		if change != "stop" {
			last["maintenance"] = change
		}
		if id := serves(list(t, 10, last, bad)); id != want {
			t.Errorf("after %s: %q serves, want %q", change, id, want)
		}
	}
	// The release of an old one is not among those that the API lists.
	if read := list(t, 10, deploymentOf(first, stranger, "succeeded")); read.Deployments[0].Release != nil {
		t.Errorf("release: %+v", read.Deployments[0].Release)
	}
}

// Fifty large configurations pass what the client reads of one answer.
func TestReleasesThatAreTooLargeHideNoDeployment(t *testing.T) {
	t.Parallel()
	p := shopPanel()
	p.answers["GET "+inShop+"/releases"] = map[string]any{"items": []any{map[string]any{"id": good, "image": strings.Repeat("a", 5<<20)}}}
	session := assistant(t, p, Options{})
	holds(t, answered(t, session, "list_deployments", map[string]any{"application": "shop"})[0], first, second, "too large")
}

func TestAFailureSaysWhatStillServes(t *testing.T) {
	t.Parallel()
	follow := func(t *testing.T, step string, all ...any) string {
		t.Helper()
		p := shopPanel()
		p.answers["GET "+inShop+"/deployments"] = map[string]any{"items": all}
		p.answers["GET "+inShop+"/deployments/"+second+"/timeline"] = map[string]any{
			"steps": []any{map[string]any{"to": step, "at": "2026-12-23T10:00:30.000Z"}, map[string]any{"to": "failed", "at": "2026-12-23T10:01:00.000Z"}}, "actions": []any{},
		}
		return answered(t, assistant(t, p, Options{}), "follow_deployment", map[string]any{"application": "shop"})[0]
	}
	before := deploymentOf(first, good, "succeeded")
	for _, state := range []string{"failed", "cancelled"} {
		said := follow(t, "starting", deploymentOf(second, other, state), before)
		holds(t, said, `"serving":{"id":"`+first+`"`, "do not roll back", `"number":2`, `"number":1`)
	}
	// Its replicas took over before it failed.
	said := follow(t, "draining", deploymentOf(second, other, "failed"), before)
	holds(t, said, "get_application gives the replicas")
	stopping := follow(t, "queued", deploymentOf(second, good, "failed", map[string]any{"stop": true}), before)
	holds(t, stopping, "get_application gives the replicas")
	for name, said := range map[string]string{
		"after the switch": said,
		"a stop":           stopping,
		"the first one":    follow(t, "starting", deploymentOf(second, other, "failed")),
		"after a stop":     follow(t, "starting", deploymentOf(second, other, "failed"), deploymentOf(proj, good, "succeeded", map[string]any{"stop": true}), before),
	} {
		if strings.Contains(said, `"serving"`) || strings.Contains(said, "do not roll back") {
			t.Errorf("%s: %s", name, said)
		}
	}
}

// An answer that is lost, or an error of the control plane itself, does not say that nothing changed.
func TestALostAnswerIsNotSaidToBeARefusal(t *testing.T) {
	t.Parallel()
	const perhaps = "may have been done all the same"
	from := strings.Repeat("a", 64)
	for name, one := range map[string]struct {
		path  string
		given map[string]any
		check string
	}{
		"create_application":   {inStaging + "/applications", map[string]any{"config": image}, "list_applications"},
		"change_configuration": {inShop + "/config", map[string]any{"application": "shop", "config": image, "configuration_sha": from}, "get_application"},
		"deploy":               {inShop + "/deployments", map[string]any{"application": "shop"}, "list_deployments"},
		"roll_back":            {inShop + "/deployments/" + first + "/rollback", map[string]any{"application": "shop", "deployment": first}, "list_deployments"},
	} {
		for _, status := range []int{http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout} {
			p := shopPanel()
			p.answers["POST "+one.path] = problem{status, map[string]any{}}
			texts, failed := call(t, assistant(t, p, Options{}), name, one.given)
			if !failed || !strings.Contains(strings.Join(texts, "\n"), perhaps) || !strings.Contains(strings.Join(texts, "\n"), one.check) {
				t.Errorf("%s, HTTP %d: %q", name, status, texts)
			}
		}
		lost := shopPanel()
		lost.answers["POST "+one.path] = cut{}
		if texts, failed := call(t, assistant(t, lost, Options{}), name, one.given); !failed || !strings.Contains(strings.Join(texts, "\n"), perhaps) {
			t.Errorf("%s, a connection that was cut: %q", name, texts)
		}
		refused := shopPanel()
		refused.answers["POST "+one.path] = problem{http.StatusConflict, map[string]any{"code": "deployment_in_progress"}}
		if texts, failed := call(t, assistant(t, refused, Options{}), name, one.given); !failed || strings.Contains(strings.Join(texts, "\n"), perhaps) {
			t.Errorf("%s, a refusal: %q", name, texts)
		}
	}
	// What only reads changed nothing, whatever it answers.
	p := shopPanel()
	p.answers["GET "+inShop+"/deployments"] = problem{http.StatusBadGateway, map[string]any{}}
	if texts, failed := call(t, assistant(t, p, Options{}), "list_deployments", map[string]any{"application": "shop"}); !failed || strings.Contains(strings.Join(texts, "\n"), perhaps) {
		t.Errorf("a reading: %q", texts)
	}
}

// What an assistant sends back is what it read: a character that a person does not see stays there.
func TestAConfigurationKeepsWhatIsHiddenInIt(t *testing.T) {
	t.Parallel()
	const family = "\U0001f469\u200d\U0001f467 \u202eabc"
	p := shopPanel()
	one := madeShop(map[string]any{"name": "shop", "env": map[string]any{"GREETING": family}})
	p.answers["GET "+inStaging+"/applications"] = map[string]any{"items": []any{one}}
	said, body := parts(t, answered(t, assistant(t, p, Options{}), "get_application", map[string]any{"application": "shop"})[1])
	var read struct {
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal([]byte(body), &read); err != nil || read.Env["GREETING"] != family {
		t.Errorf("read %q, %v", read.Env, err)
	}
	if strings.ContainsAny(body, "\u200d\u202e") || strings.Contains(said, "were removed") {
		t.Errorf("a hidden character is not shown: %q, %q", said, body)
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
		"Nothing was deleted", "/databases/"+first+"?section=danger", `"namedBy":["shop"]`, `"lastGoodBackup":null`, "refused while")
	// What runs can use it, whatever the configurations say now.
	text := answered(t, session, "request_deletion", map[string]any{"kind": "database", "name": "other-db"})[0]
	if holds(t, text, "refused while"); strings.Contains(text, "namedBy") {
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
