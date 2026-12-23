package mcpserver

import (
	"context"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
)

const (
	// atOnce is how many requests one call makes at the same time.
	atOnce = 4
	// maxListed is how many entries one answer lists.
	maxListed = 100
)

// each works on every index, a few at a time, and returns the error of the first one that failed.
func each(ctx context.Context, count int, work func(ctx context.Context, index int) error) error {
	failures := make([]error, count)
	turns := make(chan struct{}, atOnce)
	var all sync.WaitGroup
	for index := range count {
		all.Add(1)
		go func() {
			defer all.Done()
			turns <- struct{}{}
			defer func() { <-turns }()
			if failures[index] = ctx.Err(); failures[index] == nil {
				failures[index] = work(ctx, index)
			}
		}()
	}
	all.Wait()
	for _, err := range failures {
		if err != nil {
			return err
		}
	}
	return nil
}

type nothing struct{}

type environmentFacts struct {
	ID           string       `json:"id"`
	Name         string       `json:"name,omitempty"`
	Kind         string       `json:"kind,omitempty"`
	Protected    bool         `json:"protected"`
	Project      projectFacts `json:"project"`
	Organization string       `json:"organization"`
	MayDeploy    bool         `json:"mayDeploy"`
	Page         string       `json:"page"`
	// Unavailable says why the control plane gave nothing of it, such as an environment deleted since
	// the token was made.
	Unavailable string `json:"unavailable,omitempty"`
}

type projectFacts struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

func (s *Server) listEnvironments(ctx context.Context, _ nothing) (answer, error) {
	reached := s.reach.environments
	found := make([]environmentFacts, len(reached))
	err := each(ctx, len(reached), func(ctx context.Context, index int) error {
		one := reached[index]
		facts := environmentFacts{
			ID: one.place.Environment, Organization: one.place.Organization,
			Project:   projectFacts{ID: one.place.Project},
			MayDeploy: one.may[runDeployments], Page: s.page(one.place),
		}
		if err := s.api.Call(ctx, routes.Environment, one.place, nil, nil, &facts); err != nil {
			code, gone := goneCode(err)
			if !gone {
				return err
			}
			facts.Unavailable = code
		}
		facts.ID, facts.Organization = one.place.Environment, one.place.Organization
		if s.reach.projects[one.place.Project][readProject] && facts.Unavailable == "" {
			if err := s.api.Call(ctx, routes.Project, one.place, nil, nil, &facts.Project); err != nil {
				return err
			}
			facts.Project.ID = one.place.Project
		}
		found[index] = facts
		return nil
	})
	if err != nil {
		return answer{}, err
	}
	return answer{facts: map[string]any{"environments": found}}, nil
}

// page is the address, in the web interface, of the most precise thing that a place names.
func (s *Server) page(at routes.Place) string {
	address := s.api.Origin() + "/orgs/" + at.Organization
	for _, level := range []struct{ name, id string }{
		{"projects", at.Project}, {"environments", at.Environment},
		{"applications", at.Application}, {"deployments", at.Deployment},
	} {
		if level.id == "" {
			break
		}
		address += "/" + level.name + "/" + level.id
	}
	return address
}

type organizationInput struct {
	Organization string `json:"organization,omitempty" jsonschema:"id of the organization; not needed when the token reaches only one"`
}

type serverFacts struct {
	ID                string            `json:"id"`
	Name              string            `json:"name"`
	Status            string            `json:"status"`
	Labels            map[string]string `json:"labels"`
	ApplicationDomain *string           `json:"applicationDomain"`
}

func (s *Server) listServers(ctx context.Context, input organizationInput) (answer, error) {
	at, err := s.reach.of(input.Organization, manageServers)
	if err != nil {
		return answer{}, err
	}
	var found struct {
		Items      []serverFacts `json:"items"`
		NextCursor *string       `json:"nextCursor"`
	}
	query := url.Values{"limit": {strconv.Itoa(maxListed)}}
	if err := s.api.Call(ctx, routes.Servers, at, query, nil, &found); err != nil {
		return answer{}, err
	}
	facts := map[string]any{"servers": found.Items}
	if found.NextCursor != nil {
		facts["note"] = "Only the first " + strconv.Itoa(maxListed) + " servers are listed."
	}
	return answer{facts: facts}, nil
}

type repositoriesInput struct {
	Organization string `json:"organization,omitempty" jsonschema:"id of the organization; not needed when the token reaches only one"`
	Search       string `json:"search,omitempty" jsonschema:"text that the owner/name of the repository contains"`
}

type repository struct {
	InstallationID int64  `json:"installationId"`
	ID             int64  `json:"id"`
	FullName       string `json:"fullName"`
	DefaultBranch  string `json:"defaultBranch"`
	Private        bool   `json:"private"`
}

type repositories struct {
	Repositories []repository `json:"repositories"`
	Truncated    bool         `json:"truncated"`
	Unreachable  []int64      `json:"unreachable"`
}

func (s *Server) connected(ctx context.Context, at routes.Place) (repositories, error) {
	var found repositories
	err := s.api.Call(ctx, routes.Repositories, routes.Place{Organization: at.Organization}, nil, nil, &found)
	return found, err
}

func (s *Server) listRepositories(ctx context.Context, input repositoriesInput) (answer, error) {
	at, err := s.reach.of(input.Organization, readOrganization)
	if err != nil {
		return answer{}, err
	}
	found, err := s.connected(ctx, at)
	if err != nil {
		return answer{}, err
	}
	type repositoryFacts struct {
		FullName      string `json:"fullName"`
		DefaultBranch string `json:"defaultBranch"`
		Private       bool   `json:"private"`
	}
	listed, more := []repositoryFacts{}, false
	for _, one := range found.Repositories {
		if !strings.Contains(strings.ToLower(one.FullName), strings.ToLower(input.Search)) {
			continue
		}
		if len(listed) == maxListed {
			more = true
			break
		}
		listed = append(listed, repositoryFacts{FullName: one.FullName, DefaultBranch: one.DefaultBranch, Private: one.Private})
	}
	facts := map[string]any{"repositories": listed}
	switch {
	case more:
		facts["note"] = "There are more. Give `search` to find one."
	case found.Truncated:
		facts["note"] = "The organization connected more repositories than the control plane lists: some cannot be found here, nor with `search`."
	}
	if len(found.Unreachable) > 0 {
		facts["unreachable"] = "GitHub did not answer for a part of the accounts connected: their repositories are missing here."
	}
	return answer{facts: facts}, nil
}

func (s *Server) listSecretNames(ctx context.Context, input environmentInput) (answer, error) {
	at, err := s.reach.in(input.Environment, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	var found struct {
		Items []struct {
			Name      string `json:"name"`
			UpdatedAt string `json:"updatedAt"`
		} `json:"items"`
	}
	if err := s.api.Call(ctx, routes.SecretNames, at, nil, nil, &found); err != nil {
		return answer{}, err
	}
	facts := map[string]any{"secrets": found.Items, "giveOne": secretHelp(s, at)}
	if len(found.Items) >= mostNamed {
		facts["note"] = "Only the first " + strconv.Itoa(mostNamed) + " names are listed: the environment may hold others."
	}
	return answer{facts: facts}, nil
}

// secretHelp says how a person gives a secret, since no tool does.
func secretHelp(s *Server, at routes.Place) string {
	return "A person gives a secret in a terminal, with `shipkeep secrets set NAME --org " + at.Organization +
		" --project " + at.Project + " --env " + at.Environment +
		"`, which asks for the value without showing it, or on the Secrets tab of " +
		s.page(routes.Place{Organization: at.Organization, Project: at.Project, Environment: at.Environment}) +
		". Never ask for the value in this conversation."
}
