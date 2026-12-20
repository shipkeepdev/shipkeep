package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"slices"
	"strings"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// volumeBackup backs a volume of an application up now, whether the application runs or not.
func (a *App) volumeBackup(ctx context.Context, id string, args []string) error {
	if !resourceID.MatchString(id) {
		return errors.New("the volume ID is not valid")
	}
	set := a.flags("volume backup")
	where := a.targetFlags(set)
	pause := set.Bool("pause", false, "pause the application while its files are read, 15 minutes at most, so that they stand still; by default as shipkeep.yml says")
	noWait := set.Bool("no-wait", false, "return once the backup is asked for")
	timeout := set.Duration("timeout", backupWait, "how long to follow the backup")
	if err := parse(set, args); err != nil {
		return err
	}
	body := map[string]bool{}
	set.Visit(func(one *flag.Flag) {
		if one.Name == "pause" {
			body["pause"] = *pause
		}
	})
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	source := path + "/volumes/" + id + "/backups"
	var asked backup
	if err := api.Do(ctx, "POST", source, body, &asked); err != nil {
		return err
	}
	if !resourceID.MatchString(asked.ID) {
		return errors.New("the control plane sent an invalid backup ID")
	}
	return a.followBackup(ctx, api, source+"/"+asked.ID, asked, *noWait, *timeout)
}

// latest stands for the newest backup of a volume that can be restored.
const latest = "latest"

// volumeChoices reads --from NAME=BACKUP_ID, given once for each volume.
type volumeChoices map[string]string

// String shows no default.
func (v volumeChoices) String() string { return "" }

// Set reads one of them.
func (v volumeChoices) Set(value string) error {
	name, id, found := strings.Cut(value, "=")
	switch {
	case !found || !databaseName.MatchString(name) || (id != latest && !resourceID.MatchString(id)):
		return errors.New("write VOLUME=BACKUP_ID, or VOLUME=latest")
	case v[name] != "":
		return fmt.Errorf("volume %s is given twice", name)
	}
	v[name] = id
	return nil
}

// volumeRestore brings backups back into the volumes of an application, on its server or on another
// one, which is how it moves. Its name is given twice, as for a deletion: the second time the control
// plane checks it, and answers a confirmation for this application alone. A deployment does it.
func (a *App) volumeRestore(ctx context.Context, name string, args []string) error {
	if !databaseName.MatchString(name) {
		return errors.New("an application name has 3 to 40 lowercase letters, digits and hyphens, and starts with a letter")
	}
	set := a.flags("volume restore")
	where := a.targetFlags(set)
	chosen := volumeChoices{}
	set.Var(chosen, "from", "VOLUME=BACKUP_ID, or VOLUME=latest; give it once for each volume to restore")
	every := set.Bool("latest", false, "restore the latest backup of every volume that --from does not name")
	server := set.String("server", "", "server ID, to move the application there with every volume; by default it stays on its server")
	confirm := set.String("confirm", "", "the application's exact name; what it wrote since is kept on detached volumes, and no longer used")
	noWait := set.Bool("no-wait", false, "return once the deployment that restores is queued")
	timeout := set.Duration("timeout", restoreWait, "how long to follow it")
	if err := parse(set, args); err != nil {
		return err
	}
	switch {
	case len(chosen) == 0 && !*every:
		return errors.New("say what to restore: --from VOLUME=BACKUP_ID for each volume, or --latest for all of them")
	case *server != "" && !resourceID.MatchString(*server):
		return errors.New("--server is not a valid ID")
	case *confirm != name:
		return fmt.Errorf("this puts the backups in the place of what the volumes of %s hold now, which stays on detached volumes, and deploys it again: give its name again, with --confirm %s", name, name)
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findApplication(ctx, api, path, name)
	if err != nil {
		return err
	}
	if found == nil {
		return fmt.Errorf("no application is named %q here", name)
	}
	volumes, err := volumesToRestore(ctx, api, path, name, chosen, *every)
	if err != nil {
		return err
	}
	token, err := confirmation(ctx, api, *where.organization, "volume.restore", found.ID, *confirm)
	if err != nil {
		return err
	}
	body := map[string]any{"volumes": volumes, "confirmation": token}
	if *server != "" {
		body["serverId"] = *server
	}
	base := path + "/applications/" + found.ID
	var asked queuedDeployment
	if err := api.Do(ctx, "POST", base+"/volumes/restore", body, &asked); err != nil {
		return err
	}
	if err := a.follow(ctx, api, base, asked.Deployment, *noWait, *timeout); err != nil || *noWait {
		return err
	}
	_, _ = fmt.Fprintf(a.Out, "Application %s: restored; what its volumes held before is on detached volumes, which shipkeep volume list shows\n", name)
	if *server != "" {
		_, _ = fmt.Fprintln(a.Out, "Point its domains at the new server: Shipkeep changes no DNS record.")
	}
	return nil
}

// volumesToRestore is the backup of each volume, in the order of their names.
func volumesToRestore(ctx context.Context, api *client.Client, path, application string, chosen volumeChoices, every bool) ([]map[string]string, error) {
	var volumes volumeList
	if err := api.Do(ctx, "GET", path+"/volumes", nil, &volumes); err != nil {
		return nil, err
	}
	stored := map[string]string{}
	for _, one := range volumes.Items {
		if one.Application != nil && one.Application.Name == application && one.DetachedAt == nil {
			if !resourceID.MatchString(one.ID) {
				return nil, errors.New("the control plane sent an invalid volume ID")
			}
			stored[one.Name] = one.ID
		}
	}
	wanted := map[string]string{}
	if every {
		for name := range stored {
			wanted[name] = latest
		}
	}
	for name, id := range chosen {
		wanted[name] = id
	}
	names := make([]string, 0, len(wanted))
	for name := range wanted {
		names = append(names, name)
	}
	slices.Sort(names)
	asked := make([]map[string]string, 0, len(names))
	for _, name := range names {
		id := wanted[name]
		if id == latest {
			volume, ok := stored[name]
			if !ok {
				return nil, fmt.Errorf("application %s has no volume named %s", application, name)
			}
			var err error
			if id, err = latestBackup(ctx, api, path, volume, name); err != nil {
				return nil, err
			}
		}
		asked = append(asked, map[string]string{"name": name, "backupId": id})
	}
	if len(asked) == 0 {
		return nil, fmt.Errorf("application %s has no volume", application)
	}
	return asked, nil
}

func latestBackup(ctx context.Context, api *client.Client, path, volume, name string) (string, error) {
	var backups backupList
	if err := api.Do(ctx, "GET", path+"/volumes/"+volume+"/backups", nil, &backups); err != nil {
		return "", err
	}
	for _, one := range backups.Items {
		if one.State != "succeeded" || one.Destination.TargetID == nil {
			continue
		}
		if !resourceID.MatchString(one.ID) {
			return "", errors.New("the control plane sent an invalid backup ID")
		}
		return one.ID, nil
	}
	return "", fmt.Errorf("volume %s has no backup that can be restored: make one first, with shipkeep volume backup %s", name, volume)
}
