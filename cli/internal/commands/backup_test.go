package commands

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

const backup1 = "0190f5a8-7b1c-7e2d-8f3a-0123456789f1"

func aBackup(state string, changes map[string]any) map[string]any {
	made := map[string]any{
		"id": backup1, "subject": "database", "databaseName": "orders-db", "applicationName": nil, "volumeName": nil, "state": state, "scheduled": true,
		"failure": nil, "retryAt": nil, "sizeBytes": nil,
		"destination": map[string]any{"retention": "shipkeep", "bucket": "acme-backups"},
		"createdAt":   "2026-12-19T02:00:00.000Z",
	}
	for key, value := range changes {
		made[key] = value
	}
	return made
}

// aVolumeBackup is one of the volume data of files, as the control plane answers it.
func aVolumeBackup(state string, changes map[string]any) map[string]any {
	made := aBackup(state, map[string]any{
		"subject": "volume", "databaseName": nil, "applicationName": "files", "volumeName": "data",
	})
	for key, value := range changes {
		made[key] = value
	}
	return made
}

func backupArgs(command string, extra ...string) []string {
	args := append([]string{"backup"}, strings.Fields(command)...)
	return append(append(args, targetArgs()...), extra...)
}

// refusal is an answer of 409.
type refusal map[string]any

// backupServer has one database, whose own answer carries `standing`, and answers the rest from
// `routes`: a list of answers, the last one again and again.
func backupServer(t *testing.T, standing map[string]any, routes map[string][]any) *harness {
	t.Helper()
	of := aDatabase("running", nil)
	of["backup"] = standing
	asked := map[string]int{}
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		call := r.Method + " " + r.URL.RequestURI()
		if answers, ok := routes[call]; ok {
			given := answers[min(asked[call], len(answers)-1)]
			asked[call]++
			if problem, ok := given.(refusal); ok {
				answer(w, http.StatusConflict, problem)
				return
			}
			if given == nil {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			answer(w, http.StatusOK, given)
			return
		}
		switch call {
		case "GET " + base + "/databases":
			answer(w, http.StatusOK, map[string]any{"items": []any{of}})
		case "GET " + dbPath:
			answer(w, http.StatusOK, of)
		default:
			t.Errorf("unexpected %s", call)
		}
	})
	h.app.PollEvery = time.Millisecond
	return h
}

func listOf(items ...any) map[string]any {
	return map[string]any{"items": items, "truncated": false}
}

func TestBackupsAreListedWithWhatHappened(t *testing.T) {
	t.Parallel()
	good := aBackup("succeeded", map[string]any{"sizeBytes": 3 << 30})
	waiting := aBackup("waiting", map[string]any{
		"scheduled": false, "retryAt": "2026-12-19T02:05:00Z",
		"failure": map[string]any{"reason": "storage_unreachable", "message": "The storage did not answer."},
	})
	orphan := aVolumeBackup("succeeded", map[string]any{"applicationName": nil, "volumeName": "old\x1b[2Jfiles"})
	long := listOf(waiting, good, aVolumeBackup("copying", nil), orphan)
	long["truncated"] = true
	h := backupServer(t, nil, map[string][]any{
		"GET " + base + "/backups":                             {long},
		"GET " + base + "/volumes/" + volume1 + "/backups":     {listOf(aVolumeBackup("succeeded", nil))},
		"GET " + base + "/backups?deleted=true&subject=volume": {listOf(aVolumeBackup("succeeded", nil))},
		"GET " + base + "/backups?deleted=true":                {listOf(aBackup("succeeded", map[string]any{"databaseName": "old-db"}))},
		"GET " + dbPath + "/backups":                           {listOf(good)},
	})
	for _, one := range []struct {
		args  []string
		lines []string
	}{
		{nil, []string{
			"database orders-db - 2026-12-19 02:00 UTC hand - " + backup1 + " waiting: The storage did not answer. Next try 2026-12-19 02:05 UTC.",
			"database orders-db - 2026-12-19 02:00 UTC schedule 3Gi " + backup1 + " succeeded",
			"volume data files 2026-12-19 02:00 UTC schedule - " + backup1 + " copying",
			"volume old[2Jfiles - 2026-12-19 02:00 UTC schedule - " + backup1 + " succeeded",
		}},
		{[]string{"--volume", volume1}, []string{"volume data files 2026-12-19 02:00 UTC schedule - " + backup1 + " succeeded"}},
		{[]string{"--deleted", "--kind", "volume"}, []string{"volume data files 2026-12-19 02:00 UTC schedule - " + backup1 + " succeeded"}},
		{[]string{"--deleted"}, []string{"database old-db - 2026-12-19 02:00 UTC schedule - " + backup1 + " succeeded"}},
		{[]string{"--database", "orders-db"}, []string{"database orders-db - 2026-12-19 02:00 UTC schedule 3Gi " + backup1 + " succeeded"}},
	} {
		h.out.Reset()
		if code := h.run(backupArgs("list", one.args...)...); code != 0 {
			t.Fatalf("%v: exit %d: %s", one.args, code, h.err.String())
		}
		lines := strings.Split(strings.TrimSpace(h.out.String()), "\n")[1:]
		for index := range lines {
			lines[index] = strings.Join(strings.Fields(lines[index]), " ")
		}
		if strings.Join(lines, "\n") != strings.Join(one.lines, "\n") {
			t.Fatalf("%v: %q, want %q", one.args, lines, one.lines)
		}
	}
	if !strings.Contains(h.err.String(), "Only the 4 latest are shown.") {
		t.Fatalf("err = %q", h.err.String())
	}
}

func TestABackupIsFollowedToItsEnd(t *testing.T) {
	t.Parallel()
	refused := map[string]any{"reason": "storage_refused", "message": "The storage refused the backup."}
	for name, one := range map[string]struct {
		states []any
		code   int
		out    string
		err    string
	}{
		"stored after another try": {
			[]any{
				aBackup("copying", nil),
				aBackup("waiting", map[string]any{"failure": refused, "retryAt": "2026-12-19T02:01:00Z"}),
				aBackup("copying", nil),
				aBackup("succeeded", map[string]any{"sizeBytes": 2 << 30, "failure": refused}),
			},
			0, "stored, 2Gi, encrypted, in the bucket acme-backups", "",
		},
		"not made": {[]any{aBackup("failed", map[string]any{"failure": refused})}, 1, "starting", "The storage refused the backup."},
		"given up": {[]any{aBackup("cancelled", nil)}, 1, "starting", "cancelled"},
	} {
		h := backupServer(t, nil, map[string][]any{
			"POST " + dbPath + "/backups":           {aBackup("starting", nil)},
			"GET " + dbPath + "/backups/" + backup1: one.states,
		})
		if code := h.run(backupArgs("create orders-db")...); code != one.code {
			t.Fatalf("%s: exit %d: %s", name, code, h.err.String())
		}
		if !strings.Contains(h.out.String(), one.out) || !strings.Contains(h.err.String(), one.err) {
			t.Fatalf("%s: out %q, err %q", name, h.out.String(), h.err.String())
		}
		if name == "stored after another try" && !strings.Contains(h.out.String(), "waiting: The storage refused the backup. Next try 2026-12-19 02:01 UTC.") {
			t.Fatalf("the failed try is not said: %q", h.out.String())
		}
	}
}

func TestAScheduleIsShownSetAndRemoved(t *testing.T) {
	t.Parallel()
	planned := map[string]any{
		"lastSucceededAt": "2026-12-16T02:01:00Z", "level": "late",
		"schedule": map[string]any{
			"cron": "0 2 * * *", "keep": 30, "retention": "shipkeep", "nextRunAt": "2026-12-20T02:00:00Z",
			"skipped": map[string]any{"at": "2026-12-19T02:00:00Z", "message": "The database was not running."},
		},
	}
	routes := map[string][]any{
		"POST " + dbPath + "/backup-schedule":        {nil},
		"POST " + dbPath + "/backup-schedule/remove": {nil},
	}
	h := backupServer(t, planned, routes)
	if code := h.run(backupArgs("schedule orders-db")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	for _, want := range []string{
		"0 2 * * * (UTC), the 30 latest kept, next one 2026-12-20 02:00 UTC",
		"Last good backup: 2026-12-16 02:01 UTC, late",
		"The one due 2026-12-19 02:00 UTC was not made: The database was not running.",
	} {
		if !strings.Contains(h.out.String(), want) {
			t.Fatalf("%q is missing from %q", want, h.out.String())
		}
	}
	for _, one := range []struct {
		args []string
		body string
	}{
		// What is left out stays as it is, instead of going back to a default.
		{[]string{"--cron", "30 4 * * 1"}, `{"cron":"30 4 * * 1","keep":30}`},
		{[]string{"--keep", "7"}, `{"cron":"0 2 * * *","keep":7}`},
	} {
		if code := h.run(backupArgs("schedule orders-db", one.args...)...); code != 0 {
			t.Fatalf("%v: exit %d: %s", one.args, code, h.err.String())
		}
		if body := h.bodies["POST "+dbPath+"/backup-schedule"]; body != one.body {
			t.Fatalf("%v: body = %s", one.args, body)
		}
	}
	if code := h.run(backupArgs("schedule orders-db", "--remove")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if !strings.Contains(h.out.String(), "the backups it made stay") {
		t.Fatalf("out = %q", h.out.String())
	}

	first := backupServer(t, map[string]any{"lastSucceededAt": nil, "level": "never", "schedule": nil}, routes)
	if code := first.run(backupArgs("schedule orders-db", "--cron", "0 3 * * *")...); code != 0 {
		t.Fatalf("exit %d: %s", code, first.err.String())
	}
	if body := first.bodies["POST "+dbPath+"/backup-schedule"]; body != `{"cron":"0 3 * * *"}` {
		t.Fatalf("body = %s", body)
	}
	if code := first.run(backupArgs("schedule orders-db", "--keep", "7")...); code != 1 || !strings.Contains(first.err.String(), "give --cron too") {
		t.Fatalf("exit %d: %s", code, first.err.String())
	}
}

func TestABackupIsRemovedOnTheNameOfItsDatabase(t *testing.T) {
	t.Parallel()
	in := func(retention any, state string) map[string]any {
		return aBackup(state, map[string]any{"destination": map[string]any{"retention": retention, "bucket": "acme-backups"}})
	}
	for name, one := range map[string]struct {
		live, left map[string]any
		want       string
	}{
		"deleted":            {listOf(in("shipkeep", "succeeded")), listOf(), "Its archive is deleted from the bucket acme-backups."},
		"kept by the bucket": {listOf(in("bucket", "succeeded")), listOf(), "Its archive stays in the bucket acme-backups."},
		"storage gone":       {listOf(), listOf(in(nil, "succeeded")), "Its archive stays in the bucket acme-backups."},
		"never stored":       {listOf(in("shipkeep", "failed")), listOf(), "It held nothing."},
		"too old to list":    {listOf(), listOf(), "unless the bucket is the one that removes old backups"},
	} {
		h := backupServer(t, nil, map[string][]any{
			"POST /api/v1/organizations/" + org + "/confirmations": {map[string]any{"token": "tk"}},
			"GET " + base + "/backups":                             {one.live},
			"GET " + base + "/backups?deleted=true":                {one.left},
			"GET " + base + "/backups?deleted=true&subject=volume": {listOf()},
			"POST " + base + "/backups/" + backup1 + "/remove":     {nil},
		})
		if code := h.run(backupArgs("remove "+backup1, "--confirm", "orders-db")...); code != 0 {
			t.Fatalf("%s: exit %d: %s", name, code, h.err.String())
		}
		if !strings.Contains(h.out.String(), one.want) {
			t.Fatalf("%s: out = %q", name, h.out.String())
		}
		if body := h.bodies["POST "+base+"/backups/"+backup1+"/remove"]; body != `{"confirmation":"tk"}` {
			t.Fatalf("%s: body = %s", name, body)
		}
	}
}

// The two kinds have their own confirmation and their own route: the other one would answer 404.
func TestABackupOfAVolumeIsRemovedOnTheNameOfItsVolume(t *testing.T) {
	t.Parallel()
	removal := "POST " + base + "/volume-backups/" + backup1 + "/remove"
	confirmations := "POST /api/v1/organizations/" + org + "/confirmations"
	h := backupServer(t, nil, map[string][]any{
		confirmations: {map[string]any{"token": "tk"}},
		// Left by a deleted volume, behind the last 100 of the environment.
		"GET " + base + "/backups":                             {listOf(aBackup("succeeded", map[string]any{"id": db1}))},
		"GET " + base + "/backups?deleted=true":                {listOf()},
		"GET " + base + "/backups?deleted=true&subject=volume": {listOf(aVolumeBackup("succeeded", nil))},
		removal: {nil},
	})
	if code := h.run(backupArgs("remove "+backup1, "--confirm", "data")...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	if out := h.out.String(); !strings.Contains(out, "Backup of data removed. Its archive is deleted from the bucket acme-backups.") {
		t.Fatalf("out = %q", out)
	}
	if body := h.bodies[confirmations]; body != `{"action":"volume_backup.delete","name":"data","target":"`+backup1+`"}` {
		t.Fatalf("confirmation = %s", body)
	}
	if body := h.bodies[removal]; body != `{"confirmation":"tk"}` {
		t.Fatalf("body = %s", body)
	}
}

func TestBackupCommandsRefuseBadInputBeforeAnyRequest(t *testing.T) {
	t.Parallel()
	for name, args := range map[string][]string{
		"path in the name":    backupArgs("create ../applications"),
		"path in the ID":      backupArgs("remove ../../nodes", "--confirm", "orders-db"),
		"no confirmation":     backupArgs("remove " + backup1),
		"a kind that is not":  backupArgs("list", "--kind", "nodes"),
		"a volume as a path":  backupArgs("list", "--volume", "../nodes"),
		"two owners":          backupArgs("list", "--volume", volume1, "--database", "orders-db"),
		"two kinds of lists":  backupArgs("list", "--database", "orders-db", "--deleted"),
		"name with a query":   backupArgs("list", "--database", "orders-db?x=1"),
		"removed and changed": backupArgs("schedule orders-db", "--remove", "--keep", "3"),
		"nothing kept":        backupArgs("schedule orders-db", "--keep", "0"),
		"too many kept":       backupArgs("schedule orders-db", "--keep", "366"),
		"empty schedule":      backupArgs("schedule orders-db", "--cron", ""),
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 1 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v: %s", name, code, h.requests, h.err.String())
		}
	}
	for name, args := range map[string][]string{
		"no command": {"backup"}, "unknown command": {"backup", "purge"}, "no name": {"backup", "create"}, "no ID": {"backup", "remove"},
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 2 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v", name, code, h.requests)
		}
	}
}
