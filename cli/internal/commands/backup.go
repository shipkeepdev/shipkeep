package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"text/tabwriter"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
)

// backupWait is how long a backup is followed: a large database takes hours to copy, and stopping
// to follow it stops nothing.
const backupWait = 6 * time.Hour

// backup is one of a database, or of a volume of an application: Subject says which, and the names of
// the other are empty.
type backup struct {
	ID              string `json:"id"`
	Subject         string `json:"subject"`
	DatabaseName    string `json:"databaseName"`
	Engine          string `json:"engine"`
	ApplicationName string `json:"applicationName"`
	VolumeName      string `json:"volumeName"`
	State           string `json:"state"`
	Scheduled       bool   `json:"scheduled"`
	Failure         *struct {
		Message string `json:"message"`
	} `json:"failure"`
	RetryAt     *string `json:"retryAt"`
	Destination struct {
		// TargetID is nil once the storage was removed: nothing can be read from there any more.
		TargetID  *string `json:"targetId"`
		Retention *string `json:"retention"`
		Bucket    string  `json:"bucket"`
	} `json:"destination"`
	SizeBytes *int64 `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
	// RestoreTest is what restoring it into a scratch database came to; nil when it was not tested.
	RestoreTest *restoreTest `json:"restoreTest"`
}

type restoreTest struct {
	State          string  `json:"state"`
	Message        *string `json:"message"`
	ExpectedTables *int64  `json:"expectedTables"`
}

// message is why it failed or was not run, or "" when the control plane gives no reason.
func (t *restoreTest) message() string {
	if t == nil || t.Message == nil {
		return ""
	}
	return client.Clean(*t.Message)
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
	// RestoreTests is nil for a volume, whose backups are not tested.
	RestoreTests *restoreTests `json:"restoreTests"`
}

type restoreTests struct {
	Enabled      bool         `json:"enabled"`
	Level        string       `json:"level"`
	LastPassedAt *string      `json:"lastPassedAt"`
	NextAt       *string      `json:"nextAt"`
	Last         *restoreTest `json:"last"`
}

// stand says how the weekly restore tests stand, as the control plane gives their level.
func (r *restoreTests) stand() string {
	if r == nil || !r.Enabled {
		return "off"
	}
	text := "every week"
	skipped := r.Last != nil && r.Last.State == "skipped"
	switch {
	case r.Level == "failed":
		text += ", and the last backup tested would not come back"
		if r.Last != nil && r.Last.State == "failed" {
			return text + ": " + r.Last.message()
		}
	case r.Level == "late":
		text += ", but no test has passed lately"
	case r.LastPassedAt != nil && skipped:
		text += ", the last one that passed ended " + moment(*r.LastPassedAt)
	case r.LastPassedAt != nil:
		text += ", the last test passed " + moment(*r.LastPassedAt)
	case r.NextAt != nil:
		text += ", the next test comes with the backup of " + moment(*r.NextAt)
	}
	if skipped {
		text += ". The last test was not run: " + r.Last.message()
	}
	return text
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

func (b backup) ofVolume() bool { return b.Subject == "volume" }

// origin is what it copied: its kind, its name, which is the one --confirm takes, and its application.
func (b backup) origin() (kind, name, application string) {
	if !b.ofVolume() {
		return "database", client.Clean(b.DatabaseName), "-"
	}
	application = "-" // deleted before this backup was made
	if b.ApplicationName != "" {
		application = client.Clean(b.ApplicationName)
	}
	return "volume", client.Clean(b.VolumeName), application
}

func (b backup) state() string {
	state := client.Clean(b.State)
	if b.State == "succeeded" {
		return state + b.tested()
	}
	if b.Failure == nil || b.State == "cancelled" {
		return state
	}
	state += ": " + client.Clean(b.Failure.Message)
	if b.RetryAt != nil {
		state += " Next try " + moment(*b.RetryAt) + "."
	}
	return state
}

// tested is what its restore test says of it. One that was not run says nothing.
func (b backup) tested() string {
	if b.RestoreTest == nil {
		return ""
	}
	switch b.RestoreTest.State {
	case "passed":
		if b.RestoreTest.ExpectedTables == nil {
			holds := map[string]string{"redis": "keys", "mongodb": "collections"}[b.Engine]
			if holds == "" {
				holds = "tables"
			}
			return ", and a test restored it; its " + holds + " were not compared, as the backup did not record how many it has"
		}
		return ", and a test restored it"
	case "running":
		return ", being tested"
	case "failed":
		return ", but it would not come back: " + b.RestoreTest.message()
	default:
		return ""
	}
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

// backup handles the backups of an environment: it lists and removes those of databases and of volumes,
// deleted or not, and makes and plans those of databases.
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
		name, flags := rest[0], rest[1:]
		if helpAsked(name) {
			name, flags = "", []string{"-h"}
		} else if !databaseName.MatchString(name) {
			return errDatabaseName
		}
		if command == "create" {
			return a.backupCreate(ctx, name, flags)
		}
		return a.backupSchedule(ctx, name, flags)
	case "remove", "restore":
		if len(rest) == 0 {
			_, _ = fmt.Fprintf(a.Err, "shipkeep backup %s needs a BACKUP_ID, as shipkeep backup list shows it\n", command)
			return errUsage
		}
		id, flags := rest[0], rest[1:]
		if helpAsked(id) {
			id, flags = "", []string{"-h"}
		} else if !resourceID.MatchString(id) {
			return errors.New("the backup ID is not valid")
		}
		if command == "restore" {
			return a.backupRestore(ctx, id, flags)
		}
		return a.backupRemove(ctx, id, flags)
	default:
		return a.showUsage()
	}
}

func (a *App) backupList(ctx context.Context, args []string) error {
	set := a.flags("backup list")
	where := a.targetFlags(set)
	of := set.String("database", "", "only those of this database, by its name")
	volume := set.String("volume", "", "only those of this volume, by its ID")
	deleted := set.Bool("deleted", false, "only those that deleted databases left, or deleted volumes with --kind volume")
	kind := set.String("kind", "", "only those of databases, or only those of volumes: database or volume")
	if err := parse(set, args); err != nil {
		return err
	}
	switch {
	case (*of != "" || *volume != "") && (*deleted || *kind != ""), *of != "" && *volume != "":
		return errors.New("--database and --volume each name one that exists: leave out the other filters")
	case *of != "" && !databaseName.MatchString(*of):
		return errDatabaseName
	case *volume != "" && !resourceID.MatchString(*volume):
		return errors.New("--volume is not a valid ID")
	case *kind != "" && *kind != "database" && *kind != "volume":
		return errors.New("--kind is database or volume")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	source := path + "/backups"
	query := url.Values{}
	if *deleted {
		query.Set("deleted", "true")
	}
	if *kind != "" {
		query.Set("subject", *kind)
	}
	switch {
	case len(query) > 0:
		source += "?" + query.Encode()
	case *volume != "":
		source = path + "/volumes/" + *volume + "/backups"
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
	_, _ = fmt.Fprintln(table, "KIND\tNAME\tAPPLICATION\tASKED\tBY\tSIZE\tID\tSTATE")
	for _, item := range backups.Items {
		by := "hand"
		if item.Scheduled {
			by = "schedule"
		}
		kind, name, application := item.origin()
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", kind, name, application,
			moment(item.CreatedAt), by, item.size(), client.Clean(item.ID), item.state())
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
	_, name, _ := last.origin()
	_, _ = fmt.Fprintf(a.Out, "Backup of %s: %s\n", name, last.state())
	if noWait {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	reads := a.watch(api, path, "the backup of "+name+": it goes on, and shipkeep backup list shows it")
	for {
		switch last.State {
		case "succeeded":
			_, _ = fmt.Fprintf(a.Out, "Backup of %s: stored, %s, encrypted, in the bucket %s\n",
				name, last.size(), client.Clean(last.Destination.Bucket))
			return nil
		case "failed", "cancelled":
			return fmt.Errorf("the backup was not made: %s", last.state())
		}
		var next backup
		if err := reads.next(ctx, &next); err != nil {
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
	tests := set.Bool("restore-tests", false, "restore one of its backups every week into a scratch database, to check that it comes back; its whole archive is read from the bucket, which some storages charge for")
	remove := set.Bool("remove", false, "make no more backups; those it made stay")
	if err := parse(set, args); err != nil {
		return err
	}
	given := map[string]bool{}
	set.Visit(func(one *flag.Flag) { given[one.Name] = true })
	switch {
	case *remove && (given["cron"] || given["keep"] || given["restore-tests"]):
		return errors.New("--remove takes no other setting of the schedule")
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
	if given["cron"] || given["keep"] || given["restore-tests"] {
		body := map[string]any{"cron": *cron}
		if given["restore-tests"] {
			body["restoreTests"] = *tests
		}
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
	_, _ = fmt.Fprintf(a.Out, "Schedule: %s\nLast good backup: %s\nRestore tests: %s\n", found.Backup.plan(), found.Backup.last(), found.Backup.RestoreTests.stand())
	if found.Backup.Schedule != nil && found.Backup.Schedule.Skipped != nil {
		skipped := found.Backup.Schedule.Skipped
		_, _ = fmt.Fprintf(a.Out, "The one due %s was not made: %s\n", moment(skipped.At), client.Clean(skipped.Message))
	}
	return nil
}

// backupRemove deletes a backup, given the name of its database or of its volume: the control plane
// checks it, and answers a confirmation for this backup alone.
func (a *App) backupRemove(ctx context.Context, id string, args []string) error {
	set := a.flags("backup remove")
	where := a.targetFlags(set)
	confirm := set.String("confirm", "", "the exact name of its database, or of its volume; the backup cannot be brought back")
	if err := parse(set, args); err != nil {
		return err
	}
	if *confirm == "" {
		return errors.New("--confirm is required: give the exact name of its database, or of its volume")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	// Read first: the two kinds are removed apart, and once it is gone, nothing says what became of its
	// archive.
	found, err := findBackup(ctx, api, path, id)
	if err != nil {
		return err
	}
	action, source := "backup.delete", path+"/backups/"
	if found != nil && found.ofVolume() {
		action, source = "volume_backup.delete", path+"/volume-backups/"
	}
	token, err := confirmation(ctx, api, path, action, id, *confirm)
	if err != nil {
		return err
	}
	if err := api.Do(ctx, "POST", source+id+"/remove", map[string]string{"confirmation": token}, nil); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(a.Out, "Backup of %s removed. %s\n", client.Clean(*confirm), archiveOf(found))
	return nil
}

// findBackup reads a backup in the lists of its environment; nil when it is too old for all of them.
func findBackup(ctx context.Context, api *client.Client, path, id string) (*backup, error) {
	for _, source := range []string{"/backups", "/backups?deleted=true", "/backups?deleted=true&subject=volume"} {
		var backups backupList
		if err := api.Do(ctx, "GET", path+source, nil, &backups); err != nil {
			return nil, err
		}
		for _, item := range backups.Items {
			if item.ID == id {
				return &item, nil
			}
		}
	}
	return nil, nil //nolint:nilnil // it may exist all the same, so it is no error
}

// archiveOf says what becomes of the archive of a backup once it is removed: Shipkeep deletes it only
// where it is the one that removes archives.
func archiveOf(removed *backup) string {
	if removed == nil {
		return "Its archive goes too, unless the bucket is the one that removes old backups."
	}
	retention := removed.Destination.Retention
	switch {
	case removed.State != "succeeded":
		return "It held nothing."
	case retention != nil && *retention == "shipkeep":
		return "Its archive is deleted from the bucket " + client.Clean(removed.Destination.Bucket) + "."
	default:
		return "Its archive stays in the bucket " + client.Clean(removed.Destination.Bucket) + "."
	}
}
