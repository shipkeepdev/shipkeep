// Package routes is every request that the MCP server can make (ADR 0040, section 2). An assistant
// can be told anything by a text it reads, so what its tools reach is a closed list: a Route cannot
// be made outside this package, and a test compares the list with the API's contract. Adding one
// changes the ADR.
package routes

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// Route is one operation of the REST API.
type Route struct{ method, path string }

const (
	organization = "/api/v1/organizations/{organizationId}"
	project      = organization + "/projects/{projectId}"
	environment  = project + "/environments/{environmentId}"
	application  = environment + "/applications/{applicationId}"
	deployment   = application + "/deployments/{deploymentId}"
)

// table holds every route, since `route` is the only way to make one.
var table []Route

func route(method, path string) Route {
	made := Route{method: method, path: path}
	table = append(table, made)
	return made
}

// What the tools read.
var (
	CurrentToken      = route(http.MethodGet, "/api/v1/auth/api-token")
	Servers           = route(http.MethodGet, organization+"/nodes")
	Repositories      = route(http.MethodGet, organization+"/github-app/repositories")
	Project           = route(http.MethodGet, project)
	Environment       = route(http.MethodGet, environment)
	SecretNames       = route(http.MethodGet, environment+"/secrets")
	Databases         = route(http.MethodGet, environment+"/databases")
	Applications      = route(http.MethodGet, environment+"/applications")
	Application       = route(http.MethodGet, application)
	Replicas          = route(http.MethodGet, application+"/replicas")
	Domains           = route(http.MethodGet, application+"/domains")
	ApplicationOutput = route(http.MethodGet, application+"/logs")
	Releases          = route(http.MethodGet, application+"/releases")
	Deployments       = route(http.MethodGet, application+"/deployments")
	Deployment        = route(http.MethodGet, deployment)
	Timeline          = route(http.MethodGet, deployment+"/timeline")
	BuildOutput       = route(http.MethodGet, deployment+"/build-output")
	ReleaseOutput     = route(http.MethodGet, deployment+"/release-output")
	// Proposals reads a repository and answers what could be written there: it writes nothing.
	Proposals = route(http.MethodPost, organization+"/repository-proposals")
)

// What they change: an application's configuration, and what it serves.
var (
	CreateApplication    = route(http.MethodPost, environment+"/applications")
	CreateFromRepository = route(http.MethodPost, environment+"/applications/github")
	ChangeConfiguration  = route(http.MethodPost, application+"/config")
	Deploy               = route(http.MethodPost, application+"/deployments")
	RollBack             = route(http.MethodPost, deployment+"/rollback")
)

// Place says what a route is about, by identifiers.
type Place struct {
	Organization, Project, Environment, Application, Deployment string
}

func (p Place) values() map[string]string {
	return map[string]string{
		"{organizationId}": p.Organization,
		"{projectId}":      p.Project,
		"{environmentId}":  p.Environment,
		"{applicationId}":  p.Application,
		"{deploymentId}":   p.Deployment,
	}
}

// Caller makes these requests, and no other.
type Caller struct{ api *client.Client }

// New returns a Caller that acts with the client's token.
func New(api *client.Client) *Caller {
	return &Caller{api: api}
}

// Origin is the address of the control plane.
func (c *Caller) Origin() string {
	return c.api.Origin()
}

// Call sends one request, as client.Do does. Every identifier is checked before it reaches a path.
func (c *Caller) Call(ctx context.Context, to Route, place Place, query url.Values, body, out any) error {
	if to.path == "" {
		return errors.New("this request is not one of the MCP server's")
	}
	path := to.path
	for name, value := range place.values() {
		if !strings.Contains(path, name) {
			continue
		}
		if !client.ResourceID.MatchString(value) {
			return errors.New("an identifier is not valid")
		}
		path = strings.ReplaceAll(path, name, value)
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	return c.api.Do(ctx, to.method, path, body, out)
}
