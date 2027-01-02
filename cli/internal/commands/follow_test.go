package commands

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// followed runs a command whose reads of `path` answer each status in turn, then succeed with `good`.
// A status of 0 drops the connection.
func followed(t *testing.T, args []string, path string, statuses []int, good any, patience time.Duration) (*harness, int, int) {
	t.Helper()
	reads := 0
	h := backupServer(t, nil, map[string][]any{
		"POST " + confirmPath:         {map[string]any{"token": "tk"}},
		"POST " + dbPath + "/backups": {aBackup("copying", nil)},
		"POST " + inPlacePath:         {aRestored("running", aRestore("restoring", nil))},
		"POST " + restorePath:         {aDatabase("restoring", nil)},
		"GET " + base + "/databases":  {map[string]any{"items": []any{aDatabase("running", nil)}}},
	})
	inner := h.handler
	h.handler = func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != path {
			inner(w, r)
			return
		}
		reads++
		switch status := statuses[min(reads, len(statuses))-1]; {
		case reads > len(statuses) && good != nil:
			answer(w, http.StatusOK, good)
		case status == 0:
			panic(http.ErrAbortHandler)
		case status == http.StatusBadGateway:
			// A proxy in front answers in its own words.
			w.WriteHeader(status)
			_, _ = w.Write([]byte("<html>Bad Gateway</html>"))
		default:
			answer(w, status, map[string]any{"code": "refused", "detail": "Not now."})
		}
	}
	h.app.Patience = patience
	code := h.run(args...)
	return h, code, reads
}

func TestFollowingSurvivesReadsThatFailForAReasonThatPasses(t *testing.T) {
	t.Parallel()
	for name, one := range map[string]struct {
		args []string
		path string
		good any
		says string
	}{
		"a backup": {
			backupArgs("create orders-db"), dbPath + "/backups/" + backup1,
			aBackup("succeeded", map[string]any{"sizeBytes": 1 << 30}), "Backup of orders-db: stored",
		},
		"a restore in place": {
			backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db"), dbPath,
			aRestored("running", aRestore("succeeded", nil)), "Restore of orders-db: succeeded",
		},
		"a restore into a new database": {
			backupArgs("restore "+backup1, "--as", "orders-test"), dbPath,
			aDatabase("running", nil), "Database orders-db: running",
		},
	} {
		h, code, reads := followed(t, one.args, one.path, []int{502, 0, 503, 504, 429, 0}, one.good, 0)
		if code != 0 || reads != 7 || !strings.Contains(h.out.String(), one.says) {
			t.Fatalf("%s: exit %d after %d reads: %q %q", name, code, reads, h.out.String(), h.err.String())
		}
		// Said once for all of them: the command is not stuck.
		if count := strings.Count(h.err.String(), "does not answer"); count != 1 {
			t.Fatalf("%s: said %d times: %q", name, count, h.err.String())
		}
	}
}

func TestFollowingGivesUpWithoutAGoodAnswerAndSaysThatTheWorkGoesOn(t *testing.T) {
	t.Parallel()
	for name, one := range map[string]struct {
		args []string
		path string
	}{
		"a backup":                      {backupArgs("create orders-db"), dbPath + "/backups/" + backup1},
		"a restore in place":            {backupArgs("restore "+backup1, "--in-place", "--confirm", "orders-db"), dbPath},
		"a restore into a new database": {backupArgs("restore "+backup1, "--as", "orders-test"), dbPath},
	} {
		// Its patience is over before the first read ends: one bad answer is still tried again.
		h, code, reads := followed(t, one.args, one.path, []int{503}, nil, time.Nanosecond)
		if code != 1 || reads != 2 {
			t.Fatalf("%s: exit %d after %d reads", name, code, reads)
		}
		for _, want := range []string{"without a good answer", "goes on"} {
			if !strings.Contains(h.err.String(), want) {
				t.Fatalf("%s: err = %q, want %q", name, h.err.String(), want)
			}
		}
	}
}

func TestFollowingEndsAtOnceWhenTheAnswerWillNotChange(t *testing.T) {
	t.Parallel()
	for _, status := range []int{401, 403, 404, 400, 500} {
		h, code, reads := followed(t, backupArgs("create orders-db"), dbPath+"/backups/"+backup1, []int{status}, nil, time.Hour)
		if code != 1 || reads != 1 || !strings.Contains(h.err.String(), "Not now.") {
			t.Fatalf("%d: exit %d after %d reads: %q", status, code, reads, h.err.String())
		}
	}
}

func TestTheWaitGrowsWhileReadsFail(t *testing.T) {
	t.Parallel()
	w := watch{every: 2 * time.Second}
	waits := make([]time.Duration, 0, 6)
	for range 6 {
		waits = append(waits, w.wait())
		w.failed++
	}
	want := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second, 15 * time.Second, 15 * time.Second, 15 * time.Second}
	for index := range want {
		if waits[index] != want[index] {
			t.Fatalf("waits = %v, want %v", waits, want)
		}
	}
}

type noteRecorder struct {
	dst    io.Writer
	onNote func(string)
}

func (n *noteRecorder) Write(p []byte) (int, error) {
	if strings.Contains(string(p), "does not answer") {
		n.onNote("warn")
	}
	return n.dst.Write(p)
}

func TestFollowingWarnsAgainAfterASuccessfulReadSeparatesTwoOutages(t *testing.T) {
	t.Parallel()
	const statusPath = dbPath + "/backups/" + backup1
	var (
		mu      sync.Mutex
		creates int
		reads   int
		events  []string
	)
	record := func(event string) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, event)
	}
	h := backupServer(t, nil, map[string][]any{
		"POST " + dbPath + "/backups": {aBackup("copying", nil)},
		"GET " + base + "/databases":  {map[string]any{"items": []any{aDatabase("running", nil)}}},
	})
	h.app.Err = &noteRecorder{dst: h.err, onNote: record}
	inner := h.handler
	h.handler = func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == dbPath+"/backups" {
			mu.Lock()
			creates++
			mu.Unlock()
			inner(w, r)
			return
		}
		if r.Method != http.MethodGet || r.URL.Path != statusPath {
			inner(w, r)
			return
		}
		mu.Lock()
		reads++
		turn := reads
		mu.Unlock()
		switch turn {
		case 1:
			record("read:503")
			answer(w, http.StatusServiceUnavailable, map[string]any{"code": "refused", "detail": "Not now."})
		case 2:
			record("read:502")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("<html>Bad Gateway</html>"))
		case 3:
			record("read:copying")
			answer(w, http.StatusOK, aBackup("copying", nil))
		case 4:
			record("read:503")
			answer(w, http.StatusServiceUnavailable, map[string]any{"code": "refused", "detail": "Not now."})
		case 5:
			record("read:succeeded")
			answer(w, http.StatusOK, aBackup("succeeded", map[string]any{"sizeBytes": 1 << 30}))
		default:
			t.Errorf("unexpected extra status read #%d", turn)
			answer(w, http.StatusInternalServerError, map[string]any{"code": "unexpected", "detail": "Too many reads."})
		}
	}

	code := h.run(backupArgs("create orders-db")...)
	if code != 0 {
		t.Fatalf("exit %d, stdout=%q stderr=%q", code, h.out.String(), h.err.String())
	}
	if creates != 1 {
		t.Fatalf("creates = %d, want 1", creates)
	}
	if reads != 5 {
		t.Fatalf("reads = %d, want 5", reads)
	}
	if count := strings.Count(h.err.String(), "does not answer"); count != 2 {
		t.Fatalf("warnings on stderr = %d, want 2: %q", count, h.err.String())
	}
	wantEvents := []string{"read:503", "warn", "read:502", "read:copying", "read:503", "warn", "read:succeeded"}
	if !slices.Equal(events, wantEvents) {
		t.Fatalf("events = %v, want %v", events, wantEvents)
	}
	if count := strings.Count(h.out.String(), "Backup of orders-db: stored"); count != 1 {
		t.Fatalf("stored messages on stdout = %d, want 1: %q", count, h.out.String())
	}
	for _, noise := range []string{"does not answer", "Trying again"} {
		if strings.Contains(h.out.String(), noise) {
			t.Fatalf("stdout leaked retry diagnostic %q: %q", noise, h.out.String())
		}
	}
}

func TestFollowingStopsBeforePollingWhenCancelled(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	var notes strings.Builder
	w := &watch{
		api:    nil,
		path:   dbPath + "/backups/" + backup1,
		every:  time.Hour,
		goesOn: "the backup (see shipkeep backup list)",
		notes:  &notes,
	}

	var out map[string]any
	err := w.next(ctx, &out)
	want := "stopped following the backup (see shipkeep backup list)"
	if err == nil || err.Error() != want {
		t.Fatalf("err = %v, want %q", err, want)
	}
	if notes.Len() != 0 {
		t.Fatalf("unexpected retry warning: %q", notes.String())
	}
}
