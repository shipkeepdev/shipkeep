package actions

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	copiedVolume = "sk-vol-1a2b3c-data"
	writerName   = "sk-web-r1-0"
	writerID     = "w"
)

// tarOf is the tar of the entries, each a name: a directory when it ends with "/", a link when it has a
// ">", a device when it starts with "!", a file otherwise.
func tarOf(names ...string) []byte {
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	for _, name := range names {
		header := &tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o640, Uid: 70, Gid: 71, Size: int64(len(name)), Format: tar.FormatPAX}
		if strings.HasSuffix(name, "/") {
			header.Typeflag, header.Size = tar.TypeDir, 0
		}
		if at := strings.IndexByte(name, '>'); at > 0 {
			header.Typeflag, header.Name, header.Linkname, header.Size = tar.TypeSymlink, name[:at], name[at+1:], 0
		}
		if name[0] == '!' {
			header.Typeflag, header.Name, header.Size = tar.TypeChar, name[1:], 0
		}
		if err := w.WriteHeader(header); err != nil {
			panic(err)
		}
		_, _ = io.WriteString(w, name[:header.Size])
	}
	_ = w.Close()
	return out.Bytes()
}

func namesIn(t *testing.T, data []byte) []string {
	t.Helper()
	var names []string
	r := tar.NewReader(bytes.NewReader(data))
	for {
		header, err := r.Next()
		if errors.Is(err, io.EOF) {
			return names
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, header.Name)
	}
}

// fakeHost is a Docker with one volume, and the containers that mount it.
type fakeHost struct {
	mu     sync.Mutex
	events []string

	volumes map[string]docker.Volume
	image   *docker.Image
	// layer is what an import makes.
	layer string
	users []docker.ContainerSummary
	// helper is the copy's container, when there is one, and created how it was asked for.
	helper  *docker.Container
	created []docker.ContainerConfig

	// holds is Docker's archive of the volume, which then fails with reading, if set. during runs once
	// it was asked for.
	holds   []byte
	reading error
	during  func()
	// wrote is what Docker unpacked. It takes takes bytes, when not 0, then answers writing.
	wrote   bytes.Buffer
	takes   int64
	writing error
	// fail makes a call fail, by its name, or by its name and what it is for.
	fail map[string]error
}

func newFakeHost(holds ...string) *fakeHost {
	managed := map[string]string{docker.ManagedLabel: "true"}
	return &fakeHost{
		volumes: map[string]docker.Volume{copiedVolume: {Name: copiedVolume, Labels: managed}}, layer: emptyLayer,
		users: []docker.ContainerSummary{{ID: writerID, Names: []string{"/" + writerName}, State: "running", Labels: managed}}, holds: tarOf(append([]string{"./"}, holds...)...),
	}
}

func (h *fakeHost) note(call, what string) error {
	h.events = append(h.events, strings.TrimSpace(call+" "+what))
	if err := h.fail[strings.TrimSpace(call+" "+what)]; err != nil {
		return err
	}
	return h.fail[call]
}

func (h *fakeHost) seen() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.events)
}

func (h *fakeHost) state(id string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, user := range h.users {
		if user.ID == id {
			return user.State
		}
	}
	return ""
}

func (h *fakeHost) become(id, state string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for i := range h.users {
		if h.users[i].ID == id {
			h.users[i].State = state
		}
	}
}

func (h *fakeHost) Volume(_ context.Context, name string) (docker.Volume, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.fail["volume"]; err != nil {
		return docker.Volume{}, err
	}
	volume, ok := h.volumes[name]
	if !ok {
		return docker.Volume{}, docker.ErrNotFound
	}
	return volume, nil
}

func (h *fakeHost) Image(_ context.Context, ref string) (docker.Image, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.fail["image"]; err != nil {
		return docker.Image{}, err
	}
	if h.image == nil || ref != "shipkeep.invalid/empty:1" {
		return docker.Image{}, docker.ErrNotFound
	}
	return *h.image, nil
}

func (h *fakeHost) ImportEmptyImage(_ context.Context, repository, tag string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.note("import", repository+":"+tag); err != nil {
		return err
	}
	h.image = &docker.Image{}
	h.image.RootFS.Layers = []string{h.layer}
	return nil
}

func (h *fakeHost) Container(_ context.Context, ref string) (docker.Container, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.fail["inspect"]; err != nil {
		return docker.Container{}, err
	}
	if h.helper == nil || ref != h.helper.Name[1:] {
		return docker.Container{}, docker.ErrNotFound
	}
	return *h.helper, nil
}

func (h *fakeHost) CreateContainer(_ context.Context, name string, config docker.ContainerConfig) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.note("create", name); err != nil {
		return "", err
	}
	if h.helper != nil {
		return "", errors.New("docker POST: status 409")
	}
	h.helper = &docker.Container{ID: "h", Name: "/" + name}
	h.helper.Config.Labels = config.Labels
	h.created = append(h.created, config)
	h.users = append(h.users, docker.ContainerSummary{ID: "h", Names: []string{"/" + name}, State: "created", Labels: config.Labels})
	return "h", nil
}

func (h *fakeHost) RemoveContainer(_ context.Context, id string, volumes bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if volumes {
		return errors.New("the copy's container has no volume of its own")
	}
	if err := h.note("remove", id); err != nil {
		return err
	}
	h.helper = nil
	h.users = slices.DeleteFunc(h.users, func(user docker.ContainerSummary) bool { return user.ID == id })
	return nil
}

func (h *fakeHost) ContainersOfVolume(_ context.Context, volume string, stopped bool) ([]docker.ContainerSummary, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.note("list", ""); err != nil || volume != copiedVolume {
		return nil, err
	}
	return slices.DeleteFunc(slices.Clone(h.users), func(user docker.ContainerSummary) bool {
		return !stopped && user.State != "running" && user.State != "paused"
	}), nil
}

func (h *fakeHost) PauseContainer(ctx context.Context, id string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if h.state(id) == "running" {
		h.become(id, "paused")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return true, h.note("pause", id)
}

func (h *fakeHost) UnpauseContainer(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if h.state(id) == "paused" {
		h.become(id, "running")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.note("unpause", id)
}

func (h *fakeHost) ReadArchive(ctx context.Context, id, path string) (io.ReadCloser, error) {
	h.mu.Lock()
	err := h.note("read", id+" "+path)
	during := h.during
	h.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if during != nil {
		during()
	}
	parts := []io.Reader{contextReader{ctx}, bytes.NewReader(h.holds)}
	if h.reading != nil {
		parts = append(parts, iotest.ErrReader(h.reading))
	}
	return io.NopCloser(io.MultiReader(parts...)), nil
}

// contextReader ends with its context, or at once.
type contextReader struct{ ctx context.Context }

func (r contextReader) Read([]byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return 0, io.EOF
}

func (h *fakeHost) WriteArchive(_ context.Context, id, path string, archive io.Reader) error {
	h.mu.Lock()
	err := h.note("write", id+" "+path)
	h.mu.Unlock()
	if err != nil {
		return err
	}
	if h.takes > 0 {
		_, _ = io.CopyN(&h.wrote, archive, h.takes)
		return h.writing
	}
	if _, err := io.Copy(&h.wrote, archive); err != nil {
		return err
	}
	return h.writing
}

func volumeTarget() *agentv1.S3Target {
	return &agentv1.S3Target{
		EndpointHost: "s3.example.com", ObjectKey: "shipkeep/a.age", PartSizeBytes: 16 << 20,
		FirstLine: "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 volume " + dumpNonce,
	}
}

func volumeRequest(key string, action *agentv1.ActionRequest) *agentv1.ActionRequest {
	action.ActionId, action.IdempotencyKey, action.LeaseEpoch, action.DeadlineUnixMs = testID, key, 3, time.Now().Add(6*time.Hour).UnixMilli()
	return action
}

func backupVolumeRequest(key string, pause bool) *agentv1.ActionRequest {
	target := volumeTarget()
	target.Recipient = dumpRecipient
	return volumeRequest(key, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_BackupVolume{BackupVolume: &agentv1.BackupVolume{Volume: copiedVolume, S3Target: target, Pause: pause}}})
}

func restoreVolumeRequest(key string) *agentv1.ActionRequest {
	target := volumeTarget()
	target.Identity = restoreIdentity
	return volumeRequest(key, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreVolume{RestoreVolume: &agentv1.RestoreVolume{
		Volume: copiedVolume, S3Target: target, ExpectedSizeBytes: 4242, ExpectedSha256: strings.Repeat("ab", 32),
	}}})
}

func volumeDispatcher(store Executor, host VolumeEngine, archiver Archiver, locks *intentlock.Locks) *Dispatcher {
	return &Dispatcher{Journal: store, Epoch: func() uint64 { return 3 }, Handlers: DockerHandlers(newFakeEngine(), &countingConfirmer{}, nil, WithIntentLocks(locks), WithBackups(archiver), WithVolumes(host))}
}

func copyVolume(t *testing.T, host VolumeEngine, archiver Archiver, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
	t.Helper()
	locks := &intentlock.Locks{}
	out := &recorder{}
	volumeDispatcher(open(t), host, archiver, locks).Handle(context.Background(), req, out.send)
	if locks.Copying(volumeLock(copiedVolume)) || locks.Copying(writerName) {
		t.Error("something is still marked after the copy")
	}
	return out.last(t)
}

// left is what a copy must not leave: its container, or a paused one.
func (h *fakeHost) left(t *testing.T) {
	t.Helper()
	if h.helper != nil || slices.ContainsFunc(h.users, func(user docker.ContainerSummary) bool { return user.State == "paused" }) {
		t.Errorf("left %+v, %+v after %v", h.helper, h.users, h.events)
	}
}

// abandon leaves the container of a copy, as an agent that was killed does.
func (h *fakeHost) abandon(id string) {
	h.helper = &docker.Container{ID: id, Name: "/shipkeep-volume-copy"}
	h.helper.Config.Labels = map[string]string{"sk.helper": "volume-copy"}
}

// Docker's archive of the volume is sent, through a container that is never started, confined, and gone
// afterwards. The journal and the updates hold nothing of the backup's secret.
func TestBackupVolumeSendsTheVolume(t *testing.T) {
	dir := t.TempDir()
	store, err := journal.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	host, archiver, locks := newFakeHost("./app.db", "./d/", "./d/x", "./link>/etc/passwd"), &fakeArchiver{}, &intentlock.Locks{}
	archiver.inside = func() {
		if !locks.Copying(volumeLock(copiedVolume)) || locks.Copying(writerName) || host.state(writerID) != "running" {
			t.Error("the volume alone is marked while it is read, and what uses it goes on")
		}
	}
	d := volumeDispatcher(store, host, archiver, locks)
	var texts string
	for range 2 {
		out := &recorder{}
		d.Handle(context.Background(), backupVolumeRequest("backup:1", false), out.send)
		result := out.last(t).GetResult().GetTransfer()
		if !succeeded(out.last(t)) || result.GetSizeBytes() != uint64(archiver.archive.Len()) || result.GetSha256() != strings.Repeat("ab", 32) || result.GetParts() != 2 || result.GetDuration().AsDuration() != 3*time.Second { //nolint:gosec // a length
			t.Fatalf("update = %v", out.last(t))
		}
		for _, update := range out.updates {
			texts += update.String()
		}
	}
	if names := namesIn(t, archiver.archive.Bytes()); !slices.Equal(names, []string{"./", "./app.db", "./d/", "./d/x", "./link"}) || archiver.completed != 1 {
		t.Fatalf("archived %v, %d times", names, archiver.completed)
	}
	if events := host.seen(); !slices.Equal(events, []string{"import shipkeep.invalid/empty:1", "create shipkeep-volume-copy", "read h /volume/.", "remove h"}) {
		t.Fatalf("events = %v", events)
	}
	config := host.created[0]
	if config.Image != "shipkeep.invalid/empty:1" || config.HostConfig.NetworkMode != "none" || config.Labels[docker.ManagedLabel] != "" || config.Labels["sk.helper"] == "" || !slices.Equal(config.HostConfig.SecurityOpt, []string{"no-new-privileges:true"}) ||
		!slices.Equal(config.HostConfig.Mounts, []docker.Mount{{Type: "volume", Source: copiedVolume, Target: "/volume", ReadOnly: true}}) {
		t.Fatalf("the copy's container is %+v", config)
	}
	host.left(t)
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	journaled, err := os.ReadFile(filepath.Join(dir, "agent.sqlite"))
	if err != nil || !bytes.Contains(journaled, []byte("backup_volume")) {
		t.Fatalf("the journal: %v", err)
	}
	if strings.Contains(string(journaled)+texts, dumpNonce) {
		t.Error("the backup's secret is in the journal or in an update")
	}
}

func TestVolumeCopiesHaveTheirOwnLane(t *testing.T) {
	handlers := volumeDispatcher(nil, newFakeHost(), &fakeArchiver{}, nil).Handlers
	for kind, req := range map[string]*agentv1.ActionRequest{"backup_volume": backupVolumeRequest("plan:1", true), "restore_volume": restoreVolumeRequest("plan:2")} {
		plan, err := handlers[kind].Plan(req)
		if err != nil || plan.Lane != journal.CopyLane || len(plan.Steps) != 1 || plan.Steps[0].RetrySafe || plan.Steps[0].Interrupted != causeCopyInterrupted {
			t.Errorf("%s: %+v, %v", kind, plan, err)
		}
	}
	// Without a way to send them, or without volumes, the agent says that it does not support them.
	for _, handlers := range []map[string]Handler{DockerHandlers(newFakeEngine(), nil, nil, WithVolumes(newFakeHost())), DockerHandlers(newFakeEngine(), nil, nil, WithBackups(&fakeArchiver{}))} {
		if handlers["backup_volume"].Plan != nil || handlers["restore_volume"].Plan != nil {
			t.Error("a copy that cannot work is offered")
		}
	}
}

func TestBackupVolumeSaysWhyItFailed(t *testing.T) {
	status := errors.New("docker GET: status 500")
	for name, test := range map[string]struct {
		change func(*fakeHost)
		full   bool
		want   string
	}{
		"no such volume":            {change: func(h *fakeHost) { delete(h.volumes, copiedVolume) }, want: "the volume is not on the server any more"},
		"not Shipkeep's":            {change: func(h *fakeHost) { h.volumes[copiedVolume] = docker.Volume{Name: copiedVolume} }},
		"Docker does not answer":    {change: func(h *fakeHost) { h.fail["volume"] = status }},
		"a file went away":          {change: func(h *fakeHost) { h.holds = h.holds[:700] }, want: "the volume changed while it was backed up"},
		"a device":                  {change: func(h *fakeHost) { h.holds = tarOf("./", "!./null") }, want: "the volume holds something no backup keeps, such as a device"},
		"Docker stops halfway":      {change: func(h *fakeHost) { h.holds, h.reading = h.holds[:700], io.ErrUnexpectedEOF }},
		"Docker does not read it":   {change: func(h *fakeHost) { h.fail["read"] = status }},
		"no container for the copy": {change: func(h *fakeHost) { h.fail["create"] = status }},
		"no image for the copy":     {change: func(h *fakeHost) { h.fail["import"] = status }},
		"no image at all":           {change: func(h *fakeHost) { h.fail["image"] = status }},
		"an image that holds files": {change: func(h *fakeHost) { h.layer = "sha256:" + strings.Repeat("0", 64) }},
		"another's container":       {change: func(h *fakeHost) { h.helper = &docker.Container{ID: "x", Name: "/shipkeep-volume-copy"} }},
		"the storage is full":       {full: true, want: "no space in the bucket"},
	} {
		for _, pause := range []bool{false, true} {
			t.Run(name, func(t *testing.T) {
				host, archiver := newFakeHost("./app.db", "./d/", "./d/x"), &fakeArchiver{}
				host.fail = map[string]error{}
				if test.full {
					archiver.failAfter, archiver.failure = 100, transfer.ErrStorageFull
				}
				if test.change != nil {
					test.change(host)
				}
				foreign, want := host.helper, test.want
				if want == "" {
					want = errFailed
				}
				update := copyVolume(t, host, archiver, backupVolumeRequest("backup:fails", pause))
				if update.GetError() != want || archiver.completed != 0 {
					t.Fatalf("%v, completed %d times", update, archiver.completed)
				}
				if foreign != nil {
					if host.helper != foreign {
						t.Fatal("another's container was removed")
					}
					return
				}
				host.left(t)
			})
		}
	}
}

// With pause, what uses the volume is frozen while Docker reads it and not a moment longer, and no
// action or reconciliation disturbs it meanwhile.
func TestBackupVolumePausesWhatUsesIt(t *testing.T) {
	host, archiver, locks := newFakeHost("./app.db"), &fakeArchiver{}, &intentlock.Locks{}
	host.users = append(host.users,
		docker.ContainerSummary{ID: "t", Names: []string{"/sk-task"}, State: "running", Labels: map[string]string{docker.ManagedLabel: "true"}},
		docker.ContainerSummary{ID: "stopped", Names: []string{"/sk-old"}, State: "exited", Labels: map[string]string{docker.ManagedLabel: "true"}},
		docker.ContainerSummary{ID: "foreign", Names: []string{"/theirs"}, State: "running"})
	host.during = func() {
		if host.state(writerID) != "paused" || host.state("t") != "paused" || !locks.Copying(writerName) || !locks.Copying("sk-task") {
			t.Errorf("while Docker reads: %v", host.users)
		}
		if host.state("foreign") != "running" || locks.Copying("sk-old") {
			t.Error("a container that is not Shipkeep's, or that does not run, is paused")
		}
	}
	out := &recorder{}
	volumeDispatcher(open(t), host, archiver, locks).Handle(context.Background(), backupVolumeRequest("backup:pause", true), out.send)
	if !succeeded(out.last(t)) || archiver.completed != 1 || locks.Copying(writerName) {
		t.Fatal(out.last(t))
	}
	if events := host.seen(); !slices.Equal(events[2:], []string{"list", "pause w", "pause t", "read h /volume/.", "list", "unpause w", "unpause t", "remove h"}) {
		t.Fatalf("events = %v", events)
	}
	host.left(t)
}

func TestAPauseThatCannotHoldFailsTheBackup(t *testing.T) {
	status := errors.New("docker POST: status 500")
	for name, test := range map[string]struct {
		change func(*fakeHost)
		want   string
	}{
		"Docker lists nothing":         {func(h *fakeHost) { h.fail["list"] = status }, errFailed},
		"the second does not pause":    {func(h *fakeHost) { h.fail["pause t"] = status }, "the container could not be paused"},
		"somebody unpauses it":         {func(h *fakeHost) { h.during = func() { h.become(writerID, "running") } }, "the volume changed while it was backed up"},
		"another starts":               {func(h *fakeHost) { h.during = func() { h.become("late", "running") } }, "the volume changed while it was backed up"},
		"Docker cannot say it is done": {func(h *fakeHost) { h.during = func() { h.mu.Lock(); h.fail["list"] = status; h.mu.Unlock() } }, errFailed},
	} {
		t.Run(name, func(t *testing.T) {
			host, archiver := newFakeHost("./app.db"), &fakeArchiver{}
			managed := map[string]string{docker.ManagedLabel: "true"}
			host.fail = map[string]error{}
			host.users = append(host.users, docker.ContainerSummary{ID: "t", Names: []string{"/sk-task"}, State: "running", Labels: managed}, docker.ContainerSummary{ID: "late", Names: []string{"/sk-late"}, State: "exited", Labels: managed})
			test.change(host)
			if update := copyVolume(t, host, archiver, backupVolumeRequest("backup:moved", true)); update.GetError() != test.want || archiver.completed != 0 {
				t.Fatalf("%v, completed %d times", update, archiver.completed)
			}
			host.left(t)
		})
	}
	// One that another copy holds, such as a database, is not frozen under it.
	locks := &intentlock.Locks{}
	done, err := locks.Copy(t.Context(), writerName)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	host, out := newFakeHost("./app.db"), &recorder{}
	volumeDispatcher(open(t), host, &fakeArchiver{}, locks).Handle(context.Background(), backupVolumeRequest("backup:held", true), out.send)
	if out.last(t).GetError() != "a backup or a restore of it is running" || slices.Contains(host.seen(), "pause w") {
		t.Fatal(out.last(t))
	}
}

// blockedArchiver is a storage that takes nothing more, whatever happens to the source, until the
// action's own end, or until released is closed.
type blockedArchiver struct {
	fakeArchiver
	released chan struct{}
}

func (a *blockedArchiver) Upload(ctx context.Context, _ transfer.Job, source transfer.Source) (transfer.Result, error) {
	err := source(ctx, writerFunc(func(p []byte) (int, error) {
		select {
		case <-a.released:
			return len(p), nil
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}))
	return transfer.Result{}, err
}

type writerFunc func([]byte) (int, error)

func (w writerFunc) Write(p []byte) (int, error) { return w(p) }

// A storage that hangs does not keep an application frozen: its container runs again when the time is
// up, or as soon as the action is cancelled, not when the storage answers.
func TestAPauseEndsWithoutTheStorage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		host, archiver := newFakeHost("./app.db"), &blockedArchiver{released: make(chan struct{})}
		settings := &volumeSettings{engine: host, archiver: archiver, locks: &intentlock.Locks{}, pause: longestPause}
		run := func(ctx context.Context) <-chan error {
			plan, err := backupVolume(settings, backupVolumeRequest("backup:hangs", true))
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { _, err := plan.Steps[0].Apply(ctx); done <- err }()
			synctest.Wait()
			if host.state(writerID) != "paused" {
				t.Fatalf("not paused: %v", host.seen())
			}
			return done
		}
		done := run(t.Context())
		time.Sleep(longestPause - time.Second)
		synctest.Wait()
		if host.state(writerID) != "paused" {
			t.Fatal("unpaused before its time")
		}
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if host.state(writerID) != "running" || settings.locks.Copying(writerName) {
			t.Fatal("still paused after its time")
		}
		close(archiver.released)
		var caused causeError
		if err := <-done; !errors.As(err, &caused) || caused.cause != causePauseTooLong {
			t.Fatal(err)
		}

		archiver.released = make(chan struct{})
		ctx, cancel := context.WithCancel(t.Context())
		done = run(ctx)
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) || host.state(writerID) != "running" {
			t.Fatalf("%v, %s", err, host.state(writerID))
		}
		host.left(t)
	})
}

// A pause asked for once the copy is over is not made: nothing would end it.
func TestNothingIsPausedOnceItIsOver(t *testing.T) {
	host, locks := newFakeHost(), &intentlock.Locks{}
	frozen := &frozenContainers{engine: host, locks: locks}
	frozen.thaw(t.Context())
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := frozen.freeze(ctx, copiedVolume); !errors.Is(err, context.Canceled) || host.state(writerID) != "running" || locks.Copying(writerName) {
		t.Fatalf("%v, %v", err, host.seen())
	}
}

// An agent that was killed takes nothing up again. It removes the container it left, and says why.
func TestAVolumeCopyIsNotResumedAfterARestart(t *testing.T) {
	for kind, request := range map[string]func() *agentv1.ActionRequest{
		"backup":  func() *agentv1.ActionRequest { return backupVolumeRequest("copy:crash", false) },
		"restore": func() *agentv1.ActionRequest { return restoreVolumeRequest("copy:crash") },
	} {
		t.Run(kind, func(t *testing.T) {
			store := open(t)
			ctx, crash := context.WithCancel(context.Background())
			host := newFakeHost("./app.db")
			if kind == "restore" {
				host = newFakeHost()
				host.users = nil
			}
			host.during = crash
			library := &fakeLibrary{pieces: [][]byte{tarOf("./", "./x")}}
			volumeDispatcher(store, host, library, &intentlock.Locks{}).Handle(ctx, request(), (&recorder{}).send)
			host.during, host.events = nil, nil
			host.abandon("h")
			out := &recorder{}
			volumeDispatcher(store, host, library, &intentlock.Locks{}).Handle(context.Background(), request(), out.send)
			if update := out.last(t); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the agent stopped during the backup or the restore" || !slices.Equal(host.seen(), []string{"remove h"}) {
				t.Fatalf("%v after %v", update, host.seen())
			}
			host.left(t)
		})
	}
}

// A copy that finds the container of an earlier one, which nothing undid, removes it first.
func TestAVolumeCopyStartsFromNothing(t *testing.T) {
	host := newFakeHost("./app.db")
	host.abandon("old")
	if update := copyVolume(t, host, &fakeArchiver{}, backupVolumeRequest("backup:again", false)); !succeeded(update) || host.seen()[0] != "remove old" {
		t.Fatalf("%v after %v", update, host.seen())
	}
	host.abandon("old")
	host.fail = map[string]error{"remove": errors.New("docker DELETE: status 500")}
	if err := RemoveVolumeHelper(t.Context(), host); err == nil {
		t.Fatal("a container that stays is said to be gone")
	}
	host.fail["remove"] = docker.ErrNotFound
	if err := RemoveVolumeHelper(t.Context(), host); err != nil {
		t.Fatal(err)
	}
	// Docker that does not answer is asked again: the action has not ended.
	host.fail = map[string]error{"inspect": errors.New("docker GET: status 500")}
	if update := copyVolume(t, host, &fakeArchiver{}, backupVolumeRequest("backup:mute", false)); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATING {
		t.Fatal(update)
	}
}

// The backup is unpacked from the root of a container that mounts the volume alone, and Docker sees its
// end only once the archive proved to be whole.
func TestRestoreVolumeGivesDockerTheBackup(t *testing.T) {
	archive := tarOf("./", "./app.db", "./d/", "./d/up>../../../x")
	host, locks := newFakeHost(), &intentlock.Locks{}
	host.users = nil
	library := &fakeLibrary{pieces: slices.Collect(slices.Chunk(archive, 100))}
	library.inside = func() {
		if !locks.Copying(volumeLock(copiedVolume)) {
			t.Error("the volume is not marked while it is restored")
		}
	}
	d := volumeDispatcher(open(t), host, library, locks)
	for range 2 {
		out := &recorder{}
		d.Handle(context.Background(), restoreVolumeRequest("restore:1"), out.send)
		if result := out.last(t).GetResult().GetTransfer(); !succeeded(out.last(t)) || result.GetSizeBytes() != 4242 || result.GetSha256() != strings.Repeat("ab", 32) {
			t.Fatal(out.last(t))
		}
	}
	if names := namesIn(t, host.wrote.Bytes()); !slices.Equal(names, []string{"volume/", "volume/app.db", "volume/d/", "volume/d/up"}) || len(library.asked) != 1 {
		t.Fatalf("wrote %v in %d restores", names, len(library.asked))
	}
	if events := host.seen(); !slices.Equal(events[1:], []string{"create shipkeep-volume-copy", "list", "read h /volume/.", "write h /", "remove h"}) || host.created[0].HostConfig.Mounts[0].ReadOnly {
		t.Fatalf("events = %v", events)
	}
	host.left(t)
}

func TestRestoreVolumeNeverWritesOverAnything(t *testing.T) {
	for name, test := range map[string]struct {
		change func(*fakeHost)
		want   string
	}{
		"a file":                  {func(h *fakeHost) { h.holds = tarOf("./", "./app.db") }, "the volume already holds something"},
		"an empty directory":      {func(h *fakeHost) { h.holds = tarOf("./", "./d/") }, "the volume already holds something"},
		"used by a container":     {func(h *fakeHost) { h.users = newFakeHost().users }, "a container on the server still uses the volume"},
		"used by a stopped one":   {func(h *fakeHost) { h.users = newFakeHost().users; h.users[0].State = "exited" }, "a container on the server still uses the volume"},
		"used by another's":       {func(h *fakeHost) { h.users = []docker.ContainerSummary{{ID: "x", State: "running"}} }, "a container on the server still uses the volume"},
		"no such volume":          {func(h *fakeHost) { delete(h.volumes, copiedVolume) }, "the volume is not on the server any more"},
		"not Shipkeep's":          {func(h *fakeHost) { h.volumes[copiedVolume] = docker.Volume{Name: copiedVolume} }, errFailed},
		"nobody knows who":        {func(h *fakeHost) { h.fail["list"] = errors.New("status 500") }, errFailed},
		"nobody knows what":       {func(h *fakeHost) { h.fail["read"] = errors.New("status 500") }, errFailed},
		"its archive has no root": {func(h *fakeHost) { h.holds = tarOf("./app.db") }, errFailed},
	} {
		t.Run(name, func(t *testing.T) {
			host, library := newFakeHost(), &fakeLibrary{pieces: [][]byte{tarOf("./", "./x")}}
			host.users, host.fail = nil, map[string]error{}
			test.change(host)
			// A token changes nothing: the agent never overwrites.
			req := restoreVolumeRequest("restore:full")
			req.GetRestoreVolume().ConfirmationToken = wellformed
			if update := copyVolume(t, host, library, req); update.GetError() != test.want || len(library.asked) != 0 || host.wrote.Len() != 0 {
				t.Fatalf("%v, %d restores", update, len(library.asked))
			}
			host.left(t)
		})
	}
	locks := &intentlock.Locks{}
	done, err := locks.Copy(t.Context(), volumeLock(copiedVolume))
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	for _, req := range []*agentv1.ActionRequest{restoreVolumeRequest("restore:twice"), backupVolumeRequest("backup:twice", false)} {
		out := &recorder{}
		volumeDispatcher(open(t), newFakeHost(), &fakeLibrary{}, locks).Handle(context.Background(), req, out.send)
		if update := out.last(t); update.GetError() != "a backup or a restore of it is running" {
			t.Fatal(update)
		}
	}
}

func TestRestoreVolumeSaysWhyItFailed(t *testing.T) {
	whole := tarOf("./", "./app.db", "./"+strings.Repeat("x", 200))
	for name, test := range map[string]struct {
		pieces  [][]byte
		failure error
		waits   bool
		change  func(*fakeHost)
		want    string
	}{
		"a path that leaves the volume": {pieces: [][]byte{tarOf("./", "../../etc/cron.d/x")}, want: "the backup holds something no volume may"},
		"a file through a link":         {pieces: [][]byte{tarOf("./", "./a>/etc", "./a/passwd")}, want: "the backup holds something no volume may"},
		"a device":                      {pieces: [][]byte{tarOf("./", "!./sda")}, want: "the backup holds something no volume may"},
		"no tar":                        {pieces: [][]byte{bytes.Repeat([]byte("x"), 2048)}, want: "the backup holds something no volume may"},
		"the archive is damaged":        {pieces: [][]byte{whole[:1600]}, failure: transfer.ErrArchiveDamaged, want: "the archive is cut short, or was changed"},
		"damaged at its very end":       {pieces: [][]byte{whole}, failure: transfer.ErrArchiveDamaged, want: "the archive is cut short, or was changed"},
		"the disk is full":              {pieces: [][]byte{whole[:1600]}, waits: true, change: func(h *fakeHost) { h.takes, h.writing = 600, docker.DiskFullError{} }, want: "no space left on the server"},
		"full at the end":               {pieces: [][]byte{whole}, change: func(h *fakeHost) { h.writing = docker.DiskFullError{} }, want: "no space left on the server"},
		"Docker fails":                  {pieces: [][]byte{whole[:1600]}, waits: true, change: func(h *fakeHost) { h.takes, h.writing = 600, errors.New("status 500") }},
		"Docker fails at the end":       {pieces: [][]byte{whole}, change: func(h *fakeHost) { h.writing = errors.New("status 500") }},
		"Docker ends before the end":    {pieces: [][]byte{whole}, change: func(h *fakeHost) { h.takes = 600 }},
	} {
		t.Run(name, func(t *testing.T) {
			host, library := newFakeHost(), &fakeLibrary{pieces: test.pieces, failure: test.failure, waits: test.waits}
			host.users = nil
			if test.change != nil {
				test.change(host)
			}
			want := test.want
			if want == "" {
				want = errFailed
			}
			if update := copyVolume(t, host, library, restoreVolumeRequest("restore:fails")); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != want {
				t.Fatal(update)
			}
			if test.change == nil && bytes.HasSuffix(host.wrote.Bytes(), make([]byte, 1024)) {
				t.Fatal("Docker saw the end of an archive that is worth nothing")
			}
			host.left(t)
		})
	}
}

func TestVolumeCopiesRefuseMaliciousInput(t *testing.T) {
	names := map[string]string{
		"no volume": "", "a path": "/etc", "a host's directory": "/var/lib/docker/volumes/sk-a/_data", "a parent": "../sk-a", "another's": "postgres_data", "an option": "--volume", "a shell's substitution": "sk-$(id)",
		"a line break": "sk-a\n", "a NUL": "sk-a\x00", "a mount option": "sk-a:/etc:ro", "a query": "sk-a?force=1", "a look-alike": "sk-\u0430", "a megabyte": "sk-" + strings.Repeat("a", 1<<20),
	}
	targets := map[string]func(*agentv1.S3Target){
		"a database's line":   func(s *agentv1.S3Target) { s.FirstLine = strings.Replace(s.FirstLine, "volume", "postgresql-18", 1) },
		"two lines":           func(s *agentv1.S3Target) { s.FirstLine += "\nx" },
		"a URL as the host":   func(s *agentv1.S3Target) { s.EndpointHost = "https://attacker.example.com/" },
		"a key that climbs":   func(s *agentv1.S3Target) { s.ObjectKey = "../../etc/passwd" },
		"an X25519 recipient": func(s *agentv1.S3Target) { s.Recipient = "age1" + strings.Repeat("q", 58) },
		"an X25519 identity":  func(s *agentv1.S3Target) { s.Identity = "AGE-SECRET-KEY-1" + strings.Repeat("Q", 58) },
		"parts of nothing":    func(s *agentv1.S3Target) { s.PartSizeBytes = 0 },
	}
	check := func(name string, change func(backup *agentv1.BackupVolume, restore *agentv1.RestoreVolume)) {
		for _, req := range []*agentv1.ActionRequest{backupVolumeRequest("copy:bad", true), restoreVolumeRequest("copy:bad")} {
			change(req.GetBackupVolume(), req.GetRestoreVolume())
			host := newFakeHost()
			if update := copyVolume(t, host, &fakeLibrary{}, req); update.GetError() != errInvalid || len(host.events) != 0 {
				t.Errorf("%s: %v after %v", name, update, host.events)
			}
		}
	}
	for name, volume := range names {
		check(name, func(backup *agentv1.BackupVolume, restore *agentv1.RestoreVolume) {
			if backup != nil {
				backup.Volume = volume
			} else {
				restore.Volume = volume
			}
		})
	}
	for name, change := range targets {
		check(name, func(backup *agentv1.BackupVolume, restore *agentv1.RestoreVolume) {
			if backup != nil {
				change(backup.S3Target)
			} else {
				change(restore.S3Target)
			}
		})
	}
	check("no target", func(backup *agentv1.BackupVolume, restore *agentv1.RestoreVolume) {
		if backup != nil {
			backup.S3Target = nil
		} else {
			restore.S3Target = nil
		}
	})
	for name, change := range map[string]func(*agentv1.RestoreVolume){
		"no size":         func(r *agentv1.RestoreVolume) { r.ExpectedSizeBytes = 0 },
		"a size too big":  func(r *agentv1.RestoreVolume) { r.ExpectedSizeBytes = 1 << 62 },
		"no sum":          func(r *agentv1.RestoreVolume) { r.ExpectedSha256 = "" },
		"a sum too short": func(r *agentv1.RestoreVolume) { r.ExpectedSha256 = "ab" },
	} {
		req, host := restoreVolumeRequest("copy:bad"), newFakeHost()
		change(req.GetRestoreVolume())
		if update := copyVolume(t, host, &fakeLibrary{}, req); update.GetError() != errInvalid || len(host.events) != 0 {
			t.Errorf("%s: %v", name, update)
		}
	}
	for _, req := range []*agentv1.ActionRequest{{Action: &agentv1.ActionRequest_BackupVolume{}}, {Action: &agentv1.ActionRequest_RestoreVolume{}}} {
		if update := copyVolume(t, newFakeHost(), &fakeLibrary{}, volumeRequest("copy:empty", req)); update.GetError() != errInvalid {
			t.Errorf("an empty action: %v", update)
		}
	}
}
