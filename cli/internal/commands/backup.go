package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"text/tabwriter"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// backupWait is how long a backup is followed: a large database takes hours to copy, and stopping
// to follow it stops nothing.
const backupWait = 6 * time.Hour

type backup struct {
	ID           string `json:"id"`
	DatabaseName string `json:"databaseName"`
	State        string `json:"state"`
	Scheduled    bool   `json:"scheduled"`
	Failure      *struct {
		Message string `json:"message"`
	} `json:"failure"`
	RetryAt     *string `json:"retryAt"`
	Destination struct {
		Retention *string `json:"retention"`
		Bucket    string  `json:"bucket"`
	} `json:"destination"`
	SizeBytes *int64 `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
}

type backupList struct {
	Items     []backup `json:"items"`
	Truncated bool     `json:"truncated"`
}

// databaseBackups is how the backups of a database stand, as the database itself says it.
type databaseBackups struct {
	LastSucceededAt *string `json:"lastSucceededAt"`
	Level           string  `json:"level"`
	Schedule        *struct {
		Cron      string  `json:"cron"`
		Keep      int     `json:"keep"`
		Retention *string `json:"retention"`
		NextRunAt string  `json:"nextRunAt"`
		Skipped   *struct {
			At      string `json:"at"`
			Message string `json:"message"`
		} `json:"skipped"`
	} `json:"schedule"`
}

// last is when the last good backup ended, and that it is late when the control plane says so.
func (b databaseBackups) last() string {
	switch {
	case b.LastSucceededAt == nil && b.Level == "late":
		return "never, late"
	case b.LastSucceededAt == nil:
		return "never"
	case b.Level == "late":
		return moment(*b.LastSucceededAt) + ", late"
	default:
		return moment(*b.LastSucceededAt)
	}
}

func (b databaseBackups) plan() string {
	if b.Schedule == nil {
		return "none"
	}
	kept := fmt.Sprintf("the %d latest kept", b.Schedule.Keep)
	if b.Schedule.Retention != nil && *b.Schedule.Retention == "bucket" {
		kept = "the bucket removes old ones"
	}
	return fmt.Sprintf("%s (UTC), %s, next one %s", client.Clean(b.Schedule.Cron), kept, moment(b.Schedule.NextRunAt))
}

func (b backup) state() string {
	state := client.Clean(b.State)
	if b.Failure == nil || b.State == "succeeded" || b.State == "cancelled" {
		return state
	}
	state += ": " + client.Clean(b.Failure.Message)
	if b.RetryAt != nil {
		state += " Next try " + moment(*b.RetryAt) + "."
	}
	return state
}

func (b backup) size() string {
	if b.SizeBytes == nil {
		return "-"
	}
	return binarySize(*b.SizeBytes)
}

// moment shows a time of the API to the minute, with its zone: schedules are in UTC too.
func moment(value string) string {
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return client.Clean(value)
	}
	return at.UTC().Format("2006-01-02 15:04 UTC")
}

// backup handles the backups of an environment's databases, those of deleted ones included.
func (a *App) backup(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.showUsage()
	}
	command, rest := args[0], args[1:]
	switch command {
	case "list":
		return a.backupList(ctx, rest)
	case "create", "schedule":
		if len(rest) == 0 {
			_, _ = fmt.Fprintf(a.Err, "shipkeep backup %s needs a DATABASE, its name\n", command)
			return errUsage
		}
		name := rest[0]
		if !databaseName.MatchString(name) {
			return errDatabaseName
		}
		if command == "create" {
			return a.backupCreate(ctx, name, rest[1:])
		}
		return a.backupSchedule(ctx, name, rest[1:])
	case "remove", "restore":
		if len(rest) == 0 {
			_, _ = fmt.Fprintf(a.Err, "shipkeep backup %s needs a BACKUP_ID, as shipkeep backup list shows it\n", command)
			return errUsage
		}
		if !resourceID.MatchString(rest[0]) {
			return errors.New("the backup ID is not valid")
		}
		if command == "restore" {
			return a.backupRestore(ctx, rest[0], rest[1:])
		}
		return a.backupRemove(ctx, rest[0], rest[1:])
	default:
		return a.showUsage()
	}
}

func (a *App) backupList(ctx context.Context, args []string) error {
	set := a.flags("backup list")
	where := a.targetFlags(set)
	of := set.String("database", "", "only those of this database, by its name")
	deleted := set.Bool("deleted", false, "only those that deleted databases left")
	if err := parse(set, args); err != nil {
		return err
	}
	if *of != "" && *deleted {
		return errors.New("--database names a database that exists: leave out --deleted")
	}
	if *of != "" && !databaseName.MatchString(*of) {
		return errDatabaseName
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	source := path + "/backups"
	switch {
	case *deleted:
		source += "?deleted=true"
	case *of != "":
		found, err := findDatabase(ctx, api, path, *of)
		if err != nil {
			return err
		}
		source = path + "/databases/" + found.ID + "/backups"
	}
	var backups backupList
	if err := api.Do(ctx, "GET", source, nil, &backups); err != nil {
		return err
	}
	table := tabwriter.NewWriter(a.Out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "DATABASE\tASKED\tBY\tSIZE\tID\tSTATE")
	for _, item := range backups.Items {
		by := "hand"
		if item.Scheduled {
			by = "schedule"
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\n", client.Clean(item.DatabaseName), moment(item.CreatedAt),
			by, item.size(), client.Clean(item.ID), item.state())
	}
	if err := table.Flush(); err != nil {
		return fmt.Errorf("write the table: %w", err)
	}
	if backups.Truncated {
		_, _ = fmt.Fprintf(a.Err, "Only the %d latest are shown.\n", len(backups.Items))
	}
	return nil
}

func (a *App) backupCreate(ctx context.Context, name string, args []string) error {
	set := a.flags("backup create")
	where := a.targetFlags(set)
	noWait := set.Bool("no-wait", false, "return once the backup is asked for")
	timeout := set.Duration("timeout", backupWait, "how long to follow the backup")
	if err := parse(set, args); err != nil {
		return err
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findDatabase(ctx, api, path, name)
	if err != nil {
		return err
	}
	source := path + "/databases/" + found.ID + "/backups"
	var asked backup
	if err := api.Do(ctx, "POST", source, nil, &asked); err != nil {
		return err
	}
	if !resourceID.MatchString(asked.ID) {
		return errors.New("the control plane sent an invalid backup ID")
	}
	return a.followBackup(ctx, api, source+"/"+asked.ID, asked, *noWait, *timeout)
}

// followBackup reports each change until the backup ends, and fails unless it is stored. An attempt
// that failed is not the end: the next one is announced. A state this version does not know is one
// more step.
func (a *App) followBackup(ctx context.Context, api *client.Client, path string, last backup, noWait bool, timeout time.Duration) error {
	name := client.Clean(last.DatabaseName)
	_, _ = fmt.Fprintf(a.Out, "Backup of %s: %s\n", name, last.state())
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
	for {
		switch last.State {
		case "succeeded":
			_, _ = fmt.Fprintf(a.Out, "Backup of %s: stored, %s, encrypted, in the bucket %s\n",
				name, last.size(), client.Clean(last.Destination.Bucket))
			return nil
		case "failed", "cancelled":
			return fmt.Errorf("the backup was not made: %s", last.state())
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("stopped following the backup of %s while %s: it goes on, and shipkeep backup list shows it", name, client.Clean(last.State))
		case <-ticker.C:
		}
		var next backup
		if err := api.Do(ctx, "GET", path, nil, &next); err != nil {
			if ctx.Err() != nil {
				continue // The loop reports why following stopped.
			}
			return err
		}
		if next.state() != last.state() && next.State != "succeeded" && next.State != "failed" && next.State != "cancelled" {
			_, _ = fmt.Fprintf(a.Out, "Backup of %s: %s\n", name, next.state())
		}
		last = next
	}
}

// backupSchedule shows when a database is backed up, sets it, or removes it.
func (a *App) backupSchedule(ctx context.Context, name string, args []string) error {
	set := a.flags("backup schedule")
	where := a.targetFlags(set)
	cron := set.String("cron", "", `when, as five fields in UTC, such as "0 3 * * *" for every day at 03:00`)
	keep := set.Int("keep", 0, "how many of its backups are kept, from 1 to 365; by default 14, or what it keeps already")
	remove := set.Bool("remove", false, "make no more backups; those it made stay")
	if err := parse(set, args); err != nil {
		return err
	}
	given := map[string]bool{}
	set.Visit(func(one *flag.Flag) { given[one.Name] = true })
	switch {
	case *remove && (given["cron"] || given["keep"]):
		return errors.New("--remove takes neither --cron nor --keep")
	case given["keep"] && (*keep < 1 || *keep > 365):
		return errors.New("--keep is a number from 1 to 365")
	case given["cron"] && *cron == "":
		return errors.New("--cron is empty: give five fields, or --remove")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findDatabase(ctx, api, path, name)
	if err != nil {
		return err
	}
	source := path + "/databases/" + found.ID
	current := found.Backup.Schedule
	if *remove {
		if err := api.Do(ctx, "POST", source+"/backup-schedule/remove", nil, nil); err != nil {
			return err
		}
		_, _ = fmt.Fprintf(a.Out, "Database %s: no longer backed up on a schedule; the backups it made stay\n", name)
		return nil
	}
	if given["cron"] || given["keep"] {
		body := map[string]any{"cron": *cron}
		if !given["cron"] {
			if current == nil {
				return errors.New("this database has no schedule yet: give --cron too")
			}
			body["cron"] = current.Cron
		}
		switch {
		case given["keep"]:
			body["keep"] = *keep
		case current != nil:
			// Left out, the control plane would go back to its default.
			body["keep"] = current.Keep
		}
		if err := api.Do(ctx, "POST", source+"/backup-schedule", body, nil); err != nil {
			return err
		}
		if err := api.Do(ctx, "GET", source, nil, found); err != nil {
			return err
		}
	}
	_, _ = fmt.Fprintf(a.Out, "Schedule: %s\nLast good backup: %s\n", found.Backup.plan(), found.Backup.last())
	if found.Backup.Schedule != nil && found.Backup.Schedule.Skipped != nil {
		skipped := found.Backup.Schedule.Skipped
		_, _ = fmt.Fprintf(a.Out, "The one due %s was not made: %s\n", moment(skipped.At), client.Clean(skipped.Message))
	}
	return nil
}

// backupRemove deletes a backup, given the name of its database: the control plane checks it, and
// answers a confirmation for this backup alone.
func (a *App) backupRemove(ctx context.Context, id string, args []string) error {
	set := a.flags("backup remove")
	where := a.targetFlags(set)
	confirm := set.String("confirm", "", "the exact name of its database; the backup cannot be brought back")
	if err := parse(set, args); err != nil {
		return err
	}
	if *confirm == "" {
		return errors.New("--confirm is required: give the exact name of its database")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	token, err := confirmation(ctx, api, *where.organization, "backup.delete", id, *confirm)
	if err != nil {
		return err
	}
	// Read first: once it is gone, nothing says what became of its archive.
	archive, err := archiveOf(ctx, api, path, id)
	if err != nil {
		return err
	}
	removal := map[string]string{"confirmation": token}
	if err := api.Do(ctx, "POST", path+"/backups/"+id+"/remove", removal, nil); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(a.Out, "Backup of %s removed. %s\n", client.Clean(*confirm), archive)
	return nil
}

// archiveOf says what becomes of the archive of a backup once it is removed: Shipkeep deletes it only
// where it is the one that removes archives.
func archiveOf(ctx context.Context, api *client.Client, path, id string) (string, error) {
	found, err := findBackup(ctx, api, path, id)
	if err != nil {
		return "", err
	}
	switch {
	case found == nil:
		// Too old for either list, so nothing here knows which.
		return "Its archive goes too, unless the bucket is the one that removes old backups.", nil
	case found.State != "succeeded":
		return "It held nothing.", nil
	case found.Destination.Retention != nil && *found.Destination.Retention == "shipkeep":
		return "Its archive is deleted from the bucket " + client.Clean(found.Destination.Bucket) + ".", nil
	default:
		return "Its archive stays in the bucket " + client.Clean(found.Destination.Bucket) + ".", nil
	}
}

// findBackup looks for a backup among the latest of the environment, then among those that deleted
// databases left; nil when it is older than both lists go.
func findBackup(ctx context.Context, api *client.Client, path, id string) (*backup, error) {
	for _, source := range []string{"/backups", "/backups?deleted=true"} {
		var backups backupList
		if err := api.Do(ctx, "GET", path+source, nil, &backups); err != nil {
			return nil, err
		}
		for index := range backups.Items {
			if backups.Items[index].ID == id {
				return &backups.Items[index], nil
			}
		}
	}
	return nil, nil //nolint:nilnil // Not an error: the caller says what it means.
}
