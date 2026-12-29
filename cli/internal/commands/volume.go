package commands

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// removalWait is past the 5 minutes a server has to answer: by then, the list says how it ended.
const removalWait = 6 * time.Minute

type named struct {
	Name string `json:"name"`
}

type volumeRemoval struct {
	State  string  `json:"state"`
	Reason *string `json:"reason"`
}

type volume struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	NodeName      string         `json:"nodeName"`
	SizeBytes     int64          `json:"sizeBytes"`
	UsedBytes     *int64         `json:"usedBytes"`
	DetachedAt    *string        `json:"detachedAt"`
	ServerRemoved bool           `json:"serverRemoved"`
	Removal       *volumeRemoval `json:"removal"`
	Application   *named         `json:"application"`
	Database      *named         `json:"database"`
	// Backup is how its backups stand; nil for a database's, which has its own.
	Backup *databaseBackups `json:"backup"`
}

type volumeList struct {
	Items     []volume `json:"items"`
	Truncated bool     `json:"truncated"`
}

// owner is what uses the volume, or "-" once it is deleted.
func (v volume) owner() string {
	switch {
	case v.Application != nil:
		return client.Clean(v.Application.Name)
	case v.Database != nil:
		return client.Clean(v.Database.Name) + " (database)"
	default:
		return "-"
	}
}

func (v volume) lastBackup() string {
	if v.Backup == nil {
		return "-"
	}
	return v.Backup.last()
}

func (v volume) state() string {
	switch {
	case v.ServerRemoved:
		return "server removed"
	case v.Removal != nil && v.Removal.State == "requested":
		return "being deleted"
	case v.Removal != nil:
		return "not deleted: " + v.Removal.reason()
	case v.DetachedAt != nil:
		return "detached"
	default:
		return "in use"
	}
}

// reason is why a removal failed, as the control plane names it, in words.
func (r volumeRemoval) reason() string {
	if r.Reason == nil || *r.Reason == "" {
		return "unknown reason"
	}
	return strings.ReplaceAll(client.Clean(*r.Reason), "_", " ")
}

// gibibytes shows a size as the interface does.
func gibibytes(bytes int64) string {
	return fmt.Sprintf("%.1f GiB", float64(bytes)/(1<<30))
}

// usedGibibytes keeps a small positive reading distinct from an empty volume.
func usedGibibytes(bytes int64) string {
	if bytes > 0 && gibibytes(bytes) == "0.0 GiB" {
		return "<0.1 GiB"
	}
	return gibibytes(bytes)
}

func (a *App) volume(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.volumeUsage()
	}
	switch args[0] {
	case "list":
		return a.volumesList(ctx, args[1:])
	case "backup", "restore", "remove":
		if len(args) < 2 {
			return a.volumeUsage()
		}
		target, flags := args[1], args[2:]
		if helpAsked(target) {
			// Each command reads its flags before it checks its target: -h stops it there.
			target, flags = "", []string{"-h"}
		}
		switch args[0] {
		case "backup":
			return a.volumeBackup(ctx, target, flags)
		case "restore":
			return a.volumeRestore(ctx, target, flags)
		default:
			return a.volumeRemove(ctx, target, flags)
		}
	default:
		return a.volumeUsage()
	}
}

func (a *App) volumeUsage() error {
	_, _ = fmt.Fprintln(a.Err, `Usage: shipkeep volume list
       shipkeep volume backup VOLUME_ID
       shipkeep volume restore APPLICATION --from VOLUME=BACKUP_ID --confirm APPLICATION
       shipkeep volume remove VOLUME_ID --confirm NAME`)
	return errUsage
}

func (a *App) volumesList(ctx context.Context, args []string) error {
	set := a.flags("volume list")
	where := a.targetFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	path, err := where.path()
	if err != nil {
		return err
	}
	api, err := a.connect()
	if err != nil {
		return err
	}
	var volumes volumeList
	if err := api.Do(ctx, "GET", path+"/volumes", nil, &volumes); err != nil {
		return err
	}
	table := tabwriter.NewWriter(a.Out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "VOLUME\tUSED BY\tSERVER\tSIZE\tUSED\tLAST BACKUP\tSTATE\tID")
	for _, item := range volumes.Items {
		used := "-"
		if item.UsedBytes != nil {
			used = usedGibibytes(*item.UsedBytes)
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", client.Clean(item.Name), item.owner(),
			client.Clean(item.NodeName), gibibytes(item.SizeBytes), used, item.lastBackup(), item.state(), client.Clean(item.ID))
	}
	if err := table.Flush(); err != nil {
		return fmt.Errorf("write the table: %w", err)
	}
	if volumes.Truncated {
		_, _ = fmt.Fprintf(a.Err, "Only the %d fullest are shown.\n", len(volumes.Items))
	}
	return nil
}

func (a *App) volumeRemove(ctx context.Context, id string, args []string) error {
	set := a.flags("volume remove")
	where := a.targetFlags(set)
	confirm := set.String("confirm", "", "the volume's exact name; its data cannot be brought back")
	noWait := set.Bool("no-wait", false, "return once the server is asked")
	timeout := set.Duration("timeout", removalWait, "how long to wait for the server")
	if err := parse(set, args); err != nil {
		return err
	}
	if !resourceID.MatchString(id) {
		return errors.New("the volume ID is not valid")
	}
	path, err := where.path()
	if err != nil {
		return err
	}
	if *confirm == "" {
		return errors.New("--confirm is required: give the volume's exact name")
	}
	api, err := a.connect()
	if err != nil {
		return err
	}
	token, err := confirmation(ctx, api, path, "volume.remove", id, *confirm)
	if err != nil {
		return err
	}
	var asked struct {
		ActionID *string `json:"actionId"`
	}
	removal := map[string]string{"confirmation": token}
	if err := api.Do(ctx, "POST", path+"/volumes/"+id+"/remove", removal, &asked); err != nil {
		return err
	}
	name := client.Clean(*confirm)
	if asked.ActionID == nil {
		_, _ = fmt.Fprintf(a.Out, "Volume %s forgotten. Its server was removed, and its disk keeps the data.\n", name)
		return nil
	}
	_, _ = fmt.Fprintf(a.Out, "Volume %s: its server is asked to delete it.\n", name)
	if *noWait {
		return nil
	}
	return a.followRemoval(ctx, api, path, id, name, *timeout)
}

// followRemoval waits until the volume is gone from the list, or says why it stayed. Stopping to
// wait stops nothing on the server.
func (a *App) followRemoval(ctx context.Context, api *client.Client, path, id, name string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	reads := a.watch(api, path+"/volumes", "the deletion of volume "+name+": it goes on, and shipkeep volume list shows it")
	for {
		var volumes volumeList
		if err := reads.next(ctx, &volumes); err != nil {
			return err
		}
		var found *volume
		for index := range volumes.Items {
			if volumes.Items[index].ID == id {
				found = &volumes.Items[index]
			}
		}
		switch {
		case found == nil && volumes.Truncated:
			return fmt.Errorf("volume %s is not among the %d listed, so its deletion cannot be followed", name, len(volumes.Items))
		case found == nil:
			_, _ = fmt.Fprintf(a.Out, "Volume %s deleted, with its data.\n", name)
			return nil
		case found.Removal == nil || found.Removal.State != "requested":
			why := "unknown reason"
			if found.Removal != nil {
				why = found.Removal.reason()
			}
			return fmt.Errorf("volume %s was not deleted: %s", name, why)
		}
	}
}

// confirmation asks for the single-use token of one destructive action, given the exact name. Its
// route is where the target lives: an environment's path for an action of an environment, which a
// token scoped to that environment reaches, or the organization's for one of the organization.
func confirmation(ctx context.Context, api *client.Client, route, action, target, name string) (string, error) {
	var issued struct {
		Token string `json:"token"`
	}
	request := map[string]string{"action": action, "target": target, "name": name}
	if err := api.Do(ctx, "POST", route+"/confirmations", request, &issued); err != nil {
		return "", err
	}
	return issued.Token, nil
}

// storedVolumes lists what a server's removal leaves on its disk. None for a control plane from
// before volumes, which does not know the route.
func storedVolumes(ctx context.Context, api *client.Client, organization, server string) (volumeList, error) {
	var volumes volumeList
	err := api.Do(ctx, "GET", "/api/v1/organizations/"+organization+"/volumes?nodeId="+server, nil, &volumes)
	var problem *client.ProblemError
	if errors.As(err, &problem) && problem.Status == 404 {
		return volumeList{}, nil
	}
	return volumes, err
}
