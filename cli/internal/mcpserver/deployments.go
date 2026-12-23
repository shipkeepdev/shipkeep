package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
)

type deployment struct {
	ID          string  `json:"id"`
	ReleaseID   string  `json:"releaseId"`
	State       string  `json:"state"`
	Build       bool    `json:"build"`
	Release     bool    `json:"release"`
	Stop        bool    `json:"stop"`
	Maintenance *string `json:"maintenance"`
	Trigger     string  `json:"trigger"`
	Error       *string `json:"error"`
	StartedAt   string  `json:"startedAt"`
	FinishedAt  *string `json:"finishedAt"`
}

func (d deployment) finished() bool {
	switch d.State {
	case "succeeded", "failed", "cancelled", "rolled_back":
		return true
	default:
		return false
	}
}

// succeededLast is the deployment whose release serves, as the API reads it: the last that succeeded,
// unless it stopped the application or put its maintenance page there.
func succeededLast(all []deployment) (deployment, bool) {
	for _, one := range all {
		if one.State == "succeeded" {
			return one, !one.Stop && (one.Maintenance == nil || *one.Maintenance != "enter")
		}
	}
	return deployment{}, false
}

// release is what a deployment runs. Its configuration, which others may have written, is left out.
type release struct {
	ID          string  `json:"id"`
	Number      int     `json:"number"`
	Image       string  `json:"image"`
	ImageDigest *string `json:"imageDigest"`
	ConfigSHA   string  `json:"configSha"`
	CommitSHA   *string `json:"commitSha"`
}

// releaseFacts tell two releases apart. A return and a new password of a database each make a new one,
// with a new number, of the same commit, image and configuration.
type releaseFacts struct {
	Number           int     `json:"number"`
	Commit           *string `json:"commit,omitempty"`
	Image            string  `json:"image"`
	ImageDigest      *string `json:"imageDigest"`
	ConfigurationSHA string  `json:"configurationSha"`
}

func (r release) facts() *releaseFacts {
	return &releaseFacts{
		Number: r.Number, Commit: r.CommitSHA, Image: r.Image, ImageDigest: r.ImageDigest, ConfigurationSHA: r.ConfigSHA,
	}
}

const releasesTooLarge = "The configurations of the releases are too large to be read here: the page of each deployment shows its release."

// releases are an application's latest ones, by their id. With large configurations, their list can
// pass what the client reads: there are none then, and the note says it.
func (s *Server) releases(ctx context.Context, at routes.Place) (found map[string]release, note string, err error) {
	var all struct {
		Items []release `json:"items"`
	}
	err = s.api.Call(ctx, routes.Releases, at, nil, nil, &all)
	if errors.Is(err, client.ErrTooLarge) {
		return nil, releasesTooLarge, nil
	}
	found = make(map[string]release, len(all.Items))
	for _, one := range all.Items {
		found[one.ID] = one
	}
	return found, "", err
}

type deploymentFacts struct {
	ID    string `json:"id"`
	State string `json:"state"`
	// Does says what it does, when it does not serve a release.
	Does       string  `json:"does,omitempty"`
	Trigger    string  `json:"trigger"`
	StartedAt  string  `json:"startedAt"`
	FinishedAt *string `json:"finishedAt"`
	Error      *string `json:"error,omitempty"`
	// Release is there where a tool reads it, and when the API still lists it.
	Release *releaseFacts `json:"release,omitempty"`
	Page    string        `json:"page"`
}

// with adds the release that a deployment runs.
func (f deploymentFacts) with(ran deployment, releases map[string]release) deploymentFacts {
	if one, ok := releases[ran.ReleaseID]; ok {
		f.Release = one.facts()
	}
	return f
}

func (d deployment) facts(s *Server, at routes.Place) deploymentFacts {
	at.Deployment = d.ID
	does := ""
	switch {
	case d.Stop:
		does = "stops the application"
	case d.Maintenance != nil:
		does = *d.Maintenance + "s maintenance"
	}
	return deploymentFacts{
		ID: d.ID, State: d.State, Does: does, Trigger: d.Trigger, StartedAt: d.StartedAt,
		FinishedAt: d.FinishedAt, Error: d.Error, Page: s.page(at),
	}
}

// deployments are an application's latest ones, the newest first.
func (s *Server) deployments(ctx context.Context, at routes.Place) ([]deployment, error) {
	var found struct {
		Items []deployment `json:"items"`
	}
	err := s.api.Call(ctx, routes.Deployments, at, nil, nil, &found)
	return found.Items, err
}

type deploymentsInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
	Application string `json:"application" jsonschema:"name or id of the application"`
	Limit       int    `json:"limit,omitempty" jsonschema:"how many to list, 10 by default and 50 at most"`
}

func (s *Server) listDeployments(ctx context.Context, input deploymentsInput) (answer, error) {
	at, _, err := s.application(ctx, input.Environment, input.Application, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	all, err := s.deployments(ctx, at)
	if err != nil {
		return answer{}, err
	}
	releases, note, err := s.releases(ctx, at)
	if err != nil {
		return answer{}, err
	}
	most := input.Limit
	if most <= 0 {
		most = 10
	}
	listed := make([]deploymentFacts, 0, min(most, len(all)))
	for _, one := range all[:min(most, len(all))] {
		listed = append(listed, one.facts(s, at).with(one, releases))
	}
	facts := map[string]any{"deployments": listed, "servingDeployment": nil}
	if serving, serves := succeededLast(all); serves {
		facts["servingDeployment"] = serving.ID
	}
	if note != "" {
		facts["note"] = note
	}
	return answer{facts: facts}, nil
}

type deploymentInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
	Application string `json:"application" jsonschema:"name or id of the application"`
	Deployment  string `json:"deployment,omitempty" jsonschema:"id of the deployment; the latest one when it is not given"`
}

// deployment finds the one that a call names, or else the latest that `fits`.
func (s *Server) deployment(
	ctx context.Context, input deploymentInput, fits func(deployment) bool,
) (routes.Place, deployment, error) {
	at, _, err := s.application(ctx, input.Environment, input.Application, readEnvironment)
	if err != nil {
		return at, deployment{}, err
	}
	if input.Deployment != "" {
		if !client.ResourceID.MatchString(input.Deployment) {
			return at, deployment{}, mistake("The id of the deployment is not valid. list_deployments gives them.")
		}
		var found deployment
		at.Deployment = input.Deployment
		err := s.api.Call(ctx, routes.Deployment, at, nil, nil, &found)
		return at, found, err
	}
	all, err := s.deployments(ctx, at)
	if err != nil {
		return at, deployment{}, err
	}
	for _, one := range all {
		if fits(one) {
			at.Deployment = one.ID
			return at, one, nil
		}
	}
	return at, deployment{}, mistake("The application has no such deployment.")
}

type stepFacts struct {
	State  string  `json:"state"`
	At     string  `json:"at"`
	Reason *string `json:"reason,omitempty"`
}

type actionFacts struct {
	Kind     string  `json:"kind"`
	Server   string  `json:"server"`
	Step     string  `json:"step,omitempty"`
	Outcome  string  `json:"outcome"`
	Reason   *string `json:"reason"`
	Attempts int     `json:"attempts"`
}

type followFacts struct {
	Deployment deploymentFacts `json:"deployment"`
	Ended      bool            `json:"ended"`
	Steps      []stepFacts     `json:"steps"`
	// Failures are what the servers could not do, in order.
	Failures []actionFacts `json:"failures,omitempty"`
	// Serving is the deployment whose release still serves after one that did not succeed.
	Serving   *deploymentFacts `json:"serving,omitempty"`
	Note      string           `json:"note,omitempty"`
	Addresses []addressFacts   `json:"addresses,omitempty"`
	Next      string           `json:"next,omitempty"`
}

func (s *Server) followDeployment(ctx context.Context, input deploymentInput) (answer, error) {
	at, found, err := s.deployment(ctx, input, func(deployment) bool { return true })
	if err != nil {
		return answer{}, err
	}
	if found, err = s.ended(ctx, at, found); err != nil {
		return answer{}, err
	}
	releases, note, err := s.releases(ctx, at)
	if err != nil {
		return answer{}, err
	}
	facts := followFacts{Deployment: found.facts(s, at).with(found, releases), Ended: found.finished(), Note: note}
	var timeline struct {
		Steps []struct {
			To     string  `json:"to"`
			At     string  `json:"at"`
			Reason *string `json:"reason"`
		} `json:"steps"`
		Actions []struct {
			Kind     string  `json:"kind"`
			NodeName string  `json:"nodeName"`
			Step     string  `json:"step"`
			Outcome  string  `json:"outcome"`
			Reason   *string `json:"reason"`
			Attempts int     `json:"attempts"`
		} `json:"actions"`
		Truncated bool `json:"truncated"`
	}
	if err := s.api.Call(ctx, routes.Timeline, at, nil, nil, &timeline); err != nil {
		return answer{}, err
	}
	// A stop, or a change of maintenance, starts nothing beside what serves.
	touched := found.Stop || found.Maintenance != nil
	for _, one := range timeline.Steps {
		touched = touched || one.To == "draining"
		facts.Steps = append(facts.Steps, stepFacts{State: one.To, At: one.At, Reason: one.Reason})
	}
	building := false
	for _, one := range timeline.Actions {
		switch one.Outcome {
		case "refused", "failed", "expired":
			building = building || one.Kind == "buildImage"
			facts.Failures = append(facts.Failures, actionFacts{
				Kind: one.Kind, Server: one.NodeName, Step: one.Step, Outcome: one.Outcome, Reason: one.Reason, Attempts: one.Attempts,
			})
		}
	}
	if timeline.Truncated {
		facts.Note = strings.TrimSpace(facts.Note + " It took more actions than are listed: a later failure may be missing here. Its page shows its state.")
	}
	switch {
	case !facts.Ended:
		facts.Next = "It has not ended. Call follow_deployment again."
	case found.State == "succeeded":
		if facts.Addresses, err = s.addresses(ctx, at); err != nil {
			return answer{}, err
		}
	case building:
		facts.Next = "The build failed: read_logs with `of` set to \"build\" gives its output."
	case found.State == "failed":
		facts.Next = "read_logs gives the output of the application, or of its release command with `of` set to \"release\"."
	}
	if found.State == "failed" || found.State == "cancelled" {
		serving, said, err := s.afterFailure(ctx, at, touched, releases)
		if err != nil {
			return answer{}, err
		}
		facts.Serving, facts.Next = serving, strings.TrimSpace(facts.Next+" "+said)
	}
	return answer{facts: facts}, nil
}

// afterFailure says what serves once a deployment did not succeed, so that nobody rolls back an
// application that is well. One that had touched what serves leaves that to the replicas.
func (s *Server) afterFailure(
	ctx context.Context, at routes.Place, touched bool, releases map[string]release,
) (*deploymentFacts, string, error) {
	if touched {
		return nil, "It ended once it had begun to change what serves: get_application gives the replicas that run now.", nil
	}
	all, err := s.deployments(ctx, at)
	if err != nil {
		return nil, "", err
	}
	last, serves := succeededLast(all)
	if !serves {
		return nil, "", nil
	}
	facts := last.facts(s, at).with(last, releases)
	return &facts, "It replaced nothing: `serving` serves, or is being put back. Correct the cause, and do not roll back.", nil
}

// ended waits for a deployment to end, as long as one call may last. An answer that fails for a reason
// that passes is asked again: the deployment does not depend on it.
func (s *Server) ended(ctx context.Context, at routes.Place, found deployment) (deployment, error) {
	// The requests end with the time that a call may last, and not only the pauses between them.
	within, stop := context.WithTimeout(ctx, s.options.FollowFor)
	defer stop()
	for !found.finished() {
		pause := time.NewTimer(s.options.FollowEvery)
		select {
		case <-within.Done():
			pause.Stop()
			if err := ctx.Err(); err != nil {
				return found, fmt.Errorf("follow the deployment: %w", err)
			}
			return found, nil
		case <-pause.C:
		}
		var next deployment
		err := s.api.Call(within, routes.Deployment, at, nil, nil, &next)
		switch {
		case err == nil:
			found = next
		case within.Err() != nil: // The next turn says why it ended.
		case !client.Passes(err):
			return found, err
		}
	}
	return found, nil
}

const (
	defaultLines = 100
	// maxPages bounds a read of a deployment's output, which starts at its beginning: 20,000 lines.
	maxPages = 40
	pageSize = 500
	// fewLines, of 16 KiB at most each, fit in an answer whatever JSON makes of them.
	fewLines = 25
)

type logsInput struct {
	Environment  string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
	Application  string `json:"application" jsonschema:"name or id of the application"`
	Of           string `json:"of,omitempty" jsonschema:"application (the default), build or release: the output of the replicas, of a deployment's build or of its release command"`
	Deployment   string `json:"deployment,omitempty" jsonschema:"for build and release: id of the deployment; the latest one that had a build or a release command when it is not given"`
	Contains     string `json:"contains,omitempty" jsonschema:"only the lines that contain this text, matched with its case; at most 256 characters"`
	Lines        int    `json:"lines,omitempty" jsonschema:"how many lines, the latest ones: 100 by default and 500 at most"`
	Stream       string `json:"stream,omitempty" jsonschema:"for the application: stdout or stderr only"`
	Replica      *int   `json:"replica,omitempty" jsonschema:"for the application: one replica only, numbered from 0"`
	SinceMinutes int    `json:"since_minutes,omitempty" jsonschema:"for the application: how far back to read, 60 minutes by default"`
}

type outputLine struct {
	Time      string `json:"time"`
	Stream    string `json:"stream"`
	Instance  *int   `json:"instance"`
	Line      string `json:"line"`
	Truncated bool   `json:"truncated"`
}

type outputPage struct {
	Kept    bool `json:"kept"`
	NotKept *struct {
		From  string `json:"from"`
		Until string `json:"until"`
	} `json:"notKept"`
	Lines []outputLine `json:"lines"`
	Next  *struct {
		From string `json:"from"`
		Key  string `json:"key"`
	} `json:"next"`
}

func (s *Server) readLogs(ctx context.Context, input logsInput) (answer, error) {
	if input.Lines <= 0 {
		input.Lines = defaultLines
	}
	input.Lines = min(input.Lines, maxQuotedLines)
	if utf8.RuneCountInString(input.Contains) > 256 {
		return answer{}, mistake("`contains` holds at most 256 characters.")
	}
	switch input.Of {
	case "", "application":
		return s.applicationLogs(ctx, input)
	case "build":
		return s.deploymentOutput(ctx, input, routes.BuildOutput, "build", func(d deployment) bool { return d.Build })
	case "release":
		return s.deploymentOutput(ctx, input, routes.ReleaseOutput, "release command", func(d deployment) bool { return d.Release })
	default:
		return answer{}, mistake("`of` is one of application, build and release.")
	}
}

func (s *Server) applicationLogs(ctx context.Context, input logsInput) (answer, error) {
	at, found, err := s.application(ctx, input.Environment, input.Application, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	query := url.Values{"order": {"newest"}, "limit": {strconv.Itoa(input.Lines)}}
	if input.Contains != "" {
		query.Set("text", input.Contains)
	}
	if input.Stream != "" {
		query.Set("stream", input.Stream)
	}
	if input.Replica != nil {
		query.Set("instance", strconv.Itoa(*input.Replica))
	}
	if input.SinceMinutes > 0 {
		query.Set("from", time.Now().Add(-time.Duration(input.SinceMinutes)*time.Minute).UTC().Format(time.RFC3339))
	}
	page, err := s.output(ctx, routes.ApplicationOutput, at, query)
	if err != nil {
		return answer{}, err
	}
	// The newest come first, and a log is read in the order it was written.
	lines := make([]outputLine, 0, len(page.Lines))
	for index := len(page.Lines) - 1; index >= 0; index-- {
		lines = append(lines, page.Lines[index])
	}
	facts := outputFacts(page, lines)
	facts["application"] = found.Name
	if page.NotKept != nil {
		facts["notKept"] = page.NotKept
	}
	if len(lines) == 0 && page.Kept {
		facts["note"] = "No line in this period. `since_minutes` reads further back."
	}
	return outputAnswer(facts, "The latest lines of the application, in the order they were written", lines), nil
}

// deploymentOutput reads an output from its start, as the API gives it, and keeps its last lines: a
// failure is at the end.
func (s *Server) deploymentOutput(
	ctx context.Context, input logsInput, from routes.Route, what string, fits func(deployment) bool,
) (answer, error) {
	at, found, err := s.deployment(ctx, deploymentInput{
		Environment: input.Environment, Application: input.Application, Deployment: input.Deployment,
	}, fits)
	if err != nil {
		return answer{}, err
	}
	if !fits(found) {
		return answer{}, mistakef("This deployment has no %s.", what)
	}
	var lines []outputLine
	var page outputPage
	query := url.Values{"limit": {strconv.Itoa(pageSize)}}
	whole, read := false, 0
	for range maxPages {
		if page, err = s.output(ctx, from, at, query); err != nil {
			return answer{}, err
		}
		read += len(page.Lines)
		for _, line := range page.Lines {
			if strings.Contains(line.Line, input.Contains) {
				lines = append(lines, line)
			}
		}
		lines = lines[max(0, len(lines)-input.Lines):]
		// A page can hold fewer lines than asked and not be the last: lines sent twice show once.
		if page.Next == nil {
			whole = true
			break
		}
		query.Set("from", page.Next.From)
		query.Del("key")
		if page.Next.Key != "" {
			query.Set("key", page.Next.Key)
		}
	}
	facts := outputFacts(page, lines)
	facts["deployment"] = found.facts(s, at)
	if !whole {
		facts["note"] = "Only the first " + strconv.Itoa(read) + " lines of the output were read."
	}
	return outputAnswer(facts, "The latest lines of the "+what, lines), nil
}

// output reads one page. Long lines can make it larger than the client reads: it is then asked again
// with half the lines, down to a few, which always fit. The query keeps the size that fitted.
func (s *Server) output(ctx context.Context, from routes.Route, at routes.Place, query url.Values) (outputPage, error) {
	for {
		var page outputPage
		err := s.api.Call(ctx, from, at, query, nil, &page)
		limit, _ := strconv.Atoi(query.Get("limit"))
		if !errors.Is(err, client.ErrTooLarge) || limit <= fewLines {
			return page, err
		}
		query.Set("limit", strconv.Itoa(max(fewLines, limit/2)))
	}
}

func outputFacts(page outputPage, lines []outputLine) map[string]any {
	facts := map[string]any{"lines": len(lines)}
	if !page.Kept {
		facts["note"] = "This installation keeps no logs."
	}
	return facts
}

func outputAnswer(facts map[string]any, what string, lines []outputLine) answer {
	if len(lines) == 0 {
		return answer{facts: facts}
	}
	var text strings.Builder
	for _, line := range lines {
		text.WriteString(line.Time)
		if line.Instance != nil {
			text.WriteString(" replica " + strconv.Itoa(*line.Instance) + " " + line.Stream)
		}
		text.WriteString("  " + strings.ReplaceAll(line.Line, "\n", " "))
		if line.Truncated {
			text.WriteString(" [cut]")
		}
		text.WriteString("\n")
	}
	return answer{facts: facts, quoted: []string{quote(what, text.String(), lastLines)}}
}
