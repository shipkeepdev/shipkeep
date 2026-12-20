package commands

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

const (
	restorePath = base + "/backups/" + backup1 + "/restore"
	inPlacePath = dbPath + "/backups/" + backup1 + "/restore"
	confirmPath = "/api/v1/organizations/" + org + "/confirmations"
	web1        = "0190f5a8-7b1c-7e2d-8f3a-0123456789a1"
)

func aRestored(state string, restore map[string]any) map[string]any {
	made := aDatabase(state, nil)
	made["restore"] = restore
	return made
}

func aRestore(state string, changes map[string]any) map[string]any {
	made := map[string]any{"inPlace": true, "state": state, "failure": nil, "applications": []any{}}
	for key, value := range changes {
		made[key] = value
	}
	return made
}

func sentTo(t *testing.T, h *harness, path string) map[string]any {
	t.Helper()
	var sent map[string]any
	if err := json.Unmarshal([]byte(h.bodies["POST "+path]), &sent); err != nil {
		t.Fatal(err)
	}
	return sent
}

func TestABackupIsRestoredIntoANewDatabaseByDefault(t *testing.T) {
	t.Parallel()
	restored := aDatabase("restoring", nil)
	restored["name"] = "orders-db-restore"
	h := backupServer(t, nil, map[string][]any{
		"GET " + base + "/backups":              {listOf()},
		"GET " + base + "/backups?deleted=true": {listOf(aBackup("succeeded", nil))},
		"POST " + restorePath:                   {restored},
		"GET " + dbPath:                         {restored, aDatabase("running", nil)},
	})
	if code := h.run(backupArgs("restore " + backup1)...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	// What is left out is as it was: the control plane reads it from the backup.
	if sent := sentTo(t, h, restorePath); !reflect.DeepEqual(sent, map[string]any{"name": "orders-db-restore"}) {
		t.Fatalf("sent = %v", sent)
	}
	if want := "Database orders-db-restore: restoring\nDatabase orders-db-restore: running\n"; h.out.String() != want {
		t.Fatalf("out = %q", h.out.String())
	}
}

func TestANewDatabaseGoesWhereAndAsItIsTold(t *testing.T) {
	t.Parallel()
	into := strings.Replace(dbPath, env, web1, 1)
	h := backupServer(t, nil, map[string][]any{
		"POST " + restorePath: {aDatabase("restoring", nil)},
		"GET " + into:         {aDatabase("running", nil)},
	})
	args := backupArgs("restore "+backup1, "--as", "orders-test", "--into-env", web1, "--server", node1,
		"--version", "18", "--cpu", "500m", "--memory", "2Gi", "--disk", "20Gi")
	if code := h.run(args...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	want := map[string]any{
		"name": "orders-test", "environmentId": web1, "serverId": node1, "major": "18",
		"cpuMillis": 500.0, "memoryBytes": float64(2 << 30), "diskBytes": float64(20 << 30),
	}
	if sent := sentTo(t, h, restorePath); !reflect.DeepEqual(sent, want) {
		t.Fatalf("sent = %v", sent)
	}
}

func TestAnOldBackupNeedsANameForItsDatabase(t *testing.T) {
	t.Parallel()
	h := backupServer(t, nil, map[string][]any{
		"GET " + base + "/backups": {listOf()}, "GET " + base + "/backups?deleted=true": {listOf()},
		"GET " + base + "/backups?deleted=true&subject=volume": {listOf()},
	})
	if code := h.run(backupArgs("restore " + backup1)...); code != 1 || !strings.Contains(h.err.String(), "--as") {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
}

func TestARestoreInPlaceIsConfirmedAndFollowedToItsEnd(t *testing.T) {
	t.Parallel()
	failure := "The backup was not restored: the archive is not in the bucket."
	for name, one := range map[string]struct {
		reads    []any
		code     int
		out, err string
	}{
		"whole": {
			[]any{
				aRestored("running", aRestore("restoring", nil)), aRestored("switching", aRestore("switching", nil)),
				aRestored("running", aRestore("succeeded", nil)),
			}, 0,
			"Restore of orders-db: restoring\nRestore of orders-db: switching\nRestore of orders-db: succeeded\n" +
				"Database orders-db: restored; what it held before is on a detached volume, which shipkeep volume list shows\n", "",
		},
		"undone": {
			[]any{aRestored("running", aRestore("failed", map[string]any{"failure": failure}))}, 1,
			"Restore of orders-db: restoring\nRestore of orders-db: failed\n", "orders-db has the data it had: failed: " + failure,
		},
		"without an application": {
			[]any{aRestored("running", aRestore("incomplete", map[string]any{
				"applications": []any{map[string]any{"id": web1, "name": "web", "reason": "volumes", "message": "Its volumes are on edge-1."}},
			}))}, 1,
			"Restore of orders-db: restoring\nRestore of orders-db: incomplete\n", "web does not reach it: Its volumes are on edge-1.",
		},
	} {
		h := backupServer(t, nil, map[string][]any{
			"POST " + confirmPath: {map[string]any{"token": "tk"}},
			"POST " + inPlacePath: {aRestored("running", aRestore("restoring", nil))},
			"GET " + dbPath:       one.reads,
		})
		if code := h.run(backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db")...); code != one.code {
			t.Fatalf("%s: exit %d: %s", name, code, h.err.String())
		}
		if h.out.String() != one.out || !strings.Contains(h.err.String(), one.err) {
			t.Fatalf("%s: out = %q, err = %q", name, h.out.String(), h.err.String())
		}
		if want := `{"action":"database.restore","name":"orders-db","target":"` + db1 + `"}`; h.bodies["POST "+confirmPath] != want {
			t.Fatalf("%s: confirmation = %s", name, h.bodies["POST "+confirmPath])
		}
		if sent := sentTo(t, h, inPlacePath); !reflect.DeepEqual(sent, map[string]any{"confirmation": "tk"}) {
			t.Fatalf("%s: sent = %v", name, sent)
		}
	}
}

func TestApplicationsAreLeftBehindOnlyWhenEachIsNamed(t *testing.T) {
	t.Parallel()
	left := refusal{
		"code": "applications_left_behind", "detail": "These applications cannot follow the database there",
		"details": map[string]any{"applications": []any{
			map[string]any{"id": web1, "name": "web", "message": "Its volumes are on edge-1."},
			map[string]any{"id": node1, "name": "api", "message": "No room."},
		}},
	}
	for named, want := range map[string]string{
		"": "--leave-behind api,web", "web": "--leave-behind api,web", "api,web,other": "--leave-behind api,web", "web, api": "",
	} {
		h := backupServer(t, nil, map[string][]any{
			"POST " + confirmPath: {map[string]any{"token": "tk"}},
			"POST " + inPlacePath: {left, aRestored("running", aRestore("restoring", nil))},
		})
		args := backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db", "--server", node1, "--no-wait")
		if named != "" {
			args = append(args, "--leave-behind", named)
		}
		code := h.run(args...)
		if want != "" {
			if code != 1 || !strings.Contains(h.err.String(), want) {
				t.Fatalf("%q: exit %d: %s", named, code, h.err.String())
			}
			continue
		}
		if code != 0 {
			t.Fatalf("%q: exit %d: %s", named, code, h.err.String())
		}
		sent := sentTo(t, h, inPlacePath)
		if !reflect.DeepEqual(sent, map[string]any{"confirmation": "tk", "serverId": node1, "leavingBehind": []any{web1, node1}}) {
			t.Fatalf("sent = %v", sent)
		}
	}
}

func TestRestoringRefusesBadInputBeforeAnyRequest(t *testing.T) {
	t.Parallel()
	for name, args := range map[string][]string{
		"path in the ID":            backupArgs("restore ../../nodes"),
		"in place unconfirmed":      backupArgs("restore "+backup1, "--in-place"),
		"in place, two names":       backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db", "--as", "other"),
		"in place, another size":    backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db", "--disk", "20Gi"),
		"confirmed for nothing":     backupArgs("restore "+backup1, "--confirm", "orders-db"),
		"left behind for nothing":   backupArgs("restore "+backup1, "--leave-behind", "web"),
		"a name that is a path":     backupArgs("restore "+backup1, "--as", "../orders"),
		"a project alone":           backupArgs("restore "+backup1, "--into-project", web1),
		"an environment as a path":  backupArgs("restore "+backup1, "--into-env", "../nodes"),
		"a server that is no ID":    backupArgs("restore "+backup1, "--server", "edge-1"),
		"a size shipkeep.yml lacks": backupArgs("restore "+backup1, "--memory", "lots"),
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 1 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v: %s", name, code, h.requests, h.err.String())
		}
	}
}

func TestShowingADatabaseTellsHowItsRestoreStands(t *testing.T) {
	t.Parallel()
	of := aRestored("running", aRestore("incomplete", map[string]any{"failure": "1 application does not reach it."}))
	of["formerServers"] = []any{map[string]any{"id": node1, "name": "edge-1"}}
	h := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"items": []any{of}})
	})
	if code := h.run(dbArgs("show orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	shown := strings.Join(strings.Fields(h.out.String()), " ")
	for _, want := range []string{
		"Last restore incomplete: 1 application does not reach it.",
		"Left behind edge-1 does not answer, and may still run it as it was before the restore",
	} {
		if !strings.Contains(shown, want) {
			t.Fatalf("out = %q, want %q", shown, want)
		}
	}
}
