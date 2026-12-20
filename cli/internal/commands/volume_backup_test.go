package commands

import (
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

const backup2 = "0190f5a8-7b1c-7e2d-8f3a-0123456789f2"

// volumesServer has the application files with two volumes, and answers the rest from `routes`.
func volumesServer(t *testing.T, routes map[string][]any) *harness {
	t.Helper()
	volumes := volumeList{Items: []volume{
		{ID: volume1, Name: "uploads", NodeName: "edge-1", Application: &named{"files"}},
		{ID: volume2, Name: "cache", NodeName: "edge-1", Application: &named{"files"}},
		{ID: node1, Name: "other", NodeName: "edge-1", Application: &named{"web"}},
		detached(dep1, "uploads-20261219-3", nil),
	}}
	asked := map[string]int{}
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		call := r.Method + " " + r.URL.Path
		if answers, ok := routes[call]; ok {
			given := answers[min(asked[call], len(answers)-1)]
			asked[call]++
			if problem, ok := given.(refusal); ok {
				answer(w, http.StatusConflict, problem)
				return
			}
			answer(w, http.StatusOK, given)
			return
		}
		switch call {
		case "GET " + base + "/volumes":
			answer(w, http.StatusOK, volumes)
		case "GET " + base + "/applications":
			answer(w, http.StatusOK, map[string]any{"items": []any{map[string]any{"id": app1, "name": "files"}}})
		case "POST " + confirmPath:
			answer(w, http.StatusOK, map[string]any{"token": "tk"})
		default:
			t.Errorf("unexpected %s", call)
		}
	})
	h.app.PollEvery = time.Millisecond
	return h
}

func volumeCommand(command string, extra ...string) []string {
	args := append([]string{"volume"}, strings.Fields(command)...)
	return append(append(args, targetArgs()...), extra...)
}

func TestAVolumeIsBackedUpWithThePauseOfItsConfigurationUnlessTold(t *testing.T) {
	t.Parallel()
	source := base + "/volumes/" + volume1 + "/backups"
	for body, extra := range map[string][]string{
		`{}`: nil, `{"pause":true}`: {"--pause"}, `{"pause":false}`: {"--pause=false"},
	} {
		h := volumesServer(t, map[string][]any{
			"POST " + source:                {aVolumeBackup("starting", nil)},
			"GET " + source + "/" + backup1: {aVolumeBackup("succeeded", map[string]any{"sizeBytes": 1 << 30})},
		})
		if code := h.run(volumeCommand("backup "+volume1, extra...)...); code != 0 {
			t.Fatalf("%s: exit %d: %s", body, code, h.err.String())
		}
		if h.bodies["POST "+source] != body {
			t.Fatalf("body = %s, want %s", h.bodies["POST "+source], body)
		}
		if !strings.Contains(h.out.String(), "Backup of data: stored, 1Gi, encrypted") {
			t.Fatalf("out = %q", h.out.String())
		}
	}
}

func restoreServer(t *testing.T, refused any) *harness {
	t.Helper()
	started := map[string]any{"deployment": map[string]any{"id": dep1, "state": "pending"}, "restores": []any{}}
	answers := []any{started}
	if refused != nil {
		answers = []any{refused}
	}
	stored := func(id string) map[string]any {
		return aVolumeBackup("succeeded", map[string]any{
			"id": id, "destination": map[string]any{"targetId": node1, "bucket": "acme-backups"},
		})
	}
	gone := aVolumeBackup("succeeded", map[string]any{"id": volume1})
	gone["destination"] = map[string]any{"targetId": nil, "bucket": "acme-backups"}
	return volumesServer(t, map[string][]any{
		"GET " + base + "/volumes/" + volume1 + "/backups":            {listOf(aVolumeBackup("failed", nil), gone, stored(backup2))},
		"GET " + base + "/volumes/" + volume2 + "/backups":            {listOf(stored(backup1))},
		"POST " + base + "/applications/" + app1 + "/volumes/restore": answers,
		"GET " + base + "/applications/" + app1 + "/deployments/" + dep1: {
			map[string]any{"id": dep1, "state": "stopping"}, map[string]any{"id": dep1, "state": "succeeded"},
		},
	})
}

func TestVolumesAreRestoredOnTheNameOfTheirApplication(t *testing.T) {
	t.Parallel()
	asked := base + "/applications/" + app1 + "/volumes/restore"
	for name, one := range map[string]struct {
		args []string
		want map[string]any
		out  string
	}{
		"one of them": {
			[]string{"--from", "uploads=" + backup1},
			map[string]any{"confirmation": "tk", "volumes": []any{map[string]any{"name": "uploads", "backupId": backup1}}},
			"what its volumes held before is on detached volumes",
		},
		"all, to another server": {
			[]string{"--latest", "--from", "cache=" + dep1, "--server", node1},
			map[string]any{"confirmation": "tk", "serverId": node1, "volumes": []any{
				map[string]any{"name": "cache", "backupId": dep1}, map[string]any{"name": "uploads", "backupId": backup2},
			}},
			"Point its domains at the new server",
		},
	} {
		h := restoreServer(t, nil)
		if code := h.run(volumeCommand("restore files", append(one.args, "--confirm", "files")...)...); code != 0 {
			t.Fatalf("%s: exit %d: %s", name, code, h.err.String())
		}
		if sent := sentTo(t, h, asked); !reflect.DeepEqual(sent, one.want) {
			t.Fatalf("%s: sent = %v", name, sent)
		}
		if want := `{"action":"volume.restore","name":"files","target":"` + app1 + `"}`; h.bodies["POST "+confirmPath] != want {
			t.Fatalf("%s: confirmation = %s", name, h.bodies["POST "+confirmPath])
		}
		if !strings.Contains(h.out.String(), one.out) || !strings.Contains(h.out.String(), "Deployment "+dep1+": stopping") {
			t.Fatalf("%s: out = %q", name, h.out.String())
		}
	}
}

func TestARestoreOfVolumesSaysWhyItWasRefused(t *testing.T) {
	t.Parallel()
	h := restoreServer(t, refusal{"code": "volumes_left_behind", "detail": "On another server, the application would start without cache: give a backup of every volume it has."})
	args := volumeCommand("restore files", "--from", "uploads=latest", "--server", node1, "--confirm", "files")
	if code := h.run(args...); code != 1 || !strings.Contains(h.err.String(), "without cache") {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
	h = restoreServer(t, nil)
	if code := h.run(volumeCommand("restore files", "--from", "gone=latest", "--confirm", "files")...); code != 1 || !strings.Contains(h.err.String(), "no volume named gone") {
		t.Fatalf("exit %d: %s", code, h.err.String())
	}
}

func TestVolumeCommandsRefuseBadInputBeforeAnyRequest(t *testing.T) {
	t.Parallel()
	for name, args := range map[string][]string{
		"a backup of a path":      volumeCommand("backup ../nodes"),
		"a restore of a path":     volumeCommand("restore ../nodes", "--latest", "--confirm", "../nodes"),
		"nothing to restore":      volumeCommand("restore files", "--confirm", "files"),
		"unconfirmed":             volumeCommand("restore files", "--latest"),
		"another name":            volumeCommand("restore files", "--latest", "--confirm", "file"),
		"a server that is a name": volumeCommand("restore files", "--latest", "--confirm", "files", "--server", "edge-1"),
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 1 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v: %s", name, code, h.requests, h.err.String())
		}
	}
	for name, args := range map[string][]string{
		"no equals":    volumeCommand("restore files", "--confirm", "files", "--from", "uploads"),
		"a path":       volumeCommand("restore files", "--confirm", "files", "--from", "uploads=../nodes"),
		"given twice":  volumeCommand("restore files", "--confirm", "files", "--from", "uploads=latest", "--from", "uploads=latest"),
		"no volume ID": {"volume", "backup"},
		"no name":      {"volume", "restore"},
	} {
		h := newHarness(t, func(http.ResponseWriter, *http.Request) {})
		if code := h.run(args...); code != 2 || len(h.requests) != 0 {
			t.Errorf("%s: exit %d, sent %v", name, code, h.requests)
		}
	}
}
