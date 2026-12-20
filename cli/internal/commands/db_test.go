package commands

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	db1    = "0190f5a8-7b1c-7e2d-8f3a-0123456789e1"
	dbPath = base + "/databases/" + db1
)

func aDatabase(state string, failure *string) map[string]any {
	return map[string]any{
		"id": db1, "name": "orders-db", "engine": "postgresql", "major": "18",
		"image": "postgres:18.7-trixie@sha256:abc", "cpuMillis": 1500,
		"memoryBytes": 1 << 30, "diskBytes": 10 << 30,
		"state": state, "failure": failure,
		"address": "orders-db.production.shop.internal", "port": 5432,
		"server": map[string]any{"id": node1, "name": "edge-1"},
		"volume": map[string]any{"usedBytes": 4 << 30},
	}
}

func dbArgs(command string, extra ...string) []string {
	args := append([]string{"db"}, strings.Fields(command)...)
	return append(append(args, targetArgs()...), extra...)
}

// dbServer answers the list, then each state in turn when the database is read.
func dbServer(t *testing.T, states []map[string]any) *harness {
	t.Helper()
	reads := 0
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == base+"/databases":
			answer(w, http.StatusOK, map[string]any{"items": []any{aDatabase("running", nil)}})
		case r.Method == http.MethodGet && r.URL.Path == dbPath:
			answer(w, http.StatusOK, states[min(reads, len(states)-1)])
			reads++
		case r.Method == http.MethodPost:
			status := http.StatusOK
			if r.URL.Path == base+"/databases" {
				status = http.StatusCreated
			}
			answer(w, status, aDatabase(map[string]string{
				base + "/databases": "creating", dbPath + "/start": "starting",
				dbPath + "/stop": "stopping", dbPath + "/restart": "restarting",
			}[r.URL.Path], nil))
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	h.app.PollEvery = time.Millisecond
	return h
}

func TestDatabasesAreListedAndShown(t *testing.T) {
	t.Parallel()
	h := dbServer(t, nil)
	if code := h.run(dbArgs("list")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	lines := strings.Split(strings.TrimSpace(h.out.String()), "\n")
	if len(lines) != 2 || strings.Join(strings.Fields(lines[1]), " ") != "orders-db postgresql 18 running 4Gi of 10Gi edge-1" {
		t.Fatalf("list = %q", h.out.String())
	}

	h.out.Reset()
	if code := h.run(dbArgs("show orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	shown := h.out.String()
	for _, want := range []string{
		"postgresql 18", "running", "edge-1", "1500m", "1Gi", "4Gi of 10Gi",
		"postgresql://app:***@orders-db.production.shop.internal:5432/app",
		"databases:\n  - ref: orders-db\n    env: DATABASE_URL",
	} {
		if !strings.Contains(shown, want) {
			t.Fatalf("%q is missing from %q", want, shown)
		}
	}
}

func TestADatabaseIsCreatedWithTheSizesOfShipkeepYml(t *testing.T) {
	t.Parallel()
	h := dbServer(t, []map[string]any{aDatabase("creating", nil), aDatabase("running", nil)})
	code := h.run(dbArgs("create orders-db", "--version", "17", "--cpu", "500m", "--memory", "2Gi", "--disk", "20Gi", "--server", node1)...)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(h.bodies["POST "+base+"/databases"]), &sent); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"name": "orders-db", "engine": "postgresql", "major": "17", "serverId": node1,
		"cpuMillis": 500.0, "memoryBytes": float64(2 << 30), "diskBytes": float64(20 << 30),
	}
	for key, value := range want {
		if sent[key] != value {
			t.Fatalf("%s = %v, want %v", key, sent[key], value)
		}
	}
	if len(sent) != len(want) {
		t.Fatalf("sent = %v", sent)
	}
	if output := h.out.String(); !strings.Contains(output, "creating") || !strings.Contains(output, "running") {
		t.Fatalf("output = %q", output)
	}
}

func TestACreationLeavesTheDefaultsToTheControlPlane(t *testing.T) {
	t.Parallel()
	h := dbServer(t, nil)
	if code := h.run(dbArgs("create orders-db", "--no-wait")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if body := h.bodies["POST "+base+"/databases"]; body != `{"engine":"postgresql","name":"orders-db"}` {
		t.Fatalf("body = %s", body)
	}
}

func TestDatabaseOperationsAreFollowedToTheirEnd(t *testing.T) {
	t.Parallel()
	for operation, states := range map[string][2]string{
		"start":   {"starting", "running"},
		"stop":    {"stopping", "stopped"},
		"restart": {"restarting", "running"},
	} {
		// A state this version does not know is not an end.
		h := dbServer(t, []map[string]any{
			aDatabase(states[0], nil), aDatabase("moving", nil), aDatabase(states[1], nil),
		})
		if code := h.run(dbArgs(operation + " orders-db")...); code != 0 {
			t.Fatalf("%s: exit %d: %s", operation, code, h.err.String())
		}
		want := "Database orders-db: " + states[0] + "\nDatabase orders-db: moving\nDatabase orders-db: " + states[1] + "\n"
		if h.out.String() != want {
			t.Fatalf("%s printed %q", operation, h.out.String())
		}
	}
}

func TestAFailedOperationSaysWhy(t *testing.T) {
	t.Parallel()
	failure := "The container was not started: no space left on the server.\x1b[2J"
	h := dbServer(t, []map[string]any{aDatabase("failed", &failure)})
	if code := h.run(dbArgs("start orders-db")...); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if text := h.err.String(); !strings.Contains(text, "no space left on the server") || strings.ContainsRune(text, 0x1b) {
		t.Fatalf("stderr = %q", text)
	}
}

func TestDatabaseCommandsRefuseBadInputBeforeAnyRequest(t *testing.T) {
	t.Parallel()
	for name, args := range map[string][]string{
		"path in the name":   dbArgs("show ../applications"),
		"encoded slash":      dbArgs("start orders%2fdb"),
		"uppercase name":     dbArgs("create Orders"),
		"memory of nothing":  dbArgs("create orders-db", "--memory", "0Gi"),
		"memory of a word":   dbArgs("create orders-db", "--memory", "lots"),
		"a fraction of byte": dbArgs("create orders-db", "--disk", "0.5"),
		"negative CPU":       dbArgs("create orders-db", "--cpu", "-1"),
		"endless CPU":        dbArgs("create orders-db", "--cpu", strings.Repeat("9", 400)),
		"server name":        dbArgs("create orders-db", "--server", "edge-1/../.."),
		"version of a path":  dbArgs("create orders-db", "--version", "../18"),
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 1 {
			t.Errorf("%s: exit %d: %s", name, code, h.err.String())
		}
		if len(h.requests) != 0 {
			t.Errorf("%s: sent %v", name, h.requests)
		}
	}
	for name, args := range map[string][]string{
		"no command": {"db"}, "unknown command": {"db", "drop"}, "no name": {"db", "stop"},
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 2 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v", name, code, h.requests)
		}
	}
}

func TestAnUnknownDatabaseAndARefusalAreErrors(t *testing.T) {
	t.Parallel()
	h := dbServer(t, nil)
	if code := h.run(dbArgs("stop missing-db")...); code != 1 || !strings.Contains(h.err.String(), `no database is named "missing-db"`) {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	refusing := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusConflict, map[string]any{
			"code": "database_not_placed", "detail": "No server can run this database: edge-1 does not have enough free memory.",
		})
	})
	if code := refusing.run(dbArgs("create orders-db")...); code != 1 || !strings.Contains(refusing.err.String(), "edge-1 does not have enough free memory") {
		t.Fatalf("exit %d: %s", code, refusing.err.String())
	}
}
