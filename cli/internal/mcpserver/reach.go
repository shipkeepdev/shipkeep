package mcpserver

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
)

// The permissions that the tools ask for (packages/domain, PERMISSIONS).
const (
	readEnvironment  = "environment.read"
	readOrganization = "organization.read"
	readProject      = "project.read"
	manageServers    = "node.manage"
	runDeployments   = "deploy.run"
)

type scope struct {
	Permission     string `json:"permission"`
	OrganizationID string `json:"organizationId"`
	ProjectID      string `json:"projectId"`
	EnvironmentID  string `json:"environmentId"`
}

// environment is one that the token names, with what it may do there.
type environment struct {
	place routes.Place
	may   map[string]bool
}

// reach is what the token of this server can do. The control plane decides each request again: this
// only spares the assistant the tools that could never work, and the identifiers it has no list of.
type reach struct {
	token         string
	expiresAt     string
	environments  []environment
	organizations map[string]map[string]bool
	projects      map[string]map[string]bool
}

func readReach(ctx context.Context, api *routes.Caller, only string) (reach, error) {
	var token struct {
		Name      string  `json:"name"`
		ExpiresAt string  `json:"expiresAt"`
		Scopes    []scope `json:"scopes"`
	}
	err := api.Call(ctx, routes.CurrentToken, routes.Place{}, nil, nil, &token)
	var problem *client.ProblemError
	if errors.As(err, &problem) && problem.Status == http.StatusNotFound {
		return reach{}, errors.New("this control plane is older than the MCP server: update it first")
	}
	if err != nil {
		return reach{}, err
	}
	found := reach{
		token: client.Clean(token.Name), expiresAt: client.Clean(token.ExpiresAt),
		organizations: map[string]map[string]bool{}, projects: map[string]map[string]bool{},
	}
	for _, one := range token.Scopes {
		switch {
		case one.EnvironmentID != "":
			found.environment(one).may[one.Permission] = true
		case one.ProjectID != "":
			allow(found.projects, one.ProjectID, one.Permission)
		case one.OrganizationID != "":
			allow(found.organizations, one.OrganizationID, one.Permission)
		}
	}
	if only == "" {
		return found, nil
	}
	return found.pinned(only)
}

func allow(levels map[string]map[string]bool, id, permission string) {
	if levels[id] == nil {
		levels[id] = map[string]bool{}
	}
	levels[id][permission] = true
}

// environment returns the entry of a scope's environment, made at its first permission.
func (r *reach) environment(one scope) *environment {
	for index := range r.environments {
		if r.environments[index].place.Environment == one.EnvironmentID {
			return &r.environments[index]
		}
	}
	r.environments = append(r.environments, environment{
		place: routes.Place{Organization: one.OrganizationID, Project: one.ProjectID, Environment: one.EnvironmentID},
		may:   map[string]bool{},
	})
	return &r.environments[len(r.environments)-1]
}

// pinned keeps one environment, with its project and its organization.
func (r *reach) pinned(id string) (reach, error) {
	for _, one := range r.environments {
		if one.place.Environment != id {
			continue
		}
		kept := *r
		kept.environments = []environment{one}
		kept.projects = map[string]map[string]bool{one.place.Project: r.projects[one.place.Project]}
		kept.organizations = map[string]map[string]bool{one.place.Organization: r.organizations[one.place.Organization]}
		return kept, nil
	}
	return reach{}, errors.New("the token does not reach the environment of --env")
}

// anyEnvironment tells whether the token has all of these in one same environment.
func (r *reach) anyEnvironment(permissions ...string) bool {
	return slices.ContainsFunc(r.environments, func(one environment) bool {
		return !slices.ContainsFunc(permissions, func(needed string) bool { return !one.may[needed] })
	})
}

func (r *reach) anyOrganization(permission string) bool {
	for _, may := range r.organizations {
		if may[permission] {
			return true
		}
	}
	return false
}

// in returns the environment that a call names, or the only one where it may do this.
func (r *reach) in(id, permission string) (routes.Place, error) {
	var where []routes.Place
	for _, one := range r.environments {
		if id != "" && one.place.Environment != id {
			continue
		}
		if one.may[permission] {
			where = append(where, one.place)
		} else if id != "" {
			return routes.Place{}, mistakef("The token may not do this in that environment: it lacks %s.", permission)
		}
	}
	switch {
	case len(where) == 1:
		return where[0], nil
	case id != "":
		return routes.Place{}, mistake("The token does not reach that environment. Take the id of one from list_environments.")
	default:
		return routes.Place{}, mistakef("The token reaches %d environments where it may do this. Give `environment`: the id of one from list_environments.", len(where))
	}
}

// of returns the organization that a call names, or the only one where it may do this.
func (r *reach) of(id, permission string) (routes.Place, error) {
	var where []string
	for one, may := range r.organizations {
		if may[permission] && (id == "" || one == id) {
			where = append(where, one)
		}
	}
	switch {
	case len(where) == 1:
		return routes.Place{Organization: where[0]}, nil
	case id != "":
		return routes.Place{}, mistakef("The token does not reach that organization with %s.", permission)
	default:
		slices.Sort(where)
		return routes.Place{}, mistakef("The token reaches %d organizations. Give `organization`, one of %q.", len(where), where)
	}
}
