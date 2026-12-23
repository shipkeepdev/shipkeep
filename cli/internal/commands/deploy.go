package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/lib/config"
)

const defaultWait = 15 * time.Minute

type queuedDeployment struct {
	Deployment deployment `json:"deployment"`
}

// localConfig reads and validates shipkeep.yml before anything reaches the control plane.
func localConfig(file string) (any, string, error) {
	data, err := os.ReadFile(file) // #nosec G304 -- a file the user names, sent only to their own control plane.
	if err != nil {
		return nil, "", fmt.Errorf("read the configuration: %w", err)
	}
	value, err := config.Parse(data)
	if err != nil {
		return nil, "", fmt.Errorf("%s is not valid: %w", file, err)
	}
	if err := config.Validate(value); err != nil {
		return nil, "", fmt.Errorf("%s is not valid: %w", file, err)
	}
	document, ok := value.(map[string]any)
	if !ok {
		return nil, "", fmt.Errorf("%s is not valid", file)
	}
	name, _ := document["name"].(string)
	return value, name, nil
}

type applicationDetails struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ConfigSHA string `json:"configSha"`
}

// findApplication returns nil when the environment holds no application with this name.
func findApplication(ctx context.Context, api *client.Client, path, name string) (*applicationDetails, error) {
	var answer struct {
		Items []applicationDetails `json:"items"`
	}
	if err := api.Do(ctx, "GET", path+"/applications", nil, &answer); err != nil {
		return nil, err
	}
	for index := range answer.Items {
		if answer.Items[index].Name != name {
			continue
		}
		if !resourceID.MatchString(answer.Items[index].ID) {
			return nil, errors.New("the control plane sent an invalid application ID")
		}
		return &answer.Items[index], nil
	}
	return nil, nil //nolint:nilnil // Absence is an expected answer here, not a failure.
}

func (a *App) waitFlags(set *flag.FlagSet) (*bool, *time.Duration) {
	return set.Bool("no-wait", false, "return once the deployment is queued"),
		set.Duration("timeout", defaultWait, "how long to follow the deployment")
}

func (a *App) deploy(ctx context.Context, args []string) error {
	set := a.flags("deploy")
	where := a.targetFlags(set)
	file := set.String("file", "shipkeep.yml", "configuration file")
	noWait, timeout := a.waitFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	path, err := where.path()
	if err != nil {
		return err
	}
	value, name, err := localConfig(*file)
	if err != nil {
		return err
	}
	api, err := a.connect()
	if err != nil {
		return err
	}
	current, err := findApplication(ctx, api, path, name)
	if err != nil {
		return err
	}
	var saved applicationDetails
	if current == nil {
		err = api.Do(ctx, "POST", path+"/applications", map[string]any{"config": value}, &saved)
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintf(a.Out, "Created application %s.\n", client.Clean(name))
	} else {
		// Saving an unchanged configuration changes and records nothing on the server.
		body := map[string]any{"config": value, "expectedConfigSha": current.ConfigSHA}
		err = api.Do(ctx, "POST", path+"/applications/"+current.ID+"/config", body, &saved)
		if err != nil {
			return err
		}
	}
	if !resourceID.MatchString(saved.ID) {
		return errors.New("the control plane sent an invalid application ID")
	}
	base := path + "/applications/" + saved.ID
	var queued queuedDeployment
	if err := api.Do(ctx, "POST", base+"/deployments", nil, &queued); err != nil {
		return err
	}
	return a.follow(ctx, api, base, queued.Deployment, *noWait, *timeout)
}

func (a *App) rollback(ctx context.Context, args []string) error {
	set := a.flags("rollback")
	where := a.targetFlags(set)
	file := set.String("file", "shipkeep.yml", "configuration file naming the application")
	named := set.String("app", "", "application name, instead of reading the file")
	to := set.String("to", "", "deployment to return to; by default the last good one of another version than the current one")
	noWait, timeout := a.waitFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	path, err := where.path()
	if err != nil {
		return err
	}
	if *to != "" && !resourceID.MatchString(*to) {
		return errors.New("--to is not a valid ID")
	}
	name := *named
	if name == "" {
		if _, name, err = localConfig(*file); err != nil {
			return err
		}
	}
	api, err := a.connect()
	if err != nil {
		return err
	}
	current, err := findApplication(ctx, api, path, name)
	if err != nil {
		return err
	}
	if current == nil {
		return fmt.Errorf("no application is named %q here", client.Clean(name))
	}
	base := path + "/applications/" + current.ID
	target := *to
	if target == "" {
		if target, err = rollbackTarget(ctx, api, base); err != nil {
			return err
		}
	}
	var queued queuedDeployment
	if err := api.Do(ctx, "POST", base+"/deployments/"+target+"/rollback", nil, &queued); err != nil {
		return err
	}
	return a.follow(ctx, api, base, queued.Deployment, *noWait, *timeout)
}

// release is what a deployment runs.
type release struct {
	ID          string  `json:"id"`
	ConfigSHA   string  `json:"configSha"`
	CommitSHA   *string `json:"commitSha"`
	ImageDigest *string `json:"imageDigest"`
}

// same reports whether two releases are one version. A return and a new password of a database each copy
// a release under a new id, and a commit built twice makes two images.
func (r release) same(other release) bool {
	equal := func(one, two *string) bool { return one != nil && two != nil && *one == *two }
	return r.ConfigSHA == other.ConfigSHA && (equal(r.CommitSHA, other.CommitSHA) || equal(r.ImageDigest, other.ImageDigest))
}

// releasesOf are an application's latest releases, by their id. A list too large to be read gives none:
// it never stands in the way of a repair.
func releasesOf(ctx context.Context, api *client.Client, base string) (map[string]release, error) {
	var answer struct {
		Items []release `json:"items"`
	}
	if err := api.Do(ctx, "GET", base+"/releases", nil, &answer); err != nil && !errors.Is(err, client.ErrTooLarge) {
		return nil, err
	}
	found := make(map[string]release, len(answer.Items))
	for _, one := range answer.Items {
		found[one.ID] = one
	}
	return found, nil
}

// rollbackTarget finds the newest good deployment of another version than the one serving now.
// Deployments come newest first, so the first success is what serves.
func rollbackTarget(ctx context.Context, api *client.Client, base string) (string, error) {
	var answer struct {
		Items []deployment `json:"items"`
	}
	if err := api.Do(ctx, "GET", base+"/deployments", nil, &answer); err != nil {
		return "", err
	}
	releases, err := releasesOf(ctx, api, base)
	if err != nil {
		return "", err
	}
	serving := ""
	for _, item := range answer.Items {
		if serving == "" {
			if item.State == "succeeded" {
				serving = item.ReleaseID
			}
			continue
		}
		if one, ok := releases[item.ReleaseID]; ok && one.same(releases[serving]) {
			continue
		}
		if (item.State == "succeeded" || item.State == "rolled_back") && item.ReleaseID != serving {
			if !resourceID.MatchString(item.ID) {
				return "", errors.New("the control plane sent an invalid deployment ID")
			}
			return item.ID, nil
		}
	}
	return "", errors.New("there is no earlier good deployment to return to")
}

// follow reports state changes until the deployment ends, and fails unless it succeeded. Stopping
// to follow never stops the deployment itself.
func (a *App) follow(
	ctx context.Context,
	api *client.Client,
	base string,
	started deployment,
	noWait bool,
	timeout time.Duration,
) error {
	if !resourceID.MatchString(started.ID) {
		return errors.New("the control plane sent an invalid deployment ID")
	}
	_, _ = fmt.Fprintf(a.Out, "Deployment %s: %s\n", started.ID, client.Clean(started.State))
	if noWait {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	reads := a.watch(api, base+"/deployments/"+started.ID, "deployment "+started.ID+": it keeps running on the server, and shipkeep status shows it")
	last := started
	for !finished(last.State) {
		var next deployment
		if err := reads.next(ctx, &next); err != nil {
			return err
		}
		if next.State != last.State {
			_, _ = fmt.Fprintf(a.Out, "Deployment %s: %s\n", started.ID, client.Clean(next.State))
		}
		last = next
	}
	if last.State == "succeeded" {
		return nil
	}
	if last.Error != nil && *last.Error != "" {
		return fmt.Errorf("the deployment ended as %s: %s", client.Clean(last.State), client.Clean(*last.Error))
	}
	return fmt.Errorf("the deployment ended as %s", client.Clean(last.State))
}

func finished(state string) bool {
	switch state {
	case "succeeded", "failed", "cancelled", "rolled_back":
		return true
	default:
		return false
	}
}

// server handles the fleet commands a token can reach; adding a server needs a browser session.
func (a *App) server(ctx context.Context, args []string) error {
	if len(args) < 2 || args[0] != "remove" {
		_, _ = fmt.Fprintln(a.Err, "Usage: shipkeep server remove SERVER_ID --confirm NAME --org ORGANIZATION_ID")
		return errUsage
	}
	id, flags := args[1], args[2:]
	set := a.flags("server remove")
	confirm := set.String("confirm", "", "the server's exact name; removal cannot be undone")
	organization := set.String("org", a.Getenv("SHIPKEEP_ORG"), "organization ID")
	leave := set.Bool("leave-volumes", false, "remove a server that stores volumes: their data stays on its disk, out of reach")
	if helpAsked(id) {
		return parse(set, []string{"-h"})
	}
	if !resourceID.MatchString(id) {
		return errors.New("the server ID is not valid")
	}
	if err := parse(set, flags); err != nil {
		return err
	}
	if *confirm == "" {
		return errors.New("--confirm is required: give the server's exact name")
	}
	if !resourceID.MatchString(*organization) {
		return errors.New("--org is not a valid ID")
	}
	api, err := a.connect()
	if err != nil {
		return err
	}
	stored, err := storedVolumes(ctx, api, *organization, id)
	if err != nil {
		return err
	}
	volumes := make([]string, 0, len(stored.Items))
	for _, item := range stored.Items {
		if !*leave {
			_, _ = fmt.Fprintf(a.Err, "  %s, used by %s, %s\n", client.Clean(item.Name), item.owner(), gibibytes(item.SizeBytes))
		}
		volumes = append(volumes, item.ID)
	}
	if len(volumes) > 0 && !*leave {
		return errors.New("the server stores these volumes: give --leave-volumes to leave their data on its disk, out of reach")
	}
	token, err := confirmation(ctx, api, "/api/v1/organizations/"+*organization, "node.remove", id, *confirm)
	if err != nil {
		return err
	}
	removal := map[string]any{"confirmation": token}
	if len(volumes) > 0 {
		removal["volumes"] = volumes
	}
	if err := api.Do(ctx, "POST", "/api/v1/organizations/"+*organization+"/nodes/"+id+"/remove", removal, nil); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(a.Out, "Server %s removed.\n", client.Clean(*confirm))
	return nil
}
