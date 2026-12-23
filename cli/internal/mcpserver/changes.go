package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
)

// change sends a request that changes something. Only a refusal says that nothing changed; for any
// other error, `check` names the tool that tells.
func (s *Server) change(ctx context.Context, to routes.Route, at routes.Place, body, out any, check string) error {
	err := s.api.Call(ctx, to, at, nil, body, out)
	var problem *client.ProblemError
	if err == nil || (errors.As(err, &problem) && problem.Status < http.StatusInternalServerError) {
		return err
	}
	return &unanswered{err: err, check: check}
}

// valid reads a configuration that a call gives, and refuses one that the schema does before it is
// sent: the assistant then learns every issue at once.
func valid(text string) (any, error) {
	value, issues, err := readConfig(text)
	if err != nil {
		return nil, err
	}
	if len(issues) > 0 {
		return nil, mistakef("The configuration is not valid: %s: %s. check_config lists every issue.", issues[0].Where, issues[0].What)
	}
	return value, nil
}

type createInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token deploys to only one"`
	Config      string `json:"config,omitempty" jsonschema:"the text of a shipkeep.yml whose build.type is image, for an application that runs an image; give this or repository"`
	Repository  string `json:"repository,omitempty" jsonschema:"owner/name of a connected repository whose branch already holds a shipkeep.yml; give this or config"`
	Branch      string `json:"branch,omitempty" jsonschema:"with repository: the branch whose pushes the application follows, its default branch when it is not given"`
	ConfigPath  string `json:"config_path,omitempty" jsonschema:"with repository: where its shipkeep.yml is, shipkeep.yml when it is not given"`
}

func (s *Server) createApplication(ctx context.Context, input createInput) (answer, error) {
	if (input.Config == "") == (input.Repository == "") {
		return answer{}, mistake("Give either `config` or `repository`.")
	}
	at, err := s.reach.in(input.Environment, runDeployments)
	if err != nil {
		return answer{}, err
	}
	var created application
	if input.Config != "" {
		config, err := valid(input.Config)
		if err != nil {
			return answer{}, err
		}
		err = s.change(ctx, routes.CreateApplication, at, map[string]any{"config": config}, &created, "list_applications")
		if err != nil {
			return answer{}, err
		}
		return s.saved(ctx, at, created, "It is created and not deployed yet: deploy does it.")
	}
	found, err := s.repository(ctx, at, input.Repository)
	if err != nil {
		return answer{}, err
	}
	body := map[string]any{"installationId": found.InstallationID, "repositoryId": found.ID, "branch": found.DefaultBranch}
	if input.Branch != "" {
		body["branch"] = input.Branch
	}
	if input.ConfigPath != "" {
		body["configPath"] = input.ConfigPath
	}
	if err := s.change(ctx, routes.CreateFromRepository, at, body, &created, "list_applications"); err != nil {
		return answer{}, err
	}
	return s.saved(ctx, at, created, "It is created and not deployed yet: deploy does it. A later push to its branch deploys by itself, except in a protected environment.")
}

type changeInput struct {
	Environment      string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token deploys to only one"`
	Application      string `json:"application" jsonschema:"name or id of the application"`
	Config           string `json:"config" jsonschema:"the whole new shipkeep.yml, in YAML or in JSON: it replaces the one before"`
	ConfigurationSHA string `json:"configuration_sha" jsonschema:"configurationSha of the configuration it replaces, as get_application gave it: a change made since is not lost"`
}

func (s *Server) changeConfiguration(ctx context.Context, input changeInput) (answer, error) {
	at, found, err := s.application(ctx, input.Environment, input.Application, runDeployments)
	if err != nil {
		return answer{}, err
	}
	if found.Source == "git" {
		return answer{}, mistake("This application takes its configuration from its repository. Change shipkeep.yml in the user's own copy of the code, for them to review and push.")
	}
	config, err := valid(input.Config)
	if err != nil {
		return answer{}, err
	}
	body := map[string]any{"config": config, "expectedConfigSha": input.ConfigurationSHA}
	var changed application
	if err := s.change(ctx, routes.ChangeConfiguration, at, body, &changed, "get_application"); err != nil {
		return answer{}, err
	}
	return s.saved(ctx, at, changed, "It is saved, and serves with the next deployment: deploy does it.")
}

// saved is the answer about a configuration that was just accepted.
func (s *Server) saved(ctx context.Context, at routes.Place, one application, next string) (answer, error) {
	if !client.ResourceID.MatchString(one.ID) {
		return answer{}, errors.New("the control plane sent an application without an identifier")
	}
	at.Application = one.ID
	facts := map[string]any{
		"id": one.ID, "name": one.Name, "page": s.page(at), "configurationSha": one.ConfigSHA, "next": next,
	}
	// The application is saved whatever this answers.
	missing, note, err := s.missingSecrets(ctx, at, one.Config)
	if err == nil && len(missing) > 0 {
		facts["secretsMissing"], facts["giveSecrets"] = missing, secretHelp(s, at)
		facts["next"] = "It is saved. A person gives the secrets that are missing first, then deploy."
	}
	if note != "" {
		facts["secretsNote"] = note
	}
	return answer{facts: facts}, nil
}

type deployInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token deploys to only one"`
	Application string `json:"application" jsonschema:"name or id of the application"`
}

func (s *Server) deploy(ctx context.Context, input deployInput) (answer, error) {
	at, found, err := s.application(ctx, input.Environment, input.Application, runDeployments)
	if err != nil {
		return answer{}, err
	}
	facts, err := s.queue(ctx, routes.Deploy, at, found)
	return answer{facts: facts}, err
}

// queue asks for a deployment, and says which one waits, of what and where.
func (s *Server) queue(ctx context.Context, how routes.Route, at routes.Place, of application) (map[string]any, error) {
	var queued struct {
		Release    release    `json:"release"`
		Deployment deployment `json:"deployment"`
	}
	if err := s.change(ctx, how, at, nil, &queued, "list_deployments"); err != nil {
		return nil, err
	}
	facts := queued.Deployment.facts(s, at)
	facts.Release = queued.Release.facts()
	return map[string]any{
		"application": of.Name, "environment": at.Environment, "deployment": facts,
		"next": "follow_deployment waits for its end and says how it went.",
	}, nil
}

type rollBackInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token deploys to only one"`
	Application string `json:"application" jsonschema:"name or id of the application"`
	Deployment  string `json:"deployment" jsonschema:"id of the deployment whose release comes back, chosen in list_deployments: one that succeeded, or that a return replaced"`
}

// rollBack never chooses the release. Nothing in a list says which one is well: a return, a stop and a
// new password of a database each repeat a release under another id, a bad one too.
func (s *Server) rollBack(ctx context.Context, input rollBackInput) (answer, error) {
	if !client.ResourceID.MatchString(input.Deployment) {
		return answer{}, mistake("The id of the deployment is not valid. list_deployments gives them.")
	}
	at, found, err := s.application(ctx, input.Environment, input.Application, runDeployments)
	if err != nil {
		return answer{}, err
	}
	at.Deployment = input.Deployment
	facts, err := s.queue(ctx, routes.RollBack, at, found)
	if err != nil {
		return answer{}, err
	}
	facts["returnsTo"] = input.Deployment
	facts["after"] = "The configuration and the branch of the application stay as they are: its next deployment, or push, brings back what this leaves. Correct them first."
	return answer{facts: facts}, nil
}

type deletionInput struct {
	Environment string `json:"environment,omitempty" jsonschema:"id of the environment, from list_environments; not needed when the token reaches only one"`
	Kind        string `json:"kind" jsonschema:"application or database"`
	Name        string `json:"name" jsonschema:"name or id of the application or of the database"`
}

const deletionNote = "Nothing was deleted, and nothing was asked for: no tool can do it. Give the user this page, where they see what goes and type the name."

// requestDeletion only reads. A confirmation that an assistant could give would confirm nothing.
func (s *Server) requestDeletion(ctx context.Context, input deletionInput) (answer, error) {
	switch input.Kind {
	case "application":
		return s.applicationDeletion(ctx, input)
	case "database":
		return s.databaseDeletion(ctx, input)
	default:
		return answer{}, mistake("`kind` is application or database. A person deletes anything else in the web interface.")
	}
}

func (s *Server) applicationDeletion(ctx context.Context, input deletionInput) (answer, error) {
	at, found, err := s.application(ctx, input.Environment, input.Name, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	var declared struct {
		Volumes []struct {
			Name string `json:"name"`
		} `json:"volumes"`
	}
	if err := json.Unmarshal(found.Config, &declared); err != nil {
		return answer{}, errors.New("the control plane sent a configuration that is not valid")
	}
	facts := map[string]any{
		"application": found.Name, "page": s.page(at) + "?tab=config&section=danger", "note": deletionNote,
		"first": "It has to be stopped first, on the same page, if it runs.",
		"goes":  "Its releases, its deployments and its domains.",
	}
	if len(declared.Volumes) > 0 {
		kept := make([]string, 0, len(declared.Volumes))
		for _, volume := range declared.Volumes {
			kept = append(kept, volume.Name)
		}
		facts["volumesKept"] = kept
	}
	return answer{facts: facts}, nil
}

func (s *Server) databaseDeletion(ctx context.Context, input deletionInput) (answer, error) {
	at, err := s.reach.in(input.Environment, readEnvironment)
	if err != nil {
		return answer{}, err
	}
	type database struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Backup struct {
			LastSucceededAt *string `json:"lastSucceededAt"`
		} `json:"backup"`
	}
	var all struct {
		Items []database `json:"items"`
	}
	if err := s.api.Call(ctx, routes.Databases, at, nil, nil, &all); err != nil {
		return answer{}, err
	}
	index := slices.IndexFunc(all.Items, func(one database) bool { return one.Name == input.Name || one.ID == input.Name })
	if index < 0 {
		return answer{}, mistakef("No database is named %q in this environment.", client.Clean(input.Name))
	}
	found := all.Items[index]
	users, err := s.usersOf(ctx, at, found.Name)
	if err != nil {
		return answer{}, err
	}
	facts := map[string]any{
		"database": found.Name, "note": deletionNote,
		"page":           s.page(at) + "/databases/" + found.ID + "?section=danger",
		"goes":           "Its container and its volume, with all its data.",
		"lastGoodBackup": found.Backup.LastSucceededAt,
		"first":          "It is refused while an application that runs uses it: that one is deployed without it, or stopped, first.",
	}
	if len(users) > 0 {
		facts["namedBy"] = users
	}
	return answer{facts: facts}, nil
}

// usersOf names the applications whose configuration refers to a database. What runs can differ from it.
func (s *Server) usersOf(ctx context.Context, at routes.Place, database string) ([]string, error) {
	all, err := s.applicationsOf(ctx, at)
	if err != nil {
		return nil, err
	}
	var users []string
	for _, one := range all {
		var declared struct {
			Databases []struct {
				Ref string `json:"ref"`
			} `json:"databases"`
		}
		if err := json.Unmarshal(one.Config, &declared); err != nil {
			return nil, errors.New("the control plane sent a configuration that is not valid")
		}
		for _, used := range declared.Databases {
			if used.Ref == database {
				users = append(users, one.Name)
				break
			}
		}
	}
	return users, nil
}
