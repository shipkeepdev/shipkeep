package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
	"github.com/shipkeepdev/shipkeep/lib/config"
)

func (s *Server) configSchema(_ context.Context, _ nothing) (answer, error) {
	var compact bytes.Buffer
	if err := json.Compact(&compact, config.Schema()); err != nil {
		return answer{}, fmt.Errorf("read the schema: %w", err)
	}
	return answer{facts: json.RawMessage(compact.Bytes())}, nil
}

type configInput struct {
	Config string `json:"config" jsonschema:"the text of the shipkeep.yml, in YAML or in JSON"`
}

type issueFacts struct {
	// Where is a JSON pointer, such as /run/port.
	Where string `json:"where"`
	What  string `json:"what"`
}

// readConfig parses a configuration and says what is wrong with it. An error is a failure of the
// check itself.
func readConfig(text string) (value any, issues []issueFacts, err error) {
	value, err = config.Parse([]byte(text))
	if err == nil {
		err = config.Validate(value)
	}
	var invalid *config.ValidationError
	if errors.As(err, &invalid) {
		for _, issue := range invalid.Issues {
			issues = append(issues, issueFacts{Where: client.Clean(issue.Path), What: client.Clean(issue.Message)})
		}
		return nil, issues, nil
	}
	return value, nil, err
}

func (s *Server) checkConfig(_ context.Context, input configInput) (answer, error) {
	_, issues, err := readConfig(input.Config)
	if err != nil {
		return answer{}, err
	}
	if len(issues) > 0 {
		return answer{facts: map[string]any{"valid": false, "issues": issues[:min(len(issues), maxListed)]}}, nil
	}
	return answer{facts: map[string]any{"valid": true}}, nil
}

type proposalInput struct {
	Environment string  `json:"environment,omitempty" jsonschema:"id of the environment where the application would go, from list_environments; not needed when the token deploys to only one"`
	Repository  string  `json:"repository" jsonschema:"owner/name of the repository, as list_repositories gives it"`
	Branch      string  `json:"branch,omitempty" jsonschema:"the repository's default branch when it is not given"`
	Directory   *string `json:"directory,omitempty" jsonschema:"directory of the application, from the root of the repository, when there are several; empty for the root itself"`
	Dockerfile  string  `json:"dockerfile,omitempty" jsonschema:"one of the Dockerfiles of that directory, when it has several"`
}

func (s *Server) proposeConfig(ctx context.Context, input proposalInput) (answer, error) {
	at, err := s.reach.in(input.Environment, runDeployments)
	if err != nil {
		return answer{}, err
	}
	found, err := s.repository(ctx, at, input.Repository)
	if err != nil {
		return answer{}, err
	}
	body := map[string]any{
		"installationId": found.InstallationID, "repositoryId": found.ID,
		"projectId": at.Project, "environmentId": at.Environment,
	}
	if input.Directory != nil { // Empty is a choice, the root. Not given leaves it to the control plane.
		body["directory"] = *input.Directory
	}
	for name, value := range map[string]string{"branch": input.Branch, "dockerfile": input.Dockerfile} {
		if value != "" {
			body[name] = value
		}
	}
	var read struct {
		Repository string          `json:"repository"`
		Branch     string          `json:"branch"`
		CommitSHA  string          `json:"commitSha"`
		Whole      bool            `json:"whole"`
		Compose    bool            `json:"compose"`
		LeftOut    int             `json:"leftOut"`
		Candidates json.RawMessage `json:"candidates"`
		Proposal   json.RawMessage `json:"proposal"`
	}
	if err := s.api.Call(ctx, routes.Proposals, routes.Place{Organization: at.Organization}, nil, body, &read); err != nil {
		return answer{}, err
	}
	facts := map[string]any{"repository": read.Repository, "branch": read.Branch, "commitSha": read.CommitSHA}
	var notes []string
	if !read.Whole {
		notes = append(notes, "The repository is too large to be listed: only its root was looked at. Give `directory` to look elsewhere.")
	}
	if read.LeftOut > 0 {
		notes = append(notes, fmt.Sprintf("%d more applications were found.", read.LeftOut))
	}
	if read.Compose {
		notes = append(notes, "It has a Compose file, which Shipkeep does not deploy yet.")
	}
	proposed := len(read.Proposal) > 0 && string(read.Proposal) != "null"
	if !proposed {
		notes = append(notes, "Nothing is proposed: choose a `directory` among the applications found, or use the shipkeep.yml that is already there.")
	}
	if len(notes) > 0 {
		facts["notes"] = notes
	}
	said := answer{facts: facts}
	for _, part := range []struct {
		what string
		json json.RawMessage
		here bool
	}{
		{"The applications found, as JSON", read.Candidates, len(read.Candidates) > 0},
		{"The proposal: `config` is the shipkeep.yml, as JSON, and the rest is what to ask the user", read.Proposal, proposed},
	} {
		if !part.here {
			continue
		}
		var text bytes.Buffer
		if err := json.Indent(&text, part.json, "", "  "); err != nil {
			return answer{}, errors.New("the control plane sent a proposal that is not valid")
		}
		said.quoted = append(said.quoted, quote(part.what, text.String(), firstLines))
	}
	return said, nil
}

// repository finds one that the organization connected, by its owner/name.
func (s *Server) repository(ctx context.Context, at routes.Place, fullName string) (repository, error) {
	if !s.reach.organizations[at.Organization][readOrganization] {
		return repository{}, mistakef("The token does not read the organization of that environment: it lacks %s.", readOrganization)
	}
	found, err := s.connected(ctx, at)
	if err != nil {
		return repository{}, err
	}
	for _, one := range found.Repositories {
		if strings.EqualFold(one.FullName, fullName) {
			return one, nil
		}
	}
	return repository{}, mistakef("%q is not among the connected repositories. A person adds it to the organization's GitHub App, on the Integrations page.", client.Clean(fullName))
}
