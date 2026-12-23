package commands

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/lib/config"
)

type database struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Engine      string `json:"engine"`
	Major       string `json:"major"`
	Image       string `json:"image"`
	CPUMillis   int64  `json:"cpuMillis"`
	MemoryBytes int64  `json:"memoryBytes"`
	// DataMemoryBytes is what its data may fill of its memory, for an engine that keeps it there.
	DataMemoryBytes *int64  `json:"dataMemoryBytes"`
	DiskBytes       int64   `json:"diskBytes"`
	State           string  `json:"state"`
	Failure         *string `json:"failure"`
	// Update is the newer image of its version, when there is one.
	Update *struct {
		Version string `json:"version"`
	} `json:"update"`
	// What did not hold while the database went on running.
	UpdateFailure   *string `json:"updateFailure"`
	ResizeFailure   *string `json:"resizeFailure"`
	RotationFailure *string `json:"rotationFailure"`
	// RotationWaits: its engine changes no password while a backup reads it.
	RotationWaits     bool   `json:"rotationWaits"`
	RotationImmediate bool   `json:"rotationImmediate"`
	Address           string `json:"address"`
	Port              int    `json:"port"`
	Server            struct {
		Name string `json:"name"`
	} `json:"server"`
	Volume struct {
		UsedBytes *int64 `json:"usedBytes"`
	} `json:"volume"`
	Backup databaseBackups `json:"backup"`
	// Restore is the last one; nil when none was ever asked.
	Restore *restore `json:"restore"`
	// FormerServers may still run it as it was before a restore, since they do not answer.
	FormerServers []struct {
		Name string `json:"name"`
	} `json:"formerServers"`
}

// What the API accepts, checked first: these values are sent, and the name is printed in lines to
// copy into shipkeep.yml.
var (
	databaseName  = regexp.MustCompile(`^[a-z][a-z0-9-]{1,38}[a-z0-9]$`)
	engineID      = regexp.MustCompile(`^[a-z]{2,20}$`)
	engineVersion = regexp.MustCompile(`^[0-9]{1,4}(?:\.[0-9]{1,4})?$`)

	errDatabaseName = errors.New("a database name has 3 to 40 lowercase letters, digits and hyphens, and starts with a letter")
)

// db handles the managed databases of an environment. None of its commands can show a password: no
// answer of the API holds one.
func (a *App) db(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return a.showUsage()
	}
	command, rest := args[0], args[1:]
	switch command {
	case "list":
		return a.dbList(ctx, rest)
	case "engines":
		return a.dbEngines(ctx, rest)
	case "create", "show", "logs", "start", "stop", "restart", "update", "resize", "rotate-password", "delete":
		if len(rest) == 0 {
			_, _ = fmt.Fprintf(a.Err, "shipkeep db %s needs a DATABASE, its name\n", command)
			return errUsage
		}
		name, flags := rest[0], rest[1:]
		if helpAsked(name) {
			// Each command reads its flags before it uses the name: -h stops it there.
			name, flags = "", []string{"-h"}
		} else if !databaseName.MatchString(name) {
			return errDatabaseName
		}
		switch command {
		case "create":
			return a.dbCreate(ctx, name, flags)
		case "show":
			return a.dbShow(ctx, name, flags)
		case "logs":
			return a.dbLogs(ctx, name, flags)
		case "resize":
			return a.dbResize(ctx, name, flags)
		case "delete":
			return a.dbDelete(ctx, name, flags)
		default:
			return a.dbOperate(ctx, command, name, flags)
		}
	default:
		return a.showUsage()
	}
}

func (a *App) dbList(ctx context.Context, args []string) error {
	set := a.flags("db list")
	where := a.targetFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	items, err := databases(ctx, api, path)
	if err != nil {
		return err
	}
	table := tabwriter.NewWriter(a.Out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "DATABASE\tENGINE\tSTATE\tDISK\tSERVER\tLAST BACKUP")
	for _, item := range items {
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\n", client.Clean(item.Name), item.engine(),
			client.Clean(item.State), item.disk(), client.Clean(item.Server.Name), item.Backup.last())
	}
	if err := table.Flush(); err != nil {
		return fmt.Errorf("write the table: %w", err)
	}
	return nil
}

// dbEngines shows what the control plane offers: nothing here knows an engine or a version.
func (a *App) dbEngines(ctx context.Context, args []string) error {
	set := a.flags("db engines")
	where := a.targetFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	var answer struct {
		Items []struct {
			ID             string `json:"id"`
			License        string `json:"license"`
			MinMemoryBytes int64  `json:"minMemoryBytes"`
			MinDiskBytes   int64  `json:"minDiskBytes"`
			// DataMemoryPercent is set for an engine that keeps its data in memory.
			DataMemoryPercent *int64 `json:"dataMemoryPercent"`
			Versions          []struct {
				Major string `json:"major"`
			} `json:"versions"`
		} `json:"items"`
	}
	if err := api.Do(ctx, "GET", path+"/database-engines", nil, &answer); err != nil {
		return err
	}
	table := tabwriter.NewWriter(a.Out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "ENGINE\tVERSIONS\tLEAST MEMORY\tLEAST DISK\tDATA IN MEMORY\tLICENSE")
	for _, item := range answer.Items {
		versions := make([]string, 0, len(item.Versions))
		for _, version := range item.Versions {
			versions = append(versions, client.Clean(version.Major))
		}
		data := "-"
		if item.DataMemoryPercent != nil {
			data = fmt.Sprintf("%d %% of it", *item.DataMemoryPercent)
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\t%s\n",
			client.Clean(item.ID), strings.Join(versions, ", "), binarySize(item.MinMemoryBytes), binarySize(item.MinDiskBytes), data, client.Clean(item.License))
	}
	if err := table.Flush(); err != nil {
		return fmt.Errorf("write the table: %w", err)
	}
	return nil
}

func (a *App) dbCreate(ctx context.Context, name string, args []string) error {
	set := a.flags("db create")
	where := a.targetFlags(set)
	engine := set.String("engine", "postgresql", "postgresql, mysql, mariadb, redis or mongodb: shipkeep db engines shows what is offered")
	describe := describedBy(set, "the newest one offered", "1", "1Gi", "10Gi, or more for a large Redis", "Shipkeep chooses the server")
	noWait, timeout := a.dbWaitFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	if !engineID.MatchString(*engine) {
		return errors.New("--engine is the name of an engine, such as mysql")
	}
	body, err := describe()
	if err != nil {
		return err
	}
	body["name"], body["engine"] = name, *engine
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	var created database
	if err := api.Do(ctx, "POST", path+"/databases", body, &created); err != nil {
		return err
	}
	_, err = a.followDatabase(ctx, api, path, created, *noWait, *timeout)
	return err
}

// describedBy adds the flags that say what a new database is, each with its default in words, and
// returns what reads them: what is left out is left to the control plane.
func describedBy(set *flag.FlagSet, newest, cores, bytes, stored, place string) func() (map[string]any, error) {
	version := set.String("version", "", "version of the engine, such as 18 or 8.4; by default "+newest)
	readSize := sizedBy(set, cores, bytes, stored)
	server := set.String("server", "", "server ID; by default "+place)
	return func() (map[string]any, error) {
		body, err := readSize()
		if err != nil {
			return nil, err
		}
		if *version != "" {
			if !engineVersion.MatchString(*version) {
				return nil, errors.New("--version is a number, such as 18 or 8.4")
			}
			body["major"] = *version
		}
		if *server != "" {
			if !resourceID.MatchString(*server) {
				return nil, errors.New("--server is not a valid ID")
			}
			body["serverId"] = *server
		}
		return body, nil
	}
}

// sizedBy adds the flags that say how large a database is, and returns what reads them.
func sizedBy(set *flag.FlagSet, cores, bytes, stored string) func() (map[string]any, error) {
	cpu := set.String("cpu", "", "CPU limit, such as 500m or 2; by default "+cores)
	memory := set.String("memory", "", "memory limit, such as 512Mi or 4Gi; by default "+bytes)
	disk := set.String("disk", "", "what its server keeps for its data, such as 20Gi; by default "+stored)
	return func() (map[string]any, error) {
		body := map[string]any{}
		for _, amount := range []struct {
			flag, value, key string
			read             func(string) (int64, bool)
		}{
			{"--cpu", *cpu, "cpuMillis", config.CPUMillis},
			{"--memory", *memory, "memoryBytes", config.SizeBytes},
			{"--disk", *disk, "diskBytes", config.SizeBytes},
		} {
			if amount.value == "" {
				continue
			}
			value, ok := amount.read(amount.value)
			if !ok {
				return nil, fmt.Errorf("%s is not an amount as shipkeep.yml writes it, such as 500m of CPU or 2Gi", amount.flag)
			}
			body[amount.key] = value
		}
		return body, nil
	}
}

func (a *App) dbShow(ctx context.Context, name string, args []string) error {
	set := a.flags("db show")
	where := a.targetFlags(set)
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
	table := tabwriter.NewWriter(a.Out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintf(table, "Engine\t%s\nImage\t%s\nState\t%s\n",
		found.engine(), client.Clean(found.Image), client.Clean(found.State))
	if found.Failure != nil {
		_, _ = fmt.Fprintf(table, "Failure\t%s\n", client.Clean(*found.Failure))
	}
	if found.Update != nil {
		_, _ = fmt.Fprintf(table, "Update\t%s, with shipkeep db update %s\n", client.Clean(found.Update.Version), name)
	}
	if found.UpdateFailure != nil {
		_, _ = fmt.Fprintf(table, "Last update\tundone: %s\n", client.Clean(*found.UpdateFailure))
	}
	if found.ResizeFailure != nil {
		_, _ = fmt.Fprintf(table, "Last resize\tundone: %s\n", client.Clean(*found.ResizeFailure))
	}
	if found.RotationFailure != nil {
		_, _ = fmt.Fprintf(table, "Last password change\t%s\n", client.Clean(*found.RotationFailure))
	}
	if found.Restore != nil {
		_, _ = fmt.Fprintf(table, "Last restore\t%s\n", found.Restore.last())
	}
	for _, former := range found.FormerServers {
		_, _ = fmt.Fprintf(table, "Left behind\t%s does not answer, and may still run it as it was before the restore\n", client.Clean(former.Name))
	}
	address := client.Clean(found.Address)
	_, _ = fmt.Fprintf(table, "Server\t%s\nCPU\t%dm\nMemory\t%s\nDisk\t%s\nAddress\t%s\nURL\t%s\n",
		client.Clean(found.Server.Name), found.CPUMillis, found.memory(), found.disk(),
		address, fmt.Sprintf("%s://app:***@%s:%d/%s", found.scheme(), address, found.Port, found.database()))
	_, _ = fmt.Fprintf(table, "Last backup\t%s\nBackup schedule\t%s\nRestore tests\t%s\n", found.Backup.last(), found.Backup.plan(), found.Backup.RestoreTests.stand())
	if err := table.Flush(); err != nil {
		return fmt.Errorf("write the table: %w", err)
	}
	// The name is the one that was asked for, checked above.
	_, _ = fmt.Fprintf(a.Out, `
An application of this environment receives the whole URL, its password included, in the
variable its shipkeep.yml names:

databases:
  - ref: %s
    env: %s
`, name, found.variable())
	return nil
}

func (a *App) dbOperate(ctx context.Context, operation, name string, args []string) error {
	set := a.flags("db " + operation)
	where := a.targetFlags(set)
	noWait, timeout := a.dbWaitFlags(set)
	var immediately *bool
	if operation == "rotate-password" {
		immediately = set.Bool("immediately", false, "after a leak: refuse the old password first; applications lose the database until they are deployed again")
	}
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
	var body any
	if immediately != nil {
		body = map[string]bool{"immediately": *immediately}
	}
	var asked database
	if err := api.Do(ctx, "POST", path+"/databases/"+found.ID+"/"+operation, body, &asked); err != nil {
		return err
	}
	if waits := asked.waiting(); waits != "" {
		_, _ = fmt.Fprintln(a.Out, waits)
	}
	ended, err := a.followDatabase(ctx, api, path, asked, *noWait, *timeout)
	if err != nil || *noWait {
		return err
	}
	// The database runs either way: only the operation that was asked for can have failed.
	switch {
	case operation == "update" && ended.UpdateFailure != nil:
		return fmt.Errorf("the update was undone, and the database runs its previous image: %s", client.Clean(*ended.UpdateFailure))
	case operation == "rotate-password" && ended.RotationFailure != nil:
		return errors.New(client.Clean(*ended.RotationFailure))
	}
	return nil
}

// dbResize gives a database another size. One that runs is made again with its new CPU and memory, and
// comes back as it was when it does not run so. The size of the disk changes at once.
func (a *App) dbResize(ctx context.Context, name string, args []string) error {
	set := a.flags("db resize")
	where := a.targetFlags(set)
	readSize := sizedBy(set, "as it is", "as it is", "as it is")
	noWait, timeout := a.dbWaitFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	size, err := readSize()
	if err != nil {
		return err
	}
	if len(size) == 0 {
		return errors.New("give at least one of --cpu, --memory and --disk")
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findDatabase(ctx, api, path, name)
	if err != nil {
		return err
	}
	var ended database
	if err := api.Do(ctx, "POST", path+"/databases/"+found.ID+"/resize", size, &ended); err != nil {
		return err
	}
	// Any other state was there before: nothing is under way, even when its last operation failed.
	if ended.State == "resizing" {
		ended, err = a.followDatabase(ctx, api, path, ended, *noWait, *timeout)
		if err != nil || *noWait {
			return err
		}
		if ended.ResizeFailure != nil {
			return fmt.Errorf("the resize was undone, and the database has its previous size: %s", client.Clean(*ended.ResizeFailure))
		}
	}
	next := ""
	if ended.State != "running" {
		next = ", from its next start on"
	}
	_, _ = fmt.Fprintf(a.Out, "Database %s: %dm of CPU, %s of memory and %s of disk%s\n",
		name, ended.CPUMillis, binarySize(ended.MemoryBytes), binarySize(ended.DiskBytes), next)
	return nil
}

// dbDelete deletes a database with its data. Its name is given twice: the second time, the control
// plane checks it too, and answers a confirmation for this database alone.
func (a *App) dbDelete(ctx context.Context, name string, args []string) error {
	set := a.flags("db delete")
	where := a.targetFlags(set)
	confirm := set.String("confirm", "", "the database's exact name; its data cannot be recovered")
	noWait, timeout := a.dbWaitFlags(set)
	if err := parse(set, args); err != nil {
		return err
	}
	if *confirm != name {
		return fmt.Errorf("this deletes the database with all its data, and only its backups stay: give its name again, with --confirm %s", name)
	}
	api, path, err := a.reach(where)
	if err != nil {
		return err
	}
	found, err := findDatabase(ctx, api, path, name)
	if err != nil {
		return err
	}
	token, err := confirmation(ctx, api, path, "database.delete", found.ID, *confirm)
	if err != nil {
		return err
	}
	var accepted struct {
		DeletesData bool `json:"deletesData"`
	}
	removal := map[string]string{"confirmation": token}
	if err := api.Do(ctx, "POST", path+"/databases/"+found.ID+"/delete", removal, &accepted); err != nil {
		return err
	}
	if !accepted.DeletesData {
		_, _ = fmt.Fprintf(a.Out, "Database %s: deleted; its data stays on the disk of %s, which was removed from Shipkeep\n",
			name, client.Clean(found.Server.Name))
		return nil
	}
	found.State = "deleting"
	_, err = a.followDatabase(ctx, api, path, *found, *noWait, *timeout)
	var problem *client.ProblemError
	if errors.As(err, &problem) && problem.Status == http.StatusNotFound {
		_, _ = fmt.Fprintf(a.Out, "Database %s: deleted, with its data\n", name)
		return nil
	}
	return err
}

// followDatabase reports state changes until the operation ends, and fails when it failed. It
// returns the database as last read. A state this version does not know is one more step: only the
// known ends stop it, or the timeout.
func (a *App) followDatabase(
	ctx context.Context,
	api *client.Client,
	path string,
	asked database,
	noWait bool,
	timeout time.Duration,
) (database, error) {
	if !resourceID.MatchString(asked.ID) {
		return asked, errors.New("the control plane sent an invalid database ID")
	}
	name := client.Clean(asked.Name)
	_, _ = fmt.Fprintf(a.Out, "Database %s: %s\n", name, client.Clean(asked.State))
	if noWait {
		return asked, nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	reads := a.watch(api, path+"/databases/"+asked.ID, "database "+name+": its server goes on, and shipkeep db show "+name+" tells where it stands")
	for last := asked; ; {
		switch last.State {
		case "running", "stopped":
			// Somebody else's operation came after this one, whose end nobody saw.
			if end, known := endOf[asked.State]; known && last.State != end {
				return last, fmt.Errorf("database %s is %s: another operation came after this one, which may have failed; shipkeep db show %s says where it stands", name, last.State, name)
			}
			return last, nil
		case "failed":
			if last.Failure != nil {
				return last, fmt.Errorf("the operation failed: %s", client.Clean(*last.Failure))
			}
			return last, errors.New("the operation failed")
		}
		var next database
		if err := reads.next(ctx, &next); err != nil {
			return last, err
		}
		if next.State != last.State {
			_, _ = fmt.Fprintf(a.Out, "Database %s: %s\n", name, client.Clean(next.State))
		}
		last = next
	}
}

// endOf is the state an operation brings a database to when it goes well, by the state it is in meanwhile.
// The others bring it back to what it was.
var endOf = map[string]string{"creating": "running", "restoring": "running", "starting": "running", "restarting": "running", "stopping": "stopped"}

func (a *App) dbWaitFlags(set *flag.FlagSet) (*bool, *time.Duration) {
	return set.Bool("no-wait", false, "return once the operation is asked for"),
		set.Duration("timeout", defaultWait, "how long to follow the operation")
}

// reach checks the environment named by the flags, then connects.
func (a *App) reach(where target) (*client.Client, string, error) {
	path, err := where.path()
	if err != nil {
		return nil, "", err
	}
	api, err := a.connect()
	if err != nil {
		return nil, "", err
	}
	return api, path, nil
}

func databases(ctx context.Context, api *client.Client, path string) ([]database, error) {
	var answer struct {
		Items []database `json:"items"`
	}
	if err := api.Do(ctx, "GET", path+"/databases", nil, &answer); err != nil {
		return nil, err
	}
	return answer.Items, nil
}

func findDatabase(ctx context.Context, api *client.Client, path, name string) (*database, error) {
	items, err := databases(ctx, api, path)
	if err != nil {
		return nil, err
	}
	for index := range items {
		if items[index].Name != name {
			continue
		}
		// The ID came from the API; it still decides a URL, so it is checked like any other.
		if !resourceID.MatchString(items[index].ID) {
			return nil, errors.New("the control plane sent an invalid database ID")
		}
		return &items[index], nil
	}
	return nil, fmt.Errorf("no database is named %q here", name)
}

// scheme starts the URL applications connect with: what their drivers read, not the engine's name.
func (d *database) scheme() string {
	if d.Engine == "mariadb" {
		return "mysql"
	}
	return client.Clean(d.Engine)
}

// database ends that URL: Redis numbers its databases, and the drivers of MongoDB would otherwise look
// for it at an address that it has inside its container alone.
func (d *database) database() string {
	switch d.Engine {
	case "redis":
		return "0"
	case "mongodb":
		return "app?directConnection=true"
	default:
		return "app"
	}
}

// variable is the one applications usually read that URL from: one often has a Redis beside its database.
func (d *database) variable() string {
	switch d.Engine {
	case "redis":
		return "REDIS_URL"
	case "mongodb":
		return "MONGODB_URI"
	default:
		return "DATABASE_URL"
	}
}

// waiting says what a change of its password waits for; nothing when it does not.
func (d *database) waiting() string {
	switch {
	case !d.RotationWaits:
		return ""
	case d.RotationImmediate:
		return "The backup under way is being cancelled: the old password works until its server has stopped it, 15 minutes at most."
	default:
		return "The change waits for the end of the backup under way."
	}
}

// memory says what the data may fill of it, where it stays there.
func (d *database) memory() string {
	if d.DataMemoryBytes == nil {
		return binarySize(d.MemoryBytes)
	}
	return fmt.Sprintf("%s, %s of it for data: once that is full, it refuses writes and still reads",
		binarySize(d.MemoryBytes), binarySize(*d.DataMemoryBytes))
}

func (d *database) engine() string {
	return client.Clean(d.Engine) + " " + client.Clean(d.Major)
}

// disk is what it holds of what its server keeps for it; "-" before the first measurement.
func (d *database) disk() string {
	used := "-"
	if d.Volume.UsedBytes != nil {
		used = binarySize(*d.Volume.UsedBytes)
	}
	return used + " of " + binarySize(d.DiskBytes)
}

// binarySize writes a size as shipkeep.yml does: "4Gi", "1.5Gi", "320Mi".
func binarySize(bytes int64) string {
	for _, unit := range []struct {
		name  string
		bytes int64
	}{{"Ti", 1 << 40}, {"Gi", 1 << 30}} {
		if bytes >= unit.bytes {
			return strconv.FormatFloat(math.Round(float64(bytes)/float64(unit.bytes)*10)/10, 'f', -1, 64) + unit.name
		}
	}
	return strconv.FormatInt(int64(math.Round(float64(bytes)/(1<<20))), 10) + "Mi"
}
