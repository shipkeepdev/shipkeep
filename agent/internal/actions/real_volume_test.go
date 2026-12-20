//go:build integration

package actions

// BackupVolume and RestoreVolume against a real Docker and a real S3-compatible storage (ADR 0038, #230):
// what a volume held comes back on another one as it was, nothing else ever does, and a container that
// was paused runs again, even when the agent is killed. Run with the other real Docker tests; s3test says
// what names the storage.

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/reconcile"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	itFrom, itInto   = "sk-it-vol-from", "sk-it-vol-into"
	itWriter, itUser = "sk-it-vol-writer", "sk-it-vol-user"
)

// volumeContent is what an application may leave in a volume, made by programs inside a container: owners,
// modes, times, hard links, links that leave it, names that are no text.
const volumeContent = `set -e; cd /data
head -c 41000000 /dev/urandom > random; mkdir -p d/empty d/e .hidden; echo hello > d/f; ln d/f d/hard; ln d/f zz-hard
ln -s /etc/passwd absolute; ln -s ../../../../x d/up; ln -s d/e to-e; ln -s nowhere broken; ln to-e hard-to-link || true
chown 70:71 d/f; chmod 4755 d/f; chown -h 5:6 broken; chown 4000000000:4294967294 d/e; chmod 1777 d; chmod 000 d/empty; mkfifo -m 600 pipe
touch "$(printf 'no text \377\376')" "$(printf 'two\nlines')" "./-rf" ".wh.gone" "d.x"; truncate -s 3000000 hole; : > nothing
long=$(head -c 250 /dev/zero | tr '\0' n); mkdir -p "$long/$long"; echo long > "$long/$long/$long"
touch -d '2001-02-03 04:05:06' d/f d/e d/empty; chown 33:34 .; chmod 2770 .; touch -d '1970-01-02 00:00:00' .`

// volumeFacts is what Linux says of each file of a volume.
const volumeFacts = `cd /data; find . -print0 | sort -z | xargs -0 stat -c '%n|%f|%u|%g|%Y|%h|%s|%N'; find . -type f -print0 | sort -z | xargs -0 sha256sum`

type volumeBench struct {
	*realAgent
	control  *s3test.ControlPlane
	archiver *copier
	identity *age.HybridIdentity
	locks    *intentlock.Locks
	logs     *bytes.Buffer
}

func newVolumeBench(t *testing.T, key string) *volumeBench {
	t.Helper()
	b := &volumeBench{control: s3test.New(t, "shipkeep/"+key+".age"), locks: &intentlock.Locks{}, logs: &bytes.Buffer{}}
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	said := io.MultiWriter(b.logs, os.Stderr)
	b.identity = identity
	b.archiver = &copier{control: b.control, logs: said, midway: &midway{Client: transfer.New(b.control, slog.New(slog.NewTextHandler(said, nil)), netip.MustParsePrefix("127.0.0.0/8"))}}
	probe := newRealAgent(t, nil)
	handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithBackups(b.archiver), WithVolumes(probe.engine), WithIntentLocks(b.locks))
	extra := map[string]Handler{}
	for _, kind := range []string{"backup_volume", "restore_volume", "stop_container", "remove_volume"} {
		extra[kind] = handlers[kind]
	}
	b.realAgent = newRealAgent(t, extra)
	b.forget([]string{itWriter, itUser, helperName}, []string{itFrom, itInto})
	b.must("pull", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: busyboxImage}}}, 5*time.Minute)
	b.ensure(itFrom)
	b.ensure(itInto)
	return b
}

func (b *volumeBench) ensure(name string) {
	b.t.Helper()
	b.must("ensure volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: name}}}, time.Minute)
}

// uses starts a managed container that mounts volume, and is not confined as an application is: its
// programs make files of any owner.
func (b *volumeBench) uses(name, volume string) string {
	b.t.Helper()
	id, err := b.engine.CreateContainer(b.t.Context(), name, docker.ContainerConfig{
		Image: busyboxImage, Cmd: []string{"sh", "-c", "while :; do date +%s%N >> /tmp/alive; sleep 0.1; done"}, Labels: map[string]string{docker.ManagedLabel: "true"},
		HostConfig: docker.HostConfig{NetworkMode: "none", PidsLimit: 100, RestartPolicy: docker.RestartPolicy{Name: "no"}, Mounts: []docker.Mount{{Type: "volume", Source: volume, Target: "/data"}}},
	})
	if err != nil {
		b.t.Fatal(err)
	}
	if err := b.engine.StartContainer(b.t.Context(), id); err != nil {
		b.t.Fatal(err)
	}
	return id
}

func (b *volumeBench) inside(id, script string) string {
	b.t.Helper()
	instance, err := b.engine.CreateExec(b.t.Context(), id, docker.ExecConfig{Argv: []string{"sh", "-c", script}})
	if err != nil {
		b.t.Fatal(err)
	}
	attached, err := b.engine.StartExec(b.t.Context(), instance)
	if err != nil {
		b.t.Fatal(err)
	}
	defer attached.Close() //nolint:errcheck // test session
	var said bytes.Buffer
	for {
		_, data, err := attached.Next(32 << 10)
		if errors.Is(err, io.EOF) {
			return said.String()
		}
		if err != nil {
			b.t.Fatal(err)
		}
		said.Write(data)
	}
}

func (b *volumeBench) line() string {
	return "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 volume " + dumpNonce
}

func (b *volumeBench) backup(pause bool) *agentv1.ActionUpdate {
	b.t.Helper()
	b.control.Start()
	return b.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_BackupVolume{BackupVolume: &agentv1.BackupVolume{
		Volume: itFrom, Pause: pause, S3Target: &agentv1.S3Target{EndpointHost: b.control.Host(), ObjectKey: b.control.Key, Recipient: b.identity.Recipient().String(), PartSizeBytes: 16 << 20, FirstLine: b.line()},
	}}}, 5*time.Minute)
}

// stored restores what the bucket holds now, as if its size and SHA-256 had been recorded.
func (b *volumeBench) stored(volume string) *agentv1.ActionUpdate {
	b.t.Helper()
	archive := b.control.Get()
	sum := sha256.Sum256(archive)
	b.archiver.size = int64(len(archive))
	return b.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreVolume{RestoreVolume: &agentv1.RestoreVolume{
		Volume: volume, ExpectedSizeBytes: uint64(len(archive)), ExpectedSha256: hex.EncodeToString(sum[:]), ConfirmationToken: wellformed,
		S3Target: &agentv1.S3Target{EndpointHost: b.control.Host(), ObjectKey: b.control.Key, Identity: b.identity.String(), PartSizeBytes: 16 << 20, FirstLine: b.line()},
	}}}, 5*time.Minute)
}

func (b *volumeBench) state(id string) string {
	b.t.Helper()
	container, err := b.engine.Container(b.t.Context(), id)
	if err != nil {
		b.t.Fatal(err)
	}
	return container.State.Status
}

// gone fails the test when the copy's container is left.
func (b *volumeBench) gone(after string) {
	b.t.Helper()
	if _, err := b.engine.Container(b.t.Context(), helperName); !errors.Is(err, docker.ErrNotFound) {
		b.t.Errorf("%s: the copy's container is still there: %v", after, err)
	}
}

// fresh empties the volume of a restore that failed.
func (b *volumeBench) fresh(volume string) {
	b.t.Helper()
	if err := b.engine.RemoveVolume(b.t.Context(), volume); err != nil {
		b.t.Fatal(err)
	}
	b.ensure(volume)
}

func TestRealVolumeComesBackAsItWas(t *testing.T) {
	b := newVolumeBench(t, "it-volume")
	writer := b.uses(itWriter, itFrom)
	if said := b.inside(writer, volumeContent); said != "" {
		t.Fatalf("the volume to back up: %s", said)
	}
	// A program with a capability, which no program of this image can give.
	var program bytes.Buffer
	archive := tar.NewWriter(&program)
	capability := "\x01\x00\x00\x02\x00\x04\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
	if err := archive.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "data/ping", Mode: 0o755, Size: 4, PAXRecords: map[string]string{"SCHILY.xattr.security.capability": capability}, Format: tar.FormatPAX}); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(archive, "ping")
	_ = archive.Close()
	if err := b.engine.WriteArchive(t.Context(), writer, "/", &program); err != nil {
		t.Fatal(err)
	}
	want := b.inside(writer, volumeFacts)
	if !strings.Contains(want, "4000000000|4294967294") || !strings.Contains(want, "|89ed|70|71|981173106|3|") || !strings.Contains(want, ".|45f8|33|34|") {
		t.Fatalf("the volume holds\n%s", want)
	}

	// The application runs meanwhile, and its volume is in use: neither keeps it from being copied.
	update := b.backup(false)
	result := update.GetResult().GetTransfer()
	if !succeeded(update) || result.GetParts() < 3 {
		t.Fatalf("%v\n%s", update, b.explain())
	}
	b.control.Complete(result.GetParts(), int64(result.GetSizeBytes())) //nolint:gosec // an archive's size
	b.gone("the backup")
	good := b.control.Get()
	if bytes.Contains(good, []byte("hello")) || bytes.Contains(good, []byte("ustar")) || strings.Contains(b.logs.String(), dumpNonce) {
		t.Fatal("the archive, or the log, can be read")
	}
	for name, plain := range map[string][]byte{"cut": good[:len(good)-1], "half of it": good[:len(good)/2], "changed": append(bytes.Clone(good[:len(good)-3]), good[len(good)-3]^1, good[len(good)-2], good[len(good)-1])} {
		b.control.Put(plain)
		if update := b.stored(itInto); update.GetError() != "the archive is cut short, or was changed" {
			t.Errorf("%s: %v", name, update)
		}
		b.gone(name)
		b.fresh(itInto)
	}

	b.control.Put(good)
	if update := b.stored(itInto); !succeeded(update) {
		t.Fatalf("%v\n%s", update, b.explain())
	}
	b.gone("the restore")
	user := b.uses(itUser, itInto)
	if got := b.inside(user, volumeFacts); got != want {
		t.Fatalf("restored\n%s\nfrom\n%s", got, want)
	}
	attributes := func(id string) string {
		files, err := b.engine.ReadArchive(t.Context(), id, "/data/ping")
		if err != nil {
			t.Fatal(err)
		}
		defer files.Close() //nolint:errcheck // read-only body
		header, err := tar.NewReader(files).Next()
		if err != nil {
			t.Fatal(err)
		}
		return header.PAXRecords["SCHILY.xattr.security.capability"]
	}
	if attributes(writer) != capability || attributes(user) != capability {
		t.Fatalf("the program's capability: %q, then %q", attributes(writer), attributes(user))
	}

	// Over what is there now, never: while something uses it, nor once nothing does.
	if update := b.stored(itInto); update.GetError() != "a container on the server still uses the volume" {
		t.Fatal(update)
	}
	if err := b.engine.RemoveContainer(t.Context(), user, false); err != nil {
		t.Fatal(err)
	}
	if update := b.stored(itInto); update.GetError() != "the volume already holds something" {
		t.Fatal(update)
	}
	user = b.uses(itUser, itInto)
	if got := b.inside(user, volumeFacts); got != want {
		t.Fatal("a restore that was refused changed the volume")
	}
}

// The worst case, an archive made by someone who knows the backup's secret. Nothing of it leaves the
// volume, and what is refused is refused before Docker sees it.
func TestRealVolumeRefusesAHostileArchive(t *testing.T) {
	b := newVolumeBench(t, "it-hostile")
	for name, entries := range map[string][]string{
		"a path that leaves":    {"./", "../../../tmp/sk-it-pwned"},
		"an absolute path":      {"./", "/tmp/sk-it-pwned"},
		"a file through a link": {"./", "./a>/tmp", "./a/sk-it-pwned"},
		"a device":              {"./", "!./sda"},
		"the root as a link":    {"./>/tmp", "./sk-it-pwned"},
		"a name twice":          {"./", "./a", "./a"},
	} {
		b.control.Put(sealArchive(t, b.identity.Recipient(), append([]byte(b.line()+"\n"), tarOf(entries...)...)))
		if update := b.stored(itInto); update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED || update.GetError() != "the backup holds something no volume may" {
			t.Errorf("%s: %v", name, update)
		}
		b.gone(name)
		user := b.uses(itUser, itInto)
		if found := b.inside(user, "ls -a /data/ | tr '\\n' ' '; ls /tmp | grep pwned"); strings.Contains(found, "pwned") || strings.Contains(found, "sda") {
			t.Errorf("%s: the volume holds %s", name, found)
		}
		if err := b.engine.RemoveContainer(t.Context(), user, false); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat("/tmp/sk-it-pwned"); err == nil {
			t.Fatalf("%s: a file was written outside", name)
		}
		b.fresh(itInto)
	}

	// A volume with no room for it: the cause is said, and the volume is not taken for a restored one.
	const small = "sk-it-vol-small"
	b.forget(nil, []string{small})
	_ = b.engine.RemoveVolume(t.Context(), small)
	options := `{"Name":"` + small + `","Driver":"local","DriverOpts":{"type":"tmpfs","device":"tmpfs","o":"size=1m"},"Labels":{"sk.managed":"true"}}`
	if err := b.dockerPost(t.Context(), "/volumes/create", options); err != nil {
		t.Fatal(err)
	}
	b.control.Put(sealArchive(t, b.identity.Recipient(), append([]byte(b.line()+"\n"), bigTar(5<<20)...)))
	if update := b.stored(small); update.GetError() != "no space left on the server" {
		t.Fatal(update)
	}
	b.gone("a full volume")
}

func bigTar(size int) []byte {
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	_ = w.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: "./", Mode: 0o755})
	_ = w.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "./big", Mode: 0o644, Size: int64(size)})
	_, _ = w.Write(bytes.Repeat([]byte{1}, size))
	_ = w.Close()
	return out.Bytes()
}

func (a *realAgent) dockerPost(ctx context.Context, path, body string) error {
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", a.socket)
	}}}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://docker"+path, strings.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if response.StatusCode >= http.StatusBadRequest {
		return fmt.Errorf("docker answered %d", response.StatusCode)
	}
	return nil
}

// With pause, the files stand still while they are read. The container runs again after the backup, after
// one that fails, and when the agent is killed in the middle.
func TestRealVolumeIsPausedAndRunsAgain(t *testing.T) {
	b := newVolumeBench(t, "it-pause")
	writer := b.uses(itWriter, itFrom)
	b.inside(writer, "head -c 20000000 /dev/urandom > /data/random")
	// It writes without end: only a frozen container leaves both files the same.
	b.inside(writer, "(i=0; while :; do i=$((i+1)); echo $i > /data/a; echo $i > /data/b; done) > /dev/null 2>&1 &")
	alive := func() {
		t.Helper()
		if state := b.state(writer); state != "running" {
			t.Fatalf("the container is %s", state)
		}
		before := b.inside(writer, "wc -l < /tmp/alive")
		time.Sleep(500 * time.Millisecond)
		if after := b.inside(writer, "wc -l < /tmp/alive"); after == before {
			t.Fatal("the container runs, and does nothing")
		}
	}
	seen := 0
	b.archiver.midway.during = func() {
		seen++
		if state := b.state(writer); state != "paused" {
			t.Errorf("while it is read, the container is %s", state)
		}
		// Neither the server's other actions nor the reconciler disturb it.
		if update := b.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_StopContainer{StopContainer: &agentv1.StopContainer{ContainerId: itWriter}}}, time.Minute); update.GetError() != "a backup or a restore of it is running" {
			t.Errorf("stopped meanwhile: %v", update)
		}
		if err := b.reconcile(b.locks).Pass(t.Context()); err != nil || b.state(writer) != "paused" {
			t.Errorf("reconciled meanwhile: %v, %s", err, b.state(writer))
		}
	}
	update := b.backup(true)
	result := update.GetResult().GetTransfer()
	if !succeeded(update) || seen != 1 {
		t.Fatalf("%v, seen %d times\n%s", update, seen, b.explain())
	}
	alive()
	b.control.Complete(result.GetParts(), int64(result.GetSizeBytes())) //nolint:gosec // an archive's size
	if update := b.stored(itInto); !succeeded(update) {
		t.Fatal(update)
	}
	user := b.uses(itUser, itInto)
	// The first file is at the same step as the second or one ahead, and either may be caught empty,
	// between its truncation and its write.
	var first, second int
	found := b.inside(user, "echo \"$(cat /data/a)|$(cat /data/b)|\"")
	steps := strings.Split(found, "|")
	_, _ = fmt.Sscan(steps[0], &first)
	_, _ = fmt.Sscan(steps[1], &second)
	if len(steps) != 3 || first == 0 && second == 0 || first != 0 && second != 0 && first != second && first != second+1 {
		t.Fatalf("the files moved while they were read: %q", found)
	}

	// Somebody unpauses it in the middle: the backup is not what it says, and fails.
	b.archiver.midway.during = func() {
		if err := b.engine.UnpauseContainer(t.Context(), writer); err != nil {
			t.Error(err)
		}
	}
	if update := b.backup(true); update.GetError() != "the volume changed while it was backed up" {
		t.Fatal(update)
	}
	alive()

	// The agent is killed: another process, which no signal warned.
	state := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	agent := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRealAgentThatIsKilled$", "-test.v") //nolint:gosec // this very program
	agent.Env = append(os.Environ(), "SHIPKEEP_IT_KILLED="+state)
	agent.Stdout, agent.Stderr = os.Stderr, os.Stderr
	if err := agent.Start(); err != nil {
		t.Fatal(err)
	}
	for b.state(writer) != "paused" {
		if ctx.Err() != nil {
			t.Fatal("the other agent paused nothing")
		}
		time.Sleep(100 * time.Millisecond)
	}
	time.Sleep(time.Second)
	if err := agent.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = agent.Wait()
	if b.state(writer) != "paused" {
		t.Fatal("nothing to mend")
	}
	// What an agent does when it starts, without a control plane.
	if err := RemoveVolumeHelper(t.Context(), b.engine); err != nil {
		t.Fatal(err)
	}
	if err := b.reconcile(&intentlock.Locks{}).Pass(t.Context()); err != nil {
		t.Fatal(err)
	}
	alive()
	b.gone("the agent was killed")
	// The control plane sends the action again: it is not taken up, and says why.
	store, err := journal.Open(t.Context(), state)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck // test cleanup
	out := &recorder{}
	killedAgent(store, b.engine).Handle(t.Context(), killedBackup(), out.send)
	if update := out.last(t); update.GetError() != "the agent stopped during the backup or the restore" {
		t.Fatal(update)
	}
	alive()
}

func (b *volumeBench) reconcile(locks *intentlock.Locks) reconcile.Reconciler {
	return reconcile.Reconciler{Engine: b.engine, State: b.store, Locks: locks, Logger: slog.New(slog.DiscardHandler)}
}

func killedAgent(store *journal.Store, engine *docker.Client) *Dispatcher {
	return volumeDispatcher(store, engine, &blockedArchiver{}, &intentlock.Locks{})
}

func killedBackup() *agentv1.ActionRequest {
	req := backupVolumeRequest("it:killed", true)
	req.GetBackupVolume().Volume = itFrom
	return req
}

// TestRealAgentThatIsKilled is the other process of TestRealVolumeIsPausedAndRunsAgain: an agent whose
// storage takes nothing, in the middle of a backup with pause.
func TestRealAgentThatIsKilled(t *testing.T) {
	state := os.Getenv("SHIPKEEP_IT_KILLED")
	if state == "" {
		t.Skip("another test runs it")
	}
	store, err := journal.Open(t.Context(), state)
	if err != nil {
		t.Fatal(err)
	}
	socket := os.Getenv("SHIPKEEP_IT_DOCKER")
	if socket == "" {
		socket = "/var/run/docker.sock"
	}
	engine, err := docker.New("unix://" + socket)
	if err != nil {
		t.Fatal(err)
	}
	killedAgent(store, engine).Handle(context.Background(), killedBackup(), (&recorder{}).send)
	t.Error("the backup ended")
}

// A device in a volume fails its backup: a restore could not bring it back.
func TestRealVolumeWithADeviceIsNotBackedUp(t *testing.T) {
	b := newVolumeBench(t, "it-device")
	writer := b.uses(itWriter, itFrom)
	b.inside(writer, "mknod /data/null c 1 3; (nc -lk -p 1 -e true &) ; echo x > /data/x")
	if update := b.backup(false); update.GetError() != "the volume holds something no backup keeps, such as a device" {
		t.Fatal(update)
	}
	b.gone("a device")
	b.inside(writer, "rm /data/null")
	if update := b.backup(false); !succeeded(update) {
		t.Fatal(update)
	}
	// The image of the copy's container is one, and stays.
	var images []struct{ RepoTags []string }
	if err := b.dockerCall(t.Context(), http.MethodGet, "/images/json?"+url.Values{"filters": {`{"reference":["` + emptyRepository + `"]}`}}.Encode(), &images); err != nil || len(images) != 1 || !slices.Contains(images[0].RepoTags, emptyRepository+":"+emptyTag) {
		t.Fatalf("%v, %v", images, err)
	}
}
