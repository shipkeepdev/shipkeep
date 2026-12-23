package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// answer is what a tool says: facts, as JSON, then texts by others, each in its own block. It is never
// the protocol's structured content, which a program may show alone, without the words of a block.
type answer struct {
	facts  any
	quoted []string
}

// mistake is an error of the call itself, in words for the assistant.
type mistake string

func (m mistake) Error() string { return string(m) }

func mistakef(format string, values ...any) error {
	return mistake(fmt.Sprintf(format, values...))
}

// unanswered is the error of a request that may have changed something all the same: its answer was
// lost, or was an error of the control plane itself and not a refusal.
type unanswered struct {
	err error
	// check is the tool that tells.
	check string
}

func (u *unanswered) Error() string { return u.err.Error() }
func (u *unanswered) Unwrap() error { return u.err }

func (a answer) result() *mcp.CallToolResult {
	result := &mcp.CallToolResult{}
	if a.facts != nil {
		text, err := factsText(a.facts)
		if err != nil {
			return refusal(err)
		}
		result.Content = append(result.Content, &mcp.TextContent{Text: text})
	}
	for _, text := range a.quoted {
		result.Content = append(result.Content, &mcp.TextContent{Text: text})
	}
	return result
}

// factsText writes facts as JSON: a name or a branch inside is always a JSON string. What a person
// would not see in one is written as its escape, so that the name stays what it is.
func factsText(facts any) (string, error) {
	var text bytes.Buffer
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(facts); err != nil {
		return "", fmt.Errorf("encode the answer: %w", err)
	}
	shown := escapeHidden(string(bytes.TrimSpace(text.Bytes())))
	if len(shown) > maxQuotedBytes {
		return "", mistake("The answer is larger than 64 KiB. Ask for less.")
	}
	return shown, nil
}

// refusal answers an error for the assistant to read. What the control plane says of one can quote a
// repository's file, so it always goes in a block.
func refusal(err error) *mcp.CallToolResult {
	said := []string{}
	var problem *client.ProblemError
	var wrong mistake
	switch {
	case errors.As(err, &problem):
		said = append(said, refused(problem))
		if problem.Detail != "" {
			said = append(said, quote("What the control plane said", problem.Detail, firstLines))
		}
		if len(problem.Details) > 0 {
			said = append(said, quote("Its details, as JSON", string(problem.Details), firstLines))
		}
	case errors.As(err, &wrong):
		said = append(said, wrong.Error())
	case errors.Is(err, context.Canceled):
		said = append(said, "The call was cancelled.")
	default:
		said = append(said, client.Clean(err.Error()))
	}
	var perhaps *unanswered
	if errors.As(err, &perhaps) {
		said = append(said, "This may have been done all the same. Look with "+perhaps.check+" before you try again.")
	}
	result := &mcp.CallToolResult{IsError: true}
	for _, text := range said {
		result.Content = append(result.Content, &mcp.TextContent{Text: text})
	}
	return result
}

func refused(problem *client.ProblemError) string {
	code := client.Clean(problem.Code)
	if code == "" {
		code = "no code"
	}
	text := fmt.Sprintf("The control plane refused this: HTTP %d, %s.", problem.Status, code)
	if problem.Status >= http.StatusInternalServerError {
		text = fmt.Sprintf("The control plane did not answer this as it should: HTTP %d, %s.", problem.Status, code)
	}
	switch problem.Status {
	case http.StatusUnauthorized:
		text += " The API token may have expired or been revoked: a person has to give a new one."
	case http.StatusForbidden:
		text += " The API token, or the person it belongs to, may not do this."
	case http.StatusTooManyRequests:
		text += " Wait a minute before trying again."
	}
	return text
}
