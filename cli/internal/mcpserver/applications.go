package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
)

type environmentInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
}

type applicationInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
	Application string `json:"application" jsonschema:"name or id of the application"`
}

type application struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	Source     string          `json:"source"`
	Repository *source         `json:"repository"`
	Config     json.RawMessage `json:"config"`
	ConfigSHA  string          `json:"configSha"`
}

// source is the repository whose shipkeep.yml is the application's configuration.
type source struct {
	FullName   string `json:"fullName"`
	Branch     string `json:"branch"`
	ConfigPath string `json:"configPath"`
	CommitSHA  string `json:"commitSha"`
	// PendingFile is there while the branch does not hold the file yet.
	PendingFile *struct {
		State          string  `json:"state"`
		Refusal        *string `json:"refusal"`
		PullRequestURL *string `json:"pullRequestUrl"`
	} `json:"pendingFile,omitempty"`
}

// goneCode returns the code of an answer that says there is nothing here, or not for this token.
func goneCode(err error) (code string, gone bool) {
	var problem *client.ProblemError
	if errors.As(err, &problem) && (problem.Status == http.StatusNotFound || problem.Status == http.StatusForbidden) {
		return client.Clean(problem.Code), true
	}
	return "", false
}

// mostNamed is how many applications, or names of secrets, the API lists at most, in the order of
// their names. It does not say that it left some out: a list this long may not be whole.
const mostNamed = 500

func (s *Server) applicationsOf(ctx context.Context, at routes.Place) ([]application, error) {
	var found struct {
		Items []application `json:"items"`
	}
	err := s.api.Call(ctx, routes.Applications, at, nil, nil, &found)
	return found.Items, err
}

// application finds what a call names, by its name or its id, in an environment where the token may
// do this.
func (s *Server) application(ctx context.Context, environment, named, permission string) (routes.Place, application, error) {
	at, err := s.reach.in(environment, permission)
	if err != nil {
		return at, application{}, err
	}
	var found application
	if client.ResourceID.MatchString(named) {
		at.Application = named
		err := s.api.Call(ctx, routes.Application, at, nil, nil, &found)
		var problem *client.ProblemError
		if !errors.As(err, &problem) || problem.Status != http.StatusNotFound {
			return at, found, err
		}
		// A name can have the form of an id.
	}
	all, err := s.applicationsOf(ctx, at)
	if err != nil {
		return at, found, err
	}
	for _, one := range all {
		if one.Name == named {
			at.Application = one.ID
			return at, one, nil
		}
	}
	if len(all) >= mostNamed {
		return at, found, mistakef("No application is named %q among the first %d of this environment. Its id, which is in the address of its page, finds it.", client.Clean(named), mostNamed)
	}
	return at, found, mistakef("No application is named %q in this environment. list_applications gives their names.", client.Clean(named))
}

type addressFacts struct {
	Address string `json:"address"`
	// Automatic is an address that Shipkeep gives, not a domain of the configuration.
	Automatic bool `json:"automatic,omitempty"`
	// DNS and Reaches say whether its name leads to a server that runs the application.
	DNS     string `json:"dns"`
	Reaches string `json:"reaches"`
}

func (s *Server) addresses(ctx context.Context, at routes.Place) ([]addressFacts, error) {
	var found struct {
		Items []struct {
			Hostname  string `json:"hostname"`
			Automatic bool   `json:"automatic"`
			HTTPS     bool   `json:"https"`
			Status    string `json:"status"`
			Match     string `json:"match"`
		} `json:"items"`
	}
	if err := s.api.Call(ctx, routes.Domains, at, nil, nil, &found); err != nil {
		return nil, err
	}
	addresses := make([]addressFacts, 0, len(found.Items))
	for _, one := range found.Items {
		scheme := "https://"
		if !one.HTTPS {
			scheme = "http://"
		}
		addresses = append(addresses, addressFacts{
			Address: scheme + one.Hostname, Automatic: one.Automatic, DNS: one.Status, Reaches: one.Match,
		})
	}
	return addresses, nil
}

type applicationFacts struct {
	ID               string           `json:"id"`
	Name             string           `json:"name"`
	Source           string           `json:"source"`
	Repository       *source          `json:"repository,omitempty"`
	Page             string           `json:"page"`
	LatestDeployment *deploymentFacts `json:"latestDeployment"`
	Addresses        []addressFacts   `json:"addresses"`
	// What get_application adds.
	Replicas         []replicaFacts `json:"replicas,omitempty"`
	ConfigurationSHA string         `json:"configurationSha,omitempty"`
	SecretsMissing   []string       `json:"secretsMissing,omitempty"`
	SecretsNote      string         `json:"secretsNote,omitempty"`
	GiveSecrets      string         `json:"giveSecrets,omitempty"`
}

type replicaFacts struct {
	Replica    int     `json:"replica"`
	Server     string  `json:"server"`
	State      *string `json:"state"`
	StopReason *string `json:"stopReason,omitempty"`
}

// overview is what an application's line of the list says.
func (s *Server) overview(ctx context.Context, at routes.Place, one application) (applicationFacts, error) {
	at.Application = one.ID
	facts := applicationFacts{ID: one.ID, Name: one.Name, Source: one.Source, Repository: one.Repository, Page: s.page(at)}
	deployments, err := s.deployments(ctx, at)
	if err != nil {
		return facts, err
	}
	if len(deployments) > 0 {
		latest := deployments[0].facts(s, at)
		facts.LatestDeployment = &latest
	}
	facts.Addresses, err = s.addresses(ctx, at)
	return facts, err
}

func (s *Server) listApplications(ctx context.Context, input environmentInput) (answer, error) {
	at, err := s.reach.in(input.Environment, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	all, err := s.applicationsOf(ctx, at)
	if err != nil {
		return answer{}, err
	}
	listed := all[:min(len(all), maxListed)]
	found := make([]applicationFacts, len(listed))
	err = each(ctx, len(listed), func(ctx context.Context, index int) error {
		facts, err := s.overview(ctx, at, listed[index])
		found[index] = facts
		return err
	})
	if err != nil {
		return answer{}, err
	}
	facts := map[string]any{"applications": found}
	if len(all) > len(listed) {
		facts["note"] = "Only a part of the applications is listed. get_application finds another one by its name, or by its id."
	}
	return answer{facts: facts}, nil
}

func (s *Server) getApplication(ctx context.Context, input applicationInput) (answer, error) {
	at, found, err := s.application(ctx, input.Environment, input.Application, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	facts, err := s.overview(ctx, at, found)
	if err != nil {
		return answer{}, err
	}
	facts.ConfigurationSHA = found.ConfigSHA
	var running struct {
		Items []struct {
			Replica    int     `json:"replica"`
			NodeName   string  `json:"nodeName"`
			State      *string `json:"state"`
			StopReason *string `json:"stopReason"`
		} `json:"items"`
	}
	if err := s.api.Call(ctx, routes.Replicas, at, nil, nil, &running); err != nil {
		return answer{}, err
	}
	for _, one := range running.Items {
		facts.Replicas = append(facts.Replicas, replicaFacts{
			Replica: one.Replica, Server: one.NodeName, State: one.State, StopReason: one.StopReason,
		})
	}
	facts.SecretsMissing, facts.SecretsNote, err = s.missingSecrets(ctx, at, found.Config)
	if err != nil {
		return answer{}, err
	}
	if len(facts.SecretsMissing) > 0 {
		facts.GiveSecrets = secretHelp(s, at)
	}
	configuration, err := shownConfig(found.Config)
	if err != nil {
		return answer{}, err
	}
	return answer{
		facts:  facts,
		quoted: []string{quote("The application's configuration, as JSON", configuration, firstLines)},
	}, nil
}

// shownConfig writes a configuration on several lines. What a person would not see in it is written as
// its escape: an assistant sends it back whole, and what a quotation removes would be lost.
func shownConfig(config json.RawMessage) (string, error) {
	var compact, shown bytes.Buffer
	err := json.Compact(&compact, config)
	if err == nil {
		err = json.Indent(&shown, []byte(escapeHidden(compact.String())), "", "  ")
	}
	if err != nil {
		return "", errors.New("the control plane sent a configuration that is not valid")
	}
	return shown.String(), nil
}

// missingSecrets are the names that a configuration asks for and the environment does not hold: a
// deployment is refused until a person gives them. The note says when that cannot be known.
func (s *Server) missingSecrets(ctx context.Context, at routes.Place, config json.RawMessage) (missing []string, note string, err error) {
	var asked struct {
		Secrets []string `json:"secrets"`
	}
	if err := json.Unmarshal(config, &asked); err != nil {
		return nil, "", errors.New("the control plane sent a configuration that is not valid")
	}
	if len(asked.Secrets) == 0 {
		return nil, "", nil
	}
	var held struct {
		Items []struct {
			Name string `json:"name"`
		} `json:"items"`
	}
	if err := s.api.Call(ctx, routes.SecretNames, at, nil, nil, &held); err != nil {
		return nil, "", err
	}
	names := map[string]bool{}
	for _, one := range held.Items {
		names[one.Name] = true
	}
	for _, name := range asked.Secrets {
		if !names[name] {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 && len(held.Items) >= mostNamed {
		return nil, fmt.Sprintf("%s: not among the first %d secrets of the environment, and the others are not listed. A deployment says whether one is missing.", strings.Join(missing, ", "), mostNamed), nil
	}
	return missing, "", nil
}
