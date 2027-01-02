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
		"backup": map[string]any{"lastSucceededAt": "2026-12-19T02:01:00Z", "level": "unscheduled", "schedule": nil},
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
				dbPath + "/update": "updating", dbPath + "/resize": "resizing", dbPath + "/rotate-password": "rotating",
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
	if len(lines) != 2 || strings.Join(strings.Fields(lines[1]), " ") != "orders-db postgresql 18 running 4Gi of 10Gi edge-1 2026-12-19 02:01 UTC" {
		t.Fatalf("list = %q", h.out.String())
	}

	h.out.Reset()
	if code := h.run(dbArgs("show orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	shown := h.out.String()
	for _, want := range []string{
		"postgresql 18", "running", "edge-1", "1500m", "1Gi", "4Gi of 10Gi", "2026-12-19 02:01 UTC", "none",
		"postgresql://app:***@orders-db.production.shop.internal:5432/app",
		"databases:\n  - ref: orders-db\n    env: DATABASE_URL",
	} {
		if !strings.Contains(shown, want) {
			t.Fatalf("%q is missing from %q", want, shown)
		}
	}
}

func TestDatabaseListDistinguishesUnmeasuredDiskUsageFromZero(t *testing.T) {
	t.Parallel()
	unmeasured := aDatabase("running", nil)
	unmeasured["name"] = "unmeasured-db"
	unmeasured["volume"] = map[string]any{}

	empty := aDatabase("running", nil)
	empty["name"] = "empty-db"
	empty["volume"] = map[string]any{"usedBytes": 0}

	measured := aDatabase("running", nil)
	measured["name"] = "measured-db"
	measured["volume"] = map[string]any{"usedBytes": 4 << 30}

	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != base+"/databases" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			return
		}
		answer(w, http.StatusOK, map[string]any{"items": []any{unmeasured, empty, measured}})
	})
	if code := h.run(dbArgs("list")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if len(h.requests) != 1 || h.requests[0] != "GET "+base+"/databases" {
		t.Fatalf("requests = %v", h.requests)
	}
	lines := strings.Split(strings.TrimSpace(h.out.String()), "\n")
	want := []string{
		"unmeasured-db postgresql 18 running - of 10Gi edge-1 2026-12-19 02:01 UTC",
		"empty-db postgresql 18 running 0Mi of 10Gi edge-1 2026-12-19 02:01 UTC",
		"measured-db postgresql 18 running 4Gi of 10Gi edge-1 2026-12-19 02:01 UTC",
	}
	if len(lines) != 1+len(want) {
		t.Fatalf("list = %q", h.out.String())
	}
	for i, expected := range want {
		if got := strings.Join(strings.Fields(lines[i+1]), " "); got != expected {
			t.Fatalf("row %d = %q, want %q", i+1, got, expected)
		}
	}
}

func TestEnginesAreTheOnesTheControlPlaneOffers(t *testing.T) {
	t.Parallel()
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != base+"/database-engines" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		answer(w, http.StatusOK, map[string]any{"items": []any{
			map[string]any{"id": "mysql", "name": "MySQL", "license": "GPL-2.0", "minMemoryBytes": 512 << 20, "minDiskBytes": 1 << 30, "versions": []any{map[string]any{"major": "9.7"}, map[string]any{"major": "8.4"}}},
			map[string]any{"id": "redis", "name": "Redis", "license": "AGPL-3.0", "minMemoryBytes": 512 << 20, "minDiskBytes": 1 << 30, "dataMemoryPercent": 33, "versions": []any{map[string]any{"major": "8.2"}}},
			map[string]any{"id": "later\x1b[31m", "license": "MIT", "minMemoryBytes": 256 << 20, "versions": []any{}},
			map[string]any{"id": "newer", "license": "MIT", "minMemoryBytes": 256 << 20},
		}})
	})
	if code := h.run(dbArgs("engines")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	lines := strings.Split(strings.TrimSpace(h.out.String()), "\n")
	if len(lines) != 5 || strings.Join(strings.Fields(lines[1]), " ") != "mysql 9.7, 8.4 512Mi 1Gi - GPL-2.0" ||
		strings.Join(strings.Fields(lines[2]), " ") != "redis 8.2 512Mi 1Gi 33 % of it AGPL-3.0" ||
		strings.Join(strings.Fields(lines[3]), " ") != "later[31m - 256Mi 0Mi - MIT" ||
		strings.Join(strings.Fields(lines[4]), " ") != "newer - 256Mi 0Mi - MIT" || strings.Contains(lines[3], "\x1b") {
		t.Fatalf("engines = %q", h.out.String())
	}
}

func TestADatabaseOfAnotherEngine(t *testing.T) {
	t.Parallel()
	h := dbServer(t, nil)
	if code := h.run(dbArgs("create shop-db", "--engine", "mariadb", "--version", "11.8", "--no-wait")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if body := h.bodies["POST "+base+"/databases"]; body != `{"engine":"mariadb","major":"11.8","name":"shop-db"}` {
		t.Fatalf("body = %s", body)
	}
	for _, refused := range [][]string{{"--engine", "my sql"}, {"--engine", ""}, {"--engine", "../x"}, {"--engine", "mysql", "--version", "8.4.13"}, {"--version", "8."}} {
		if code := h.run(dbArgs("create shop-db", refused...)...); code == 0 {
			t.Errorf("%v was sent", refused)
		}
	}
	// Each is reached with the scheme its drivers read, from the variable applications usually name.
	for engine, want := range map[string]string{
		"mysql": "mysql/app DATABASE_URL", "mariadb": "mysql/app DATABASE_URL",
		"postgresql": "postgresql/app DATABASE_URL", "redis": "redis/0 REDIS_URL",
		"mongodb": "mongodb/app?directConnection=true MONGODB_URI",
	} {
		one := &database{Engine: engine}
		if got := one.scheme() + "/" + one.database() + " " + one.variable(); got != want {
			t.Errorf("%s: %s", engine, got)
		}
	}
	data := int64(177 << 20)
	for want, one := range map[string]*database{
		"1Gi": {MemoryBytes: 1 << 30},
		"512Mi, 177Mi of it for data: once that is full, it refuses writes and still reads": {MemoryBytes: 512 << 20, DataMemoryBytes: &data},
	} {
		if got := one.memory(); got != want {
			t.Errorf("memory = %q, want %q", got, want)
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

// Somebody else stopped it after the start failed, before the next look: the failure went with that.
func TestAnOperationThatAnotherOneReplacedIsNoSuccess(t *testing.T) {
	t.Parallel()
	for operation, states := range map[string][2]string{"start": {"starting", "stopped"}, "restart": {"restarting", "stopped"}, "stop": {"stopping", "running"}} {
		h := dbServer(t, []map[string]any{aDatabase(states[0], nil), aDatabase(states[1], nil)})
		if code := h.run(dbArgs(operation + " orders-db")...); code != 1 || !strings.Contains(h.err.String(), "database orders-db is "+states[1]+": another operation came after this one") {
			t.Errorf("%s: exit %d, %q", operation, code, h.err.String())
		}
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
		"no size at all":     dbArgs("resize orders-db"),
		"size of a word":     dbArgs("resize orders-db", "--cpu", "2", "--disk", "20Gi; reboot"),
		"size of nothing":    dbArgs("resize orders-db", "--memory", "0"),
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

func TestAnUpdateSaysWhichVersionAndWhenItWasUndone(t *testing.T) {
	t.Parallel()
	with := func(state string, fields map[string]any) map[string]any {
		answered := aDatabase(state, nil)
		for key, value := range fields {
			answered[key] = value
		}
		return answered
	}
	h := dbServer(t, []map[string]any{aDatabase("updating", nil), aDatabase("running", nil)})
	if code := h.run(dbArgs("update orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if want := "Database orders-db: updating\nDatabase orders-db: running\n"; h.out.String() != want {
		t.Fatalf("printed %q", h.out.String())
	}

	undone := dbServer(t, []map[string]any{
		with("running", map[string]any{"updateFailure": "The container was not started.\x1b[2J"}),
	})
	if code := undone.run(dbArgs("update orders-db")...); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if text := undone.err.String(); !strings.Contains(text, "the update was undone, and the database runs its previous image: The container was not started.") ||
		strings.ContainsRune(text, 0x1b) {
		t.Fatalf("stderr = %q", text)
	}
	// What the last update left is no failure of another operation.
	restarted := dbServer(t, []map[string]any{
		with("running", map[string]any{"updateFailure": "The container was not started."}),
	})
	if code := restarted.run(dbArgs("restart orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, restarted.err.String())
	}
}

func TestADatabaseIsResizedWithWhatIsGivenAlone(t *testing.T) {
	t.Parallel()
	with := func(state string, fields map[string]any) map[string]any {
		answered := aDatabase(state, nil)
		for key, value := range fields {
			answered[key] = value
		}
		return answered
	}
	larger := map[string]any{"cpuMillis": 2000, "memoryBytes": 4 << 30}
	h := dbServer(t, []map[string]any{with("resizing", larger), with("running", larger)})
	if code := h.run(dbArgs("resize orders-db", "--cpu", "2", "--memory", "4Gi")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if body := h.bodies["POST "+dbPath+"/resize"]; body != `{"cpuMillis":2000,"memoryBytes":4294967296}` {
		t.Fatalf("body = %s", body)
	}
	want := "Database orders-db: resizing\nDatabase orders-db: running\nDatabase orders-db: 2000m of CPU, 4Gi of memory and 10Gi of disk\n"
	if h.out.String() != want {
		t.Fatalf("printed %q", h.out.String())
	}

	undone := dbServer(t, []map[string]any{
		with("running", map[string]any{"resizeFailure": "The container was not started.\x1b[2J"}),
	})
	if code := undone.run(dbArgs("resize orders-db", "--memory", "512Mi")...); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if text := undone.err.String(); !strings.Contains(text, "the resize was undone, and the database has its previous size: The container was not started.") ||
		strings.ContainsRune(text, 0x1b) {
		t.Fatalf("stderr = %q", text)
	}
}

// Nothing is under way then: neither the disk of one that runs nor the size of one that does not.
func TestAResizeThatStopsNothingIsNotFollowed(t *testing.T) {
	t.Parallel()
	failure := "The container was not started."
	for state, want := range map[string]string{
		"running": "Database orders-db: 1500m of CPU, 1Gi of memory and 10Gi of disk\n",
		"failed":  "Database orders-db: 1500m of CPU, 1Gi of memory and 10Gi of disk, from its next start on\n",
	} {
		h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == base+"/databases":
				answer(w, http.StatusOK, map[string]any{"items": []any{aDatabase(state, nil)}})
			case r.Method == http.MethodPost && r.URL.Path == dbPath+"/resize":
				answer(w, http.StatusOK, aDatabase(state, &failure))
			default:
				t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			}
		})
		if code := h.run(dbArgs("resize orders-db", "--disk", "10Gi")...); code != 0 || h.out.String() != want {
			t.Errorf("%s: exit %d, printed %q, %s", state, code, h.out.String(), h.err.String())
		}
	}
}

func TestAPasswordIsChangedAndNeverShown(t *testing.T) {
	t.Parallel()
	for flag, body := range map[string]string{"": `{"immediately":false}`, "--immediately": `{"immediately":true}`} {
		h := dbServer(t, []map[string]any{aDatabase("rotating", nil), aDatabase("running", nil)})
		args := dbArgs("rotate-password orders-db")
		if flag != "" {
			args = append(args, flag)
		}
		if code := h.run(args...); code != 0 {
			t.Fatalf("exit %d: %s", code, h.err.String())
		}
		if sent := h.bodies["POST "+dbPath+"/rotate-password"]; sent != body {
			t.Fatalf("%q sent %s", flag, sent)
		}
	}
	// MongoDB changes none while a backup reads it: the wait is said, or what is done about it.
	for want, one := range map[string]*database{
		"":                                     {},
		"waits for the end of the backup":      {RotationWaits: true},
		"is being cancelled: the old password": {RotationWaits: true, RotationImmediate: true},
	} {
		if said := one.waiting(); !strings.Contains(said, want) || (want == "") != (said == "") {
			t.Errorf("waiting = %q, want %q", said, want)
		}
	}
	left := aDatabase("running", nil)
	left["rotationFailure"] = "The previous password still works, since these applications use it: web."
	h := dbServer(t, []map[string]any{left})
	if code := h.run(dbArgs("rotate-password orders-db")...); code != 1 || !strings.Contains(h.err.String(), "these applications use it: web") {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
}

// deletingServer confirms, accepts the deletion, then answers each read in turn; after the last one
// the database is not found.
func deletingServer(t *testing.T, deletesData bool, reads ...map[string]any) *harness {
	t.Helper()
	read := 0
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET " + base + "/databases":
			answer(w, http.StatusOK, map[string]any{"items": []any{aDatabase("running", nil)}})
		case "POST " + base + "/confirmations":
			answer(w, http.StatusCreated, map[string]any{"token": "signed-for-orders-db"})
		case "POST " + dbPath + "/delete":
			answer(w, http.StatusAccepted, map[string]any{"deletesData": deletesData})
		case "GET " + dbPath:
			if read >= len(reads) {
				answer(w, http.StatusNotFound, map[string]any{"code": "database_not_found"})
				return
			}
			answer(w, http.StatusOK, reads[read])
			read++
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	h.app.PollEvery = time.Millisecond
	return h
}

func TestADatabaseIsDeletedOnceItsNameIsTypedTwice(t *testing.T) {
	t.Parallel()
	for name, extra := range map[string][]string{
		"no confirmation": nil,
		"another name":    {"--confirm", "orders"},
		"another case":    {"--confirm", "Orders-db"},
	} {
		h := deletingServer(t, true)
		if code := h.run(append(dbArgs("delete orders-db"), extra...)...); code != 1 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v", name, code, h.requests)
		}
		if text := h.err.String(); !strings.Contains(text, "--confirm orders-db") || !strings.Contains(text, "data") {
			t.Errorf("%s: stderr = %q", name, text)
		}
	}

	h := deletingServer(t, true, aDatabase("deleting", nil))
	if code := h.run(dbArgs("delete orders-db", "--confirm", "orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	confirmed := h.bodies["POST "+base+"/confirmations"]
	if confirmed != `{"action":"database.delete","name":"orders-db","target":"`+db1+`"}` {
		t.Fatalf("confirmed %s", confirmed)
	}
	if sent := h.bodies["POST "+dbPath+"/delete"]; sent != `{"confirmation":"signed-for-orders-db"}` {
		t.Fatalf("sent %s", sent)
	}
	if want := "Database orders-db: deleting\nDatabase orders-db: deleted, with its data\n"; h.out.String() != want {
		t.Fatalf("printed %q", h.out.String())
	}
	// The confirmation is a secret while it lasts.
	if strings.Contains(h.out.String()+h.err.String(), "signed-for") {
		t.Fatal("the confirmation was printed")
	}
}

func TestADeletionThatFailedOrThatLeftTheDataSaysSo(t *testing.T) {
	t.Parallel()
	failure := "The data is still there. Its volume was not deleted. Delete the database again, or start it."
	h := deletingServer(t, true, aDatabase("deleting", nil), aDatabase("failed", &failure))
	if code := h.run(dbArgs("delete orders-db", "--confirm", "orders-db")...); code != 1 || !strings.Contains(h.err.String(), "The data is still there") {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	gone := deletingServer(t, false)
	if code := gone.run(dbArgs("delete orders-db", "--confirm", "orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, gone.err.String())
	}
	if !strings.Contains(gone.out.String(), "its data stays on the disk of edge-1, which was removed from Shipkeep") {
		t.Fatalf("printed %q", gone.out.String())
	}
}

func TestShowingADatabaseNamesItsUpdateAndWhatDidNotHold(t *testing.T) {
	t.Parallel()
	shown := aDatabase("running", nil)
	shown["update"] = map[string]any{"version": "18.8", "image": "postgres:18.8-trixie@sha256:def"}
	shown["updateFailure"] = "The container was not started."
	shown["resizeFailure"] = "The server did not answer in time."
	shown["rotationFailure"] = "The previous password still works, since these applications use it: web."
	h := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"items": []any{shown}})
	})
	if code := h.run(dbArgs("show orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	for _, want := range []string{"18.8, with shipkeep db update orders-db", "Last update", "Last resize", "did not answer in time", "Last password change", "use it: web"} {
		if !strings.Contains(h.out.String(), want) {
			t.Fatalf("%q is missing from %q", want, h.out.String())
		}
	}
}
