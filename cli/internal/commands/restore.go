package commands

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// restoreWait is how long a restore is followed: it lasts as long as its archive takes to come back,
// and stopping to follow it stops nothing.
const restoreWait = 24 * time.Hour

// restore is the last restore of a database, as the database itself says it.
type restore struct {
	InPlace bool    `json:"inPlace"`
	State   string  `json:"state"`
	Failure *string `json:"failure"`
	// Applications are those that do not reach the restored data, once it serves.
	Applications []leftApplication `json:"applications"`
}

type leftApplication struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Message string `json:"message"`
}

func namesOf(applications []leftApplication) []string {
	names := make([]string, 0, len(applications))
	for _, one := range applications {
		names = append(names, client.Clean(one.Name))
	}
	slices.Sort(names)
	return names
}

func (r *restore) ended() bool {
	return r == nil || r.State == "succeeded" || r.State == "incomplete" || r.State == "failed"
}

// last says how the last restore stands, for the commands that show a database.
func (r *restore) last() string {
	text := client.Clean(r.State)
	if r.Failure != nil {
		text += ": " + client.Clean(*r.Failure)
	}
	return text
}

// backupRestore restores a backup: into a new database unless --in-place says otherwise, and then
// only on the name of the database it replaces.
func (a *App) backupRestore(ctx context.Context, id string, args []string) error {
	set := a.flags("backup restore")
	where := a.targetFlags(set)
	as := set.String("as", "", "name of the new database; by default that of the backup with -restore")
	project := set.String("into-project", "", "project ID of the new database; by default the backup's")
	environment := set.String("into-env", "", "environment ID of the new database; by default the backup's")
	describe := describedBy(set, "that of the backup", "as backed up", "as backed up", "as backed up",
		"Shipkeep chooses it, or the database stays where it is with --in-place")
	inPlace := set.Bool("in-place", false, "replace the data of the database it comes from, which --confirm names")
	confirm := set.String("confirm", "", "with --in-place: the exact name of that database; what was written since the backup is no longer served")
	leaving := set.String("leave-behind", "", "with --in-place and --server: the applications that cannot follow, as the refusal names them, separated by commas")
	noWait := set.Bool("no-wait", false, "return once the restore is asked for")
	timeout := set.Duration("timeout", restoreWait, "how long to follow the restore")
	if err := parse(set, args); err != nil {
		return err
	}
	given := map[string]bool{}
	set.Visit(func(one *flag.Flag) { given[one.Name] = true })
	refused := []string{"confirm", "leave-behind"}
	if *inPlace {
		refused = []string{"as", "into-project", "into-env", "version", "cpu", "memory", "disk"}
	}
	for _, name := range refused {
		if given[name] && *inPlace {
			return fmt.Errorf("--%s is for a new database: leave out --in-place", name)
		}
		if given[name] {
			return fmt.Errorf("--%s needs --in-place", name)
		}
	}
	if *inPlace && !databaseName.MatchString(*confirm) {
		return errors.New("this puts the backup in the place of what its database holds now, which stays on a detached volume: give the exact name of that database, with --confirm. Back it up first with shipkeep backup create")
	}
	body, err := describe()
	if err != nil {
		return err
	}
	for _, place := range []struct{ flag, value, key string }{
		{"--into-project", *project, "projectId"}, {"--into-env", *environment, "environmentId"},
	} {
		if place.value == "" {
			continue
		}
		if !resourceID.MatchString(place.value) {
			return fmt.Errorf("%s is not a valid ID", place.flag)
		}
		body[place.key] = place.value
	}
	if *project != "" && *environment == "" {
		return errors.New("--into-project needs --into-env, an environment of that project")
	}
	if *as != "" && !databaseName.MatchString(*as) {
		return errDatabaseName
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	if *inPlace {
		return a.restoreInPlace(ctx, api, restoration{
			organization: *where.organization, path: path, backup: id, name: *confirm,
			body: body, leaving: *leaving, noWait: *noWait, timeout: *timeout,
		})
	}
	body["name"] = *as
	if *as == "" {
		name, err := restoredName(ctx, api, path, id)
		if err != nil {
			return err
		}
		body["name"] = name
	}
	var created database
	if err := api.Do(ctx, "POST", path+"/backups/"+id+"/restore", body, &created); err != nil {
		return err
	}
	into := path
	if *environment != "" {
		target := where
		if *project != "" {
			target.project = project
		}
		target.environment = environment
		if into, err = target.path(); err != nil {
			return err
		}
	}
	_, err = a.followDatabase(ctx, api, into, created, *noWait, *timeout)
	return err
}

// restoredName is what a restored database is called when nobody says otherwise.
func restoredName(ctx context.Context, api *client.Client, path, id string) (string, error) {
	found, err := findBackup(ctx, api, path, id)
	if err != nil {
		return "", err
	}
	if found == nil {
		return "", errors.New("this backup is not among the latest of this environment: name the new database, with --as")
	}
	const suffix = "-restore"
	name := found.DatabaseName
	name = strings.TrimRight(name[:min(len(name), 40-len(suffix))], "-") + suffix
	if !databaseName.MatchString(name) {
		return "", errors.New("the control plane sent an invalid database name")
	}
	return name, nil
}

type restoration struct {
	organization, path, backup, name string
	body                             map[string]any
	leaving                          string
	noWait                           bool
	timeout                          time.Duration
}

// restoreInPlace asks for the restore once: the confirmation it got is for that database alone, and
// no refusal spends it. Applications that cannot follow to another server are left behind only when
// the person named every one of them.
func (a *App) restoreInPlace(ctx context.Context, api *client.Client, asked restoration) error {
	found, err := findDatabase(ctx, api, asked.path, asked.name)
	if err != nil {
		return err
	}
	token, err := confirmation(ctx, api, asked.organization, "database.restore", found.ID, asked.name)
	if err != nil {
		return err
	}
	asked.body["confirmation"] = token
	source := asked.path + "/databases/" + found.ID + "/backups/" + asked.backup + "/restore"
	var accepted database
	err = api.Do(ctx, "POST", source, asked.body, &accepted)
	if left := leftBehind(err); len(left) > 0 {
		names := namesOf(left)
		if named := splitNames(asked.leaving); !slices.Equal(names, named) {
			return fmt.Errorf("%w. To restore without them, add --leave-behind %s", err, strings.Join(names, ","))
		}
		ids := make([]string, 0, len(left))
		for _, one := range left {
			ids = append(ids, one.ID)
		}
		asked.body["leavingBehind"] = ids
		err = api.Do(ctx, "POST", source, asked.body, &accepted)
	}
	if err != nil {
		return err
	}
	return a.followRestore(ctx, api, asked.path+"/databases/"+found.ID, accepted, asked.noWait, asked.timeout)
}

func splitNames(list string) []string {
	names := strings.FieldsFunc(list, func(r rune) bool { return r == ',' || r == ' ' })
	slices.Sort(names)
	return slices.Compact(names)
}

// leftBehind is who would lose the database, when that is why the restore was refused.
func leftBehind(err error) []leftApplication {
	var problem *client.ProblemError
	if !errors.As(err, &problem) || problem.Code != "applications_left_behind" {
		return nil
	}
	var details struct {
		Applications []leftApplication `json:"applications"`
	}
	if json.Unmarshal(problem.Details, &details) != nil {
		return nil
	}
	return details.Applications
}

// followRestore reports each step of a restore in place until it ends. The database keeps its state
// meanwhile, so it is the restore that is followed.
func (a *App) followRestore(ctx context.Context, api *client.Client, path string, last database, noWait bool, timeout time.Duration) error {
	name := client.Clean(last.Name)
	say := func(of *restore) {
		if of != nil {
			_, _ = fmt.Fprintf(a.Out, "Restore of %s: %s\n", name, client.Clean(of.State))
		}
	}
	say(last.Restore)
	if noWait {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	every := a.PollEvery
	if every <= 0 {
		every = defaultPollEvery
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for !last.Restore.ended() {
		select {
		case <-ctx.Done():
			return fmt.Errorf("stopped following the restore of %s while %s: it goes on, and shipkeep db show %s tells where it stands",
				name, client.Clean(last.Restore.State), name)
		case <-ticker.C:
		}
		var next database
		if err := api.Do(ctx, "GET", path, nil, &next); err != nil {
			if ctx.Err() != nil {
				continue // The loop reports why following stopped.
			}
			return err
		}
		if next.Restore != nil && next.Restore.State != last.Restore.State {
			say(next.Restore)
		}
		last = next
	}
	switch {
	case last.Restore == nil:
		return errors.New("the control plane no longer says how the restore stands")
	case last.Restore.State == "failed":
		return fmt.Errorf("the restore did not hold, and %s has the data it had: %s", name, last.Restore.last())
	case last.Restore.State == "incomplete":
		for _, one := range last.Restore.Applications {
			_, _ = fmt.Fprintf(a.Err, "%s does not reach it: %s\n", client.Clean(one.Name), client.Clean(one.Message))
		}
		return fmt.Errorf("%s has the restored data, and some applications do not reach it", name)
	}
	_, _ = fmt.Fprintf(a.Out, "Database %s: restored; what it held before is on a detached volume, which shipkeep volume list shows\n", name)
	return nil
}
