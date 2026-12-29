package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

const (
	// logsPeriod is what the control plane searches when it is given no start.
	logsPeriod = time.Hour
	// longestLogs is the longest period of one search: how long the lines are kept.
	longestLogs = 30 * 24 * time.Hour
	// clockMargin keeps the longest period within that bound while the request travels.
	clockMargin = time.Minute
	// logsLimit is the most lines of one answer.
	logsLimit = 500
	// maxLogText is the most Unicode code points of a --text filter, matching the API's MAX_LOG_TEXT.
	maxLogText = 256
	// largestLogs is the most bytes of one answer: what the control plane itself takes from its log
	// store. A line holds up to 16 KiB, so a page of them passes what the other routes ever send.
	largestLogs = 16 << 20
	// logsOverlap is how far before its newest line a follow reads again: lines of several servers
	// arrive in batches, so an earlier one can come after a later one.
	logsOverlap = 3 * time.Second
	// logsPagePause is between two pages of a burst, which are read without waiting for a turn.
	logsPagePause = 50 * time.Millisecond
	// logsTime has the nine digits of the API's times, which therefore sort as text.
	logsTime = "2006-01-02T15:04:05.000000000Z"
)

var (
	replicaNumber = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,2})$`)
	// terminalSequence is what colors a line: removed whole, since Clean would leave its letters.
	terminalSequence = regexp.MustCompile("\x1b\\[[0-?]*[ -/]*[@-~]")
)

type logLine struct {
	Time      string `json:"time"`
	Stream    string `json:"stream"`
	Instance  int    `json:"instance"`
	Line      string `json:"line"`
	Truncated bool   `json:"truncated"`
}

type logCursor struct {
	From string  `json:"from"`
	Key  *string `json:"key"`
}

type logsAnswer struct {
	Kept    bool       `json:"kept"`
	Lines   []logLine  `json:"lines"`
	Next    *logCursor `json:"next"`
	NotKept *struct {
		From  string `json:"from"`
		Until string `json:"until"`
	} `json:"notKept"`
}

// logsFlags are those of every command that shows logs.
type logsFlags struct {
	follow *bool
	since  *time.Duration
	lines  *int
	text   *string
}

func (a *App) logsFlags(set *flag.FlagSet) logsFlags {
	return logsFlags{
		follow: set.Bool("follow", false, "go on with the new lines, until Ctrl+C"),
		since:  set.Duration("since", logsPeriod, "how far back to look, 720h at most"),
		lines:  set.Int("lines", 200, "how many of the latest lines to show, 500 at most"),
		text:   set.String("text", "", "only the lines that contain this text, matched with its case"),
	}
}

// check refuses what the API would, before any request.
func (f logsFlags) check() error {
	if *f.since <= 0 || *f.since > longestLogs {
		return errors.New("--since must be more than 0 and 720h at most")
	}
	if *f.lines < 1 || *f.lines > logsLimit {
		return fmt.Errorf("--lines must be between 1 and %d", logsLimit)
	}
	if utf8.RuneCountInString(*f.text) > maxLogText {
		return fmt.Errorf("--text must be %d characters at most", maxLogText)
	}
	return nil
}

// logs shows the lines an application wrote.
func (a *App) logs(ctx context.Context, args []string) error {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(a.Err, "shipkeep logs needs an APPLICATION, its name")
		return errUsage
	}
	name, rest := args[0], args[1:]
	set := a.flags("logs")
	where := a.targetFlags(set)
	flags := a.logsFlags(set)
	stream := set.String("stream", "", "only stdout, or only stderr")
	only := set.String("replica", "", "only this replica, numbered from 0")
	if helpAsked(name) {
		return parse(set, []string{"-h"})
	}
	if strings.HasPrefix(name, "-") {
		_, _ = fmt.Fprintln(a.Err, "shipkeep logs needs an APPLICATION, its name, before the flags")
		return errUsage
	}
	if err := parse(set, rest); err != nil {
		return err
	}
	if err := flags.check(); err != nil {
		return err
	}
	if *stream != "" && *stream != "stdout" && *stream != "stderr" {
		return errors.New("--stream must be stdout or stderr")
	}
	if *only != "" && !replicaNumber.MatchString(*only) {
		return errors.New("--replica must be a number, from 0")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findApplication(ctx, api, path, name)
	if err != nil {
		return err
	}
	if found == nil {
		return fmt.Errorf("no application is named %q here", client.Clean(name))
	}
	filters := url.Values{}
	if *stream != "" {
		filters.Set("stream", *stream)
	}
	if *only != "" {
		filters.Set("instance", *only)
	}
	return a.showLogs(ctx, api, path+"/applications/"+found.ID+"/logs", filters, flags, func(line logLine) string {
		return fmt.Sprintf("r%d %s ", line.Instance, client.Clean(line.Stream))
	})
}

// dbLogs shows the lines a database wrote. Its engine writes them all to one stream, from one container.
func (a *App) dbLogs(ctx context.Context, name string, args []string) error {
	set := a.flags("db logs")
	where := a.targetFlags(set)
	flags := a.logsFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	if err := flags.check(); err != nil {
		return err
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findDatabase(ctx, api, path, name)
	if err != nil {
		return err
	}
	return a.showLogs(ctx, api, path+"/databases/"+found.ID+"/logs", url.Values{}, flags,
		func(logLine) string { return "" })
}

// showLogs prints the latest lines, oldest first, then the new ones when they are followed.
func (a *App) showLogs(
	ctx context.Context, api *client.Client, route string, filters url.Values, flags logsFlags,
	origin func(logLine) string,
) error {
	api = api.Accepting(largestLogs)
	if *flags.text != "" {
		filters.Set("text", *flags.text)
	}
	start := ""
	// The control plane's own clock says when the default period starts.
	if *flags.since != logsPeriod {
		start = time.Now().Add(-min(*flags.since, longestLogs-clockMargin)).UTC().Format(logsTime)
	}
	page := func(at logCursor, limit int, order string) string {
		query := url.Values{"limit": {strconv.Itoa(limit)}, "order": {order}}
		for name, values := range filters {
			query[name] = values
		}
		if at.From != "" {
			query.Set("from", at.From)
		}
		if at.Key != nil {
			query.Set("key", *at.Key)
		}
		return route + "?" + query.Encode()
	}

	printer := &logPrinter{app: a, origin: origin, seen: map[string]string{}}
	var latest logsAnswer
	if err := api.Do(ctx, "GET", page(logCursor{From: start}, *flags.lines, "newest"), nil, &latest); err != nil {
		return err
	}
	slices.Reverse(latest.Lines)
	if err := printer.print(latest); err != nil {
		return err
	}
	if !*flags.follow {
		if len(latest.Lines) == 0 {
			a.sayNoLine(*flags.since, len(filters) > 0)
		}
		return nil
	}
	printer.first = start
	if len(latest.Lines) == *flags.lines {
		// The lines before those asked for are not new. With fewer, none was left out.
		printer.first = latest.Lines[0].Time
	}

	watch := a.watch(api, "", "the logs. The application goes on")
	turn := watch.every
	at := printer.resume(start)
	for {
		watch.path = page(at, logsLimit, "oldest")
		var fresh logsAnswer
		if err := watch.next(ctx, &fresh); err != nil {
			if ctx.Err() != nil {
				return nil //nolint:nilerr // Ctrl+C is how a follow ends.
			}
			return err
		}
		if err := printer.print(fresh); err != nil {
			return err
		}
		if fresh.Next != nil && !fresh.Next.same(at) {
			at, watch.every = *fresh.Next, logsPagePause
			continue
		}
		at, watch.every = printer.resume(start), turn
	}
}

// sayNoLine tells an empty answer from a command that did nothing, apart from the lines a script reads.
func (a *App) sayNoLine(since time.Duration, filtered bool) {
	period := since.String()
	if strings.HasSuffix(period, "m0s") {
		period = strings.TrimSuffix(period, "0s")
	}
	if strings.HasSuffix(period, "h0m") {
		period = strings.TrimSuffix(period, "0m")
	}
	text := "No line"
	if filtered {
		text += " matches"
	}
	text += " in the last " + period + "."
	if since < longestLogs {
		text += " --since looks further back, up to 720h."
	}
	_, _ = fmt.Fprintln(a.Err, text)
}

func (c logCursor) same(other logCursor) bool {
	if c.From != other.From || (c.Key == nil) != (other.Key == nil) {
		return false
	}
	return c.Key == nil || *c.Key == *other.Key
}

// logPrinter prints each line once: a follow reads the last seconds again.
type logPrinter struct {
	app    *App
	origin func(logLine) string
	// seen has the time of each line printed lately, by what makes it the same line.
	seen map[string]string
	// first is the time before which a follow shows nothing, and newest of the last line shown.
	first, newest string
	// gap is the start of the unkept lines already told.
	gap string
}

func (p *logPrinter) print(answer logsAnswer) error {
	if !answer.Kept {
		return errors.New("this installation keeps no logs: its control plane has no log store")
	}
	if gap := answer.NotKept; gap != nil && gap.From != p.gap {
		p.gap = gap.From
		_, _ = fmt.Fprintf(p.app.Err, "The organization reached its log volume of the day: no line is kept from %s to %s.\n",
			moment(gap.From), moment(gap.Until))
	}
	for _, line := range answer.Lines {
		at, err := time.Parse(time.RFC3339Nano, line.Time)
		if err != nil {
			return errors.New("the control plane sent a line with an invalid time")
		}
		// One length for every time, so that they compare as text.
		stamp := at.UTC().Format(logsTime)
		key := fmt.Sprintf("%s|%d|%s|%s", stamp, line.Instance, line.Stream, line.Line)
		if _, printed := p.seen[key]; printed || stamp < p.first {
			continue
		}
		p.seen[key] = stamp
		p.newest = max(p.newest, stamp)
		cut := ""
		if line.Truncated {
			cut = " …"
		}
		if _, err := fmt.Fprintf(p.app.Out, "%s %s%s%s\n",
			at.UTC().Format("2006-01-02T15:04:05.000Z"), p.origin(line), printable(line.Line), cut); err != nil {
			return fmt.Errorf("write the logs: %w", err)
		}
	}
	return nil
}

// resume is where the next turn of a follow reads from: a little before the newest line, or from the
// start while there is none. It forgets the lines that no read can bring again.
func (p *logPrinter) resume(start string) logCursor {
	from := start
	if newest, err := time.Parse(logsTime, p.newest); err == nil {
		from = newest.Add(-logsOverlap).Format(logsTime)
	}
	if from != "" {
		// Nothing older is kept, and the API refuses a longer period.
		from = max(from, time.Now().Add(clockMargin-longestLogs).UTC().Format(logsTime))
	}
	for key, stamp := range p.seen {
		if stamp < from {
			delete(p.seen, key)
		}
	}
	return logCursor{From: from}
}

// printable is a line of a program as a terminal may show it: its colors and its control characters
// removed, its tabs, which indent stack traces, as spaces.
func printable(line string) string {
	return client.Clean(strings.ReplaceAll(terminalSequence.ReplaceAllString(line, ""), "\t", "    "))
}
