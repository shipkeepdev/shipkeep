package commands

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	volume1 = "0190f5a8-7b1c-7e2d-8f3a-0123456789e1"
	volume2 = "0190f5a8-7b1c-7e2d-8f3a-0123456789e2"
)

func detached(id, name string, removal *volumeRemoval) volume {
	since := "2026-12-19T10:00:00.000Z"
	return volume{ID: id, Name: name, NodeName: "edge-1", SizeBytes: 5 << 30, DetachedAt: &since, Removal: removal}
}

func TestVolumeListShowsWhoUsesEachAndWhatItHolds(t *testing.T) {
	t.Parallel()
	used := int64(3 << 29)
	reason, backedUp := "volume_in_use", "2026-12-19T02:00:00.000Z"
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != base+"/volumes" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		answer(w, http.StatusOK, volumeList{Truncated: true, Items: []volume{
			{ID: volume1, Name: "uploads\x1b[31m", NodeName: "edge-1", SizeBytes: 5 << 30, UsedBytes: &used, Application: &named{"files"}, Backup: &databaseBackups{LastSucceededAt: &backedUp, Level: "late"}},
			{ID: volume1, Name: "data", NodeName: "edge-1", SizeBytes: 10 << 30, Database: &named{"orders"}},
			detached(volume2, "old", nil),
			detached(volume2, "going", &volumeRemoval{State: "requested"}),
			detached(volume2, "kept", &volumeRemoval{State: "failed", Reason: &reason}),
			{ID: volume2, Name: "lost", NodeName: "edge-2", SizeBytes: 1 << 30, ServerRemoved: true},
		}})
	})
	if code := h.run(append([]string{"volume", "list"}, targetArgs()...)...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	lines := strings.Split(h.out.String(), "\n")
	for index, want := range []string{
		"VOLUME USED BY SERVER SIZE USED LAST BACKUP STATE ID",
		"uploads[31m files edge-1 5.0 GiB 1.5 GiB 2026-12-19 02:00 UTC, late in use " + volume1,
		"data orders (database) edge-1 10.0 GiB - - in use " + volume1,
		"old - edge-1 5.0 GiB - - detached " + volume2,
		"going - edge-1 5.0 GiB - - being deleted " + volume2,
		"kept - edge-1 5.0 GiB - - not deleted: volume in use " + volume2,
		"lost - edge-2 1.0 GiB - - server removed " + volume2,
	} {
		if got := strings.Join(strings.Fields(lines[index]), " "); got != want {
			t.Fatalf("line %d = %q, want %q", index, got, want)
		}
	}
	if !strings.Contains(h.err.String(), "Only the 6 fullest are shown.") {
		t.Fatalf("stderr = %q", h.err.String())
	}
}

func TestVolumeListShowsSmallNonzeroUsage(t *testing.T) {
	t.Parallel()
	zero, oneMiB, sixtyFourMiB, oneAndHalfGiB := int64(0), int64(1<<20), int64(64<<20), int64(3<<29)
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != base+"/volumes" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		answer(w, http.StatusOK, volumeList{Items: []volume{
			{ID: volume1, Name: "missing", NodeName: "edge-1", SizeBytes: 5 << 30},
			{ID: volume1, Name: "empty", NodeName: "edge-1", SizeBytes: 5 << 30, UsedBytes: &zero},
			{ID: volume1, Name: "small", NodeName: "edge-1", SizeBytes: 5 << 30, UsedBytes: &oneMiB},
			{ID: volume1, Name: "rounded", NodeName: "edge-1", SizeBytes: 5 << 30, UsedBytes: &sixtyFourMiB},
			{ID: volume1, Name: "larger", NodeName: "edge-1", SizeBytes: 5 << 30, UsedBytes: &oneAndHalfGiB},
		}})
	})
	if code := h.run(append([]string{"volume", "list"}, targetArgs()...)...); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	lines := strings.Split(h.out.String(), "\n")
	for index, want := range []string{
		"VOLUME USED BY SERVER SIZE USED LAST BACKUP STATE ID",
		"missing - edge-1 5.0 GiB - - in use " + volume1,
		"empty - edge-1 5.0 GiB 0.0 GiB - in use " + volume1,
		"small - edge-1 5.0 GiB <0.1 GiB - in use " + volume1,
		"rounded - edge-1 5.0 GiB 0.1 GiB - in use " + volume1,
		"larger - edge-1 5.0 GiB 1.5 GiB - in use " + volume1,
	} {
		if got := strings.Join(strings.Fields(lines[index]), " "); got != want {
			t.Fatalf("line %d = %q, want %q", index, got, want)
		}
	}
}

func TestVolumeRemoveSpendsAConfirmationAndWaitsForTheServer(t *testing.T) {
	t.Parallel()
	const spent = "confirmation-token-fixture"
	reason := "volume_in_use"
	action := dep1
	for name, test := range map[string]struct {
		action *string
		lists  []volumeList
		args   []string
		code   int
		out    string
	}{
		"deleted": {&action, []volumeList{
			{Items: []volume{detached(volume1, "uploads", &volumeRemoval{State: "requested"})}},
			{Items: []volume{detached(volume2, "cache", nil)}},
		}, nil, 0, "Volume uploads deleted, with its data."},
		"still used": {&action, []volumeList{
			{Items: []volume{detached(volume1, "uploads", &volumeRemoval{State: "failed", Reason: &reason})}},
		}, nil, 1, "volume uploads was not deleted: volume in use"},
		"cut list":       {&action, []volumeList{{Truncated: true}}, nil, 1, "cannot be followed"},
		"not waited for": {&action, nil, []string{"--no-wait"}, 0, "its server is asked to delete it"},
		"server removed": {nil, nil, nil, 0, "its disk keeps the data"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			polls := 0
			h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "POST " + base + "/confirmations":
					answer(w, http.StatusCreated, map[string]string{"id": "c", "token": spent})
				case "POST " + base + "/volumes/" + volume1 + "/remove":
					answer(w, http.StatusAccepted, map[string]*string{"actionId": test.action})
				case "GET " + base + "/volumes":
					answer(w, http.StatusOK, test.lists[polls])
					polls++
				default:
					t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
				}
			})
			h.app.PollEvery = time.Millisecond
			args := append([]string{"volume", "remove", volume1, "--confirm", "uploads"}, targetArgs()...)
			if code := h.run(append(args, test.args...)...); code != test.code {
				t.Fatalf("exit %d, want %d: %s", code, test.code, h.err.String())
			}
			if printed := h.out.String() + h.err.String(); !strings.Contains(printed, test.out) {
				t.Fatalf("%q is missing from %q", test.out, printed)
			}
			sent := h.bodies["POST "+base+"/confirmations"]
			for _, want := range []string{`"action":"volume.remove"`, `"target":"` + volume1 + `"`, `"name":"uploads"`} {
				if !strings.Contains(sent, want) {
					t.Fatalf("%s is missing from %s", want, sent)
				}
			}
			if !strings.Contains(h.bodies["POST "+base+"/volumes/"+volume1+"/remove"], spent) {
				t.Fatal("the confirmation was not sent")
			}
			h.noSecretPrinted(t, spent, token)
		})
	}
}

func TestVolumeRemoveAsksNothingWithoutANameOrAValidID(t *testing.T) {
	t.Parallel()
	h := newHarness(t, func(_ http.ResponseWriter, r *http.Request) { t.Errorf("unexpected %s", r.URL.Path) })
	for _, args := range [][]string{
		{"volume", "remove", volume1},
		{"volume", "remove", "../../x", "--confirm", "uploads"},
		{"volume", "remove", "uploads", "--confirm", "uploads"},
	} {
		if code := h.run(append(args, targetArgs()...)...); code != 1 {
			t.Fatalf("%v: exit %d, want 1", args, code)
		}
	}
	for _, args := range [][]string{{"volume"}, {"volume", "remove"}, {"volume", "purge"}} {
		if code := h.run(args...); code != 2 {
			t.Fatalf("%v: exit %d, want 2", args, code)
		}
	}
}

func TestCommandsWithATargetShowTheirHelpOnHelp(t *testing.T) {
	t.Parallel()
	for _, args := range [][]string{
		{"volume", "remove", "--help"},
		{"volume", "backup", "-h"},
		{"volume", "restore", "--help"},
		{"backup", "remove", "--help"},
		{"backup", "restore", "-help"},
		{"backup", "create", "--help"},
		{"backup", "schedule", "--help"},
		{"db", "delete", "--help"},
		{"db", "show", "-h"},
		{"server", "remove", "--help"},
	} {
		h := newHarness(t, func(_ http.ResponseWriter, r *http.Request) { t.Errorf("%v: unexpected %s", args, r.URL.Path) })
		code := h.run(args...)
		// The help of the command, never a refusal of "--help" as its ID or name.
		usage := "Usage of shipkeep " + args[0] + " " + args[1]
		if code != 2 || !strings.Contains(h.err.String(), usage) || strings.Contains(h.err.String(), "not valid") {
			t.Fatalf("%v: exit %d, stderr %q", args, code, h.err.String())
		}
	}
}

func TestServerRemoveNamesTheVolumesItLeaves(t *testing.T) {
	t.Parallel()
	root := "/api/v1/organizations/" + org
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case root + "/volumes":
			if r.URL.RawQuery != "nodeId="+node1 {
				t.Errorf("query %q", r.URL.RawQuery)
			}
			answer(w, http.StatusOK, volumeList{Items: []volume{detached(volume1, "old", nil), detached(volume2, "cache", nil)}})
		case root + "/confirmations":
			answer(w, http.StatusCreated, map[string]string{"id": "c", "token": "t"})
		case root + "/nodes/" + node1 + "/remove":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
		}
	})
	if code := h.run("server", "remove", node1, "--org", org, "--confirm", "edge-1"); code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	for _, want := range []string{"old, used by -, 5.0 GiB", "cache", "--leave-volumes"} {
		if !strings.Contains(h.err.String(), want) {
			t.Fatalf("%q is missing from %q", want, h.err.String())
		}
	}
	if len(h.requests) != 1 {
		t.Fatalf("asked more than the list: %v", h.requests)
	}
	if code := h.run("server", "remove", node1, "--org", org, "--confirm", "edge-1", "--leave-volumes"); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	want := `"volumes":["` + volume1 + `","` + volume2 + `"]`
	if sent := h.bodies["POST "+root+"/nodes/"+node1+"/remove"]; !strings.Contains(sent, want) {
		t.Fatalf("%s is missing from %s", want, sent)
	}
}
