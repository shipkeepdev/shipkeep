package commands

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

const logsPath = base + "/applications/" + app1 + "/logs"

func aLine(at, text string) map[string]any {
	return map[string]any{"time": at, "stream": "stdout", "instance": 0, "line": text, "truncated": false}
}

func logsOf(lines ...any) map[string]any {
	return map[string]any{"kept": true, "lines": lines}
}

func logsArgs(extra ...string) []string {
	return append(append([]string{"logs", "web"}, targetArgs()...), extra...)
}

// logsServer answers each read of the logs in turn and keeps their queries. After the last answer it
// stops the command, as Ctrl+C does.
func logsServer(t *testing.T, answers ...map[string]any) (*harness, *[]url.Values, context.Context) {
	t.Helper()
	ctx, stop := context.WithCancel(context.Background())
	t.Cleanup(stop)
	queries := &[]url.Values{}
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case base + "/applications":
			answer(w, http.StatusOK, map[string]any{"items": []application{{ID: app1, Name: "web"}}})
		case base + "/databases":
			answer(w, http.StatusOK, map[string]any{"items": []any{aDatabase("running", nil)}})
		case logsPath, dbPath + "/logs":
			if len(*queries) == len(answers) {
				stop()
				panic(http.ErrAbortHandler)
			}
			*queries = append(*queries, r.URL.Query())
			answer(w, http.StatusOK, answers[len(*queries)-1])
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	h.app.PollEvery = time.Millisecond
	return h, queries, ctx
}

func TestLogsShowTheLatestLinesOldestFirst(t *testing.T) {
	t.Parallel()
	second := aLine("2026-12-22T10:00:01.500000000Z", "\x1b[31mfailed\x1b[0m\x07\n\tat main")
	second["stream"], second["instance"], second["truncated"] = "stderr", 2, true
	h, queries, ctx := logsServer(t, logsOf(second, aLine("2026-12-22T10:00:00.000000000Z", "ready")))
	if code := h.app.Run(ctx, logsArgs("--text", "a&b=c", "--stream", "stderr", "--replica", "2", "--lines", "50")); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err)
	}
	want := "2026-12-22T10:00:00.000Z r0 stdout ready\n" +
		"2026-12-22T10:00:01.500Z r2 stderr failed    at main …\n"
	if h.out.String() != want {
		t.Fatalf("stdout = %q, want %q", h.out, want)
	}
	const query = "instance=2&limit=50&order=newest&stream=stderr&text=a%26b%3Dc"
	if got := (*queries)[0].Encode(); got != query {
		t.Fatalf("query = %s, want %s", got, query)
	}
}

func TestLogsLookAsFarBackAsAsked(t *testing.T) {
	t.Parallel()
	for since, want := range map[string]time.Duration{"5m": 5 * time.Minute, "720h": longestLogs - clockMargin} {
		h, queries, ctx := logsServer(t, logsOf())
		if code := h.app.Run(ctx, logsArgs("--since", since)); code != 0 {
			t.Fatalf("exit %d: %s", code, h.err)
		}
		from, err := time.Parse(time.RFC3339Nano, (*queries)[0].Get("from"))
		if err != nil {
			t.Fatal(err)
		}
		if ago := time.Since(from); ago < want || ago > want+30*time.Second {
			t.Fatalf("--since %s starts %s ago", since, ago)
		}
	}
}

func TestFollowedLogsPrintEachLineOnce(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)
	at := func(ms int) string { return now.Add(time.Duration(ms) * time.Millisecond).Format(logsTime) }
	burst := logsOf(aLine(at(0), "one"), aLine(at(1000), "two"))
	burst["next"] = map[string]any{"from": at(1000), "key": "41"}
	h, queries, ctx := logsServer(t,
		logsOf(aLine(at(0), "one")),
		// The read starts before the line shown: an older one was not asked for.
		logsOf(aLine(at(-1000), "older"), aLine(at(0), "one")),
		burst,
		logsOf(aLine(at(1000), "two again")),
		// A line that another server sent late.
		logsOf(aLine(at(500), "late"), aLine(at(1000), "two"), aLine(at(1000), "two again")),
	)
	if code := h.app.Run(ctx, logsArgs("--follow", "--lines", "1")); code != 0 {
		t.Fatalf("exit %d after Ctrl+C: %s", code, h.err)
	}
	texts := make([]string, 0, 4)
	for _, line := range strings.Split(strings.TrimSpace(h.out.String()), "\n") {
		texts = append(texts, strings.SplitN(line, " ", 4)[3])
	}
	if got := strings.Join(texts, ","); got != "one,two,two again,late" {
		t.Fatalf("lines = %s", got)
	}
	for index, want := range []struct{ from, key, order string }{
		{"", "", "newest"},
		{at(-3000), "", "oldest"},
		{at(-3000), "", "oldest"},
		{at(1000), "41", "oldest"},
		{at(-2000), "", "oldest"},
	} {
		query := (*queries)[index]
		if query.Get("from") != want.from || query.Get("key") != want.key || query.Get("order") != want.order {
			t.Fatalf("read %d asked %v, want %v", index, query, want)
		}
	}
}

func TestFollowedLogsShowALateLineOlderThanTheFirst(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)
	at := func(ms int) string { return now.Add(time.Duration(ms) * time.Millisecond).Format(logsTime) }
	// Fewer lines than asked for: nothing was left out, so an older line is a late one.
	h, _, ctx := logsServer(t, logsOf(aLine(at(0), "one")), logsOf(aLine(at(-1000), "late"), aLine(at(0), "one")))
	if code := h.app.Run(ctx, logsArgs("--follow", "--lines", "2")); code != 0 {
		t.Fatalf("exit %d after Ctrl+C: %s", code, h.err)
	}
	if out := h.out.String(); strings.Count(out, "\n") != 2 || !strings.Contains(out, "late") {
		t.Fatalf("stdout = %q", out)
	}
}

func TestLogsReadAPageOfTheLongestLines(t *testing.T) {
	t.Parallel()
	// 16 KiB is the longest line kept, and 500 the most of one answer: 8 MiB.
	now := time.Now().UTC().Truncate(time.Second)
	page := make([]any, 0, logsLimit)
	for index := range logsLimit {
		page = append(page, aLine(now.Add(time.Duration(index)*time.Millisecond).Format(logsTime), strings.Repeat("x", 16<<10)))
	}
	newest := slices.Clone(page)
	slices.Reverse(newest)
	for name, one := range map[string]struct {
		args    []string
		answers []map[string]any
	}{
		"at once":  {logsArgs("--lines", "500"), []map[string]any{logsOf(newest...)}},
		"followed": {logsArgs("--follow"), []map[string]any{logsOf(), logsOf(page...)}},
	} {
		h, _, ctx := logsServer(t, one.answers...)
		if code := h.app.Run(ctx, one.args); code != 0 {
			t.Fatalf("%s: exit %d: %s", name, code, h.err)
		}
		if shown := strings.Count(h.out.String(), "\n"); shown != logsLimit {
			t.Fatalf("%s: %d lines, want %d", name, shown, logsLimit)
		}
	}
}

func TestLogsSayWhatWasNotKept(t *testing.T) {
	t.Parallel()
	h, _, ctx := logsServer(t, map[string]any{"kept": false, "lines": []any{}})
	if code := h.app.Run(ctx, logsArgs()); code != 1 || !strings.Contains(h.err.String(), "keeps no logs") {
		t.Fatalf("exit %d: %s", code, h.err)
	}
	gap := logsOf()
	gap["notKept"] = map[string]any{"from": "2026-12-22T10:00:00Z", "until": "2026-12-23T00:00:00Z"}
	h, _, ctx = logsServer(t, gap, gap)
	if code := h.app.Run(ctx, logsArgs("--follow")); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err)
	}
	if strings.Count(h.err.String(), "from 2026-12-22 10:00 UTC to 2026-12-23 00:00 UTC") != 1 {
		t.Fatalf("stderr = %q", h.err)
	}
}

// An empty answer says so, apart from the lines a script reads, and how to look further.
func TestLogsSayThatThereIsNoLine(t *testing.T) {
	t.Parallel()
	for want, args := range map[string][]string{
		"No line in the last 1h. --since looks further back, up to 720h.\n":            logsArgs(),
		"No line in the last 720h.\n":                                                  logsArgs("--since", "720h"),
		"No line matches in the last 1h30m. --since looks further back, up to 720h.\n": logsArgs("--since", "90m", "--text", "boom"),
	} {
		h, _, ctx := logsServer(t, logsOf())
		if code := h.app.Run(ctx, args); code != 0 || h.out.String() != "" || h.err.String() != want {
			t.Fatalf("exit %d, stdout %q, stderr %q, want %q", code, h.out, h.err, want)
		}
	}
	// A follow waits for the first line instead.
	h, _, ctx := logsServer(t, logsOf(), logsOf())
	if code := h.app.Run(ctx, logsArgs("--follow")); code != 0 || strings.Contains(h.err.String(), "No line") {
		t.Fatalf("exit %d, stderr %q", code, h.err)
	}
}

func TestDatabaseLogsAreShown(t *testing.T) {
	t.Parallel()
	h, _, ctx := logsServer(t, logsOf(aLine("2026-12-22T10:00:00.000000000Z", "LOG:  ready")))
	if code := h.app.Run(ctx, dbArgs("logs orders-db")); code != 0 {
		t.Fatalf("exit %d: %s", code, h.err)
	}
	if h.out.String() != "2026-12-22T10:00:00.000Z LOG:  ready\n" {
		t.Fatalf("stdout = %q", h.out)
	}
}

func TestLogsRefuseBadInputBeforeAnyRequest(t *testing.T) {
	t.Parallel()
	for name, one := range map[string]struct {
		args []string
		code int
	}{
		"no application": {[]string{"logs"}, 2},
		"flags first":    {[]string{"logs", "--follow", "web"}, 2},
		"stream":         {logsArgs("--stream", "both"), 1},
		"replica":        {logsArgs("--replica", "0&limit=1"), 1},
		"no line":        {logsArgs("--lines", "0"), 1},
		"too many lines": {logsArgs("--lines", "501"), 1},
		"no period":      {logsArgs("--since", "0s"), 1},
		"a long period":  {logsArgs("--since", "721h"), 1},
		"long text":      {logsArgs("--text", strings.Repeat("a", 256)+"🚀"), 1},
		"db long text":   {dbArgs("logs orders-db", "--text", strings.Repeat("a", 256)+"🚀"), 1},
		"database":       {dbArgs("logs ../orders"), 1},
	} {
		h, _, ctx := logsServer(t)
		if code := h.app.Run(ctx, one.args); code != one.code {
			t.Errorf("%s: exit %d, want %d: %s", name, code, one.code, h.err)
		}
		if len(h.requests) != 0 {
			t.Errorf("%s: requests = %v", name, h.requests)
		}
	}
}

func TestLogsTextFilterLimit(t *testing.T) {
	t.Parallel()
	boundary := "AbC" + strings.Repeat("x", 252) + "🚀"
	tooLong := "SecretToken" + strings.Repeat("a", 245) + "🚀"
	commands := map[string]func(extra ...string) []string{
		"logs":    logsArgs,
		"db logs": func(extra ...string) []string { return dbArgs("logs orders-db", extra...) },
	}
	for name, buildArgs := range commands {
		// 257 Unicode code points: rejected before any HTTP request, naming flag and limit without repeating filter.
		h, _, ctx := logsServer(t)
		if code := h.app.Run(ctx, buildArgs("--text", tooLong)); code != 1 {
			t.Fatalf("%s over limit: exit %d, want 1: %s", name, code, h.err)
		}
		if len(h.requests) != 0 {
			t.Fatalf("%s over limit: made requests %v", name, h.requests)
		}
		errMsg := h.err.String()
		if !strings.Contains(errMsg, "--text") || !strings.Contains(errMsg, "256") {
			t.Fatalf("%s over limit: stderr = %q, want flag --text and limit 256", name, errMsg)
		}
		if strings.Contains(errMsg, "SecretToken") || strings.Contains(errMsg, "🚀") {
			t.Fatalf("%s over limit: stderr repeated filter value: %q", name, errMsg)
		}

		// 256 Unicode code points (255 ASCII + 🚀): accepted and sent unchanged including case.
		h, queries, ctx := logsServer(t, logsOf(aLine("2026-12-22T10:00:00.000000000Z", "ok")))
		if code := h.app.Run(ctx, buildArgs("--text", boundary)); code != 0 {
			t.Fatalf("%s boundary: exit %d: %s", name, code, h.err)
		}
		if got := (*queries)[0].Get("text"); got != boundary {
			t.Fatalf("%s boundary: query text = %q, want %q", name, got, boundary)
		}

		// Empty and omitted --text continue working without setting the text query parameter.
		for label, extra := range map[string][]string{"empty": {"--text", ""}, "omitted": nil} {
			h, queries, ctx := logsServer(t, logsOf(aLine("2026-12-22T10:00:00.000000000Z", "ok")))
			if code := h.app.Run(ctx, buildArgs(extra...)); code != 0 {
				t.Fatalf("%s %s: exit %d: %s", name, label, code, h.err)
			}
			if (*queries)[0].Has("text") {
				t.Fatalf("%s %s: unexpected text query param %q", name, label, (*queries)[0].Get("text"))
			}
		}
	}
}

func TestLogsOfAnUnknownApplicationFail(t *testing.T) {
	t.Parallel()
	h, _, ctx := logsServer(t)
	args := append([]string{"logs", "missing"}, targetArgs()...)
	if code := h.app.Run(ctx, args); code != 1 || !strings.Contains(h.err.String(), `no application is named "missing"`) {
		t.Fatalf("exit %d: %s", code, h.err)
	}
}
