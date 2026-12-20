package actions

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/volumetar"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const (
	// causeVolumeChanged: Docker could not read a file to its end, or a container wrote to a volume
	// that had to be still. The same backup may well succeed later.
	causeVolumeChanged = "volume_changed"
	// causeVolumeUnsupported: a device, or something else that no restore would write.
	causeVolumeUnsupported = "volume_unsupported"
	causeVolumeNotEmpty    = "volume_not_empty"
	causeArchiveUnsafe     = "archive_unsafe"
	causePauseFailed       = "pause_failed"
	causePauseTooLong      = "pause_too_long"

	// The image of the container through which Docker reads and writes a volume: one layer, which holds
	// nothing. Its name is on a domain that never exists (RFC 6761), so no registry ever served it.
	emptyRepository = "shipkeep.invalid/empty"
	emptyTag        = "1"
	// emptyLayer is the SHA-256 of a tar without an entry.
	emptyLayer = "sha256:5f70bf18a086007016e948b04aed3b82103a36bea41755b6cddfaf10ace3c6ef"

	// helperName is no name an action can ask for, and there is one such container at a time, as there
	// is one copy (journal.CopyLane).
	helperName  = "shipkeep-volume-copy"
	helperLabel = "sk.helper"
	volumeMount = "volume"

	// longestPause is how long a container may stay frozen: past that, a backup is an outage.
	longestPause = 15 * time.Minute
	// settleTimeout bounds what is put back once a copy ended, even when its own time is over.
	settleTimeout = 30 * time.Second
)

// VolumeEngine is the part of the Docker client that reads and writes a volume.
type VolumeEngine interface {
	Volume(ctx context.Context, name string) (docker.Volume, error)
	Image(ctx context.Context, ref string) (docker.Image, error)
	ImportEmptyImage(ctx context.Context, repository, tag string) error
	Container(ctx context.Context, ref string) (docker.Container, error)
	CreateContainer(ctx context.Context, name string, config docker.ContainerConfig) (string, error)
	RemoveContainer(ctx context.Context, id string, volumes bool) error
	ContainersOfVolume(ctx context.Context, volume string, stopped bool) ([]docker.ContainerSummary, error)
	PauseContainer(ctx context.Context, id string) (bool, error)
	UnpauseContainer(ctx context.Context, id string) error
	ReadArchive(ctx context.Context, id, path string) (io.ReadCloser, error)
	WriteArchive(ctx context.Context, id, path string, archive io.Reader) error
}

// WithVolumes lets the agent back volumes up and restore them, once it also has WithBackups (ADR 0038,
// sections 6 and 7).
func WithVolumes(engine VolumeEngine) Option {
	return func(o *handlerOptions) { o.volumes = engine }
}

type volumeSettings struct {
	engine   VolumeEngine
	archiver Archiver
	locks    *intentlock.Locks
	// pause is how long a container stays frozen, at most.
	pause time.Duration
}

func (v *volumeSettings) backupHandler() Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) { return backupVolume(v, req) }, Result: transferResult}
}

func (v *volumeSettings) restoreHandler() Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) { return restoreVolume(v, req) }, Result: transferResult}
}

// backupVolume sends Docker's archive of a volume to its backup target. It runs in the copies' lane,
// beside the server's other actions, and no program of the server or of a container takes part in it.
func backupVolume(settings *volumeSettings, req *agentv1.ActionRequest) (journal.Plan, error) {
	action := req.GetBackupVolume()
	name := action.GetVolume()
	job, err := transfer.NewJob(req.GetActionId(), action.GetS3Target())
	if err != nil || !resourceName.MatchString(name) || job.Subject() != volumeMount {
		return journal.Plan{}, errInput
	}
	return settings.plan("backup-volume-v1", "backup", func(ctx context.Context) (journal.Outcome, error) {
		return settings.backup(ctx, name, action.GetPause(), job)
	}), nil
}

// restoreVolume brings a backup back into a volume that holds nothing and that nothing uses.
func restoreVolume(settings *volumeSettings, req *agentv1.ActionRequest) (journal.Plan, error) {
	action := req.GetRestoreVolume()
	name := action.GetVolume()
	backup, err := transfer.NewRestore(req.GetActionId(), action.GetS3Target(), action.GetExpectedSizeBytes(), action.GetExpectedSha256())
	if err != nil || !resourceName.MatchString(name) || backup.Subject() != volumeMount {
		return journal.Plan{}, errInput
	}
	return settings.plan("restore-volume-v1", "restore", func(ctx context.Context) (journal.Outcome, error) {
		return settings.restore(ctx, name, backup)
	}), nil
}

func (v *volumeSettings) plan(version, step string, copied func(context.Context) (journal.Outcome, error)) journal.Plan {
	return journal.Plan{Version: version, Lane: journal.CopyLane, Steps: []journal.Step{{
		Name: step,
		// The parts of a backup are sent, and what a restore left is not known: neither starts again.
		RetrySafe:   false,
		Interrupted: causeCopyInterrupted,
		Apply:       copied,
		// What a restore already wrote stays, in a volume that the control plane never gives to anyone.
		Compensate: func(ctx context.Context) error {
			if err := RemoveVolumeHelper(ctx, v.engine); !errors.Is(err, errForeign) {
				return err
			}
			return nil // it is not a copy's
		},
	}}}
}

func (v *volumeSettings) backup(ctx context.Context, name string, pause bool, job transfer.Job) (journal.Outcome, error) {
	helper, done, err := v.open(ctx, name, true)
	if err != nil {
		return journal.Outcome{}, err
	}
	defer done()
	result, err := v.archiver.Upload(ctx, job, func(ctx context.Context, archive io.Writer) error {
		if pause {
			return v.whileFrozen(ctx, name, func(ctx context.Context) error { return v.read(ctx, helper, archive) })
		}
		return v.read(ctx, helper, archive)
	})
	if err != nil {
		return journal.Outcome{}, fmt.Errorf("back the volume up: %w", err)
	}
	return transferOutcome(name, result), nil
}

func (v *volumeSettings) restore(ctx context.Context, name string, backup transfer.Restore) (journal.Outcome, error) {
	helper, done, err := v.open(ctx, name, false)
	if err != nil {
		return journal.Outcome{}, err
	}
	defer done()
	users, err := v.engine.ContainersOfVolume(ctx, name, true)
	if err != nil {
		return journal.Outcome{}, fmt.Errorf("list the volume's containers: %w", err)
	}
	if slices.ContainsFunc(users, func(user docker.ContainerSummary) bool { return user.ID != helper }) {
		return journal.Outcome{}, causeError{cause: causeVolumeInUse}
	}
	if err := v.empty(ctx, helper); err != nil {
		return journal.Outcome{}, err
	}
	result, err := v.archiver.Download(ctx, backup, func(ctx context.Context, archive io.ReadCloser) error { return v.write(ctx, helper, archive) })
	if err != nil {
		return journal.Outcome{}, fmt.Errorf("restore the volume: %w", err)
	}
	return transferOutcome(name, result), nil
}

// open marks the volume as being copied, and makes the container through which Docker reads or writes
// it, until done. The container is never started: there is nothing in it to run.
func (v *volumeSettings) open(ctx context.Context, name string, readOnly bool) (helper string, done func(), err error) {
	release, err := v.locks.Copy(ctx, volumeLock(name))
	if errors.Is(err, intentlock.ErrCopying) {
		return "", nil, causeError{cause: causeCopyRunning}
	}
	if err != nil {
		return "", nil, fmt.Errorf("mark the volume: %w", err)
	}
	defer func() {
		if err != nil {
			release()
		}
	}()
	volume, err := v.engine.Volume(ctx, name)
	switch {
	case errors.Is(err, docker.ErrNotFound):
		return "", nil, causeError{cause: causeVolumeMissing}
	case err != nil:
		return "", nil, fmt.Errorf("inspect volume: %w", err)
	case volume.Labels[docker.ManagedLabel] != "true":
		return "", nil, errForeign
	case isScratch(volume.Labels):
		return "", nil, causeError{cause: causeScratch}
	}
	if err := RemoveVolumeHelper(ctx, v.engine); err != nil {
		return "", nil, err
	}
	if err := v.emptyImage(ctx); err != nil {
		return "", nil, err
	}
	helper, err = v.engine.CreateContainer(ctx, helperName, docker.ContainerConfig{
		Image: emptyRepository + ":" + emptyTag, Cmd: []string{"/nothing"}, Labels: map[string]string{helperLabel: "volume-copy"},
		HostConfig: docker.HostConfig{
			NetworkMode: "none", IpcMode: "none", PidsLimit: 1, SecurityOpt: []string{"no-new-privileges:true"}, RestartPolicy: docker.RestartPolicy{Name: "no"},
			Mounts: []docker.Mount{{Type: "volume", Source: name, Target: "/" + volumeMount, ReadOnly: readOnly}},
		},
	})
	if err != nil {
		return "", nil, fmt.Errorf("create the copy's container: %w", err)
	}
	return helper, func() {
		ctx, cancel := settling(ctx)
		defer cancel()
		_ = v.engine.RemoveContainer(ctx, helper, false) // the next copy, or start, removes it otherwise
		release()
	}, nil
}

// settling outlives ctx: what a copy changed is put back although its time is over.
func settling(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
}

// emptyImage makes sure that the image of the copy's container is there, and holds nothing: a link in
// place of the mount would be followed.
func (v *volumeSettings) emptyImage(ctx context.Context) error {
	image, err := v.engine.Image(ctx, emptyRepository+":"+emptyTag)
	if errors.Is(err, docker.ErrNotFound) {
		if err := v.engine.ImportEmptyImage(ctx, emptyRepository, emptyTag); err != nil {
			return fmt.Errorf("make the copy's image: %w", err)
		}
		image, err = v.engine.Image(ctx, emptyRepository+":"+emptyTag)
	}
	if err != nil {
		return fmt.Errorf("inspect the copy's image: %w", err)
	}
	if !slices.Equal(image.RootFS.Layers, []string{emptyLayer}) {
		return errForeign
	}
	return nil
}

// RemoveVolumeHelper removes the container a copy left, if an agent stopped in the middle of one: it
// keeps the volume from being removed. Not while a copy runs.
func RemoveVolumeHelper(ctx context.Context, engine VolumeEngine) error {
	container, err := engine.Container(ctx, helperName)
	if errors.Is(err, docker.ErrNotFound) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("inspect the copy's container: %w", err)
	}
	if container.Config.Labels[helperLabel] == "" {
		return errForeign
	}
	if err := engine.RemoveContainer(ctx, container.ID, false); err != nil && !errors.Is(err, docker.ErrNotFound) {
		return fmt.Errorf("remove the copy's container: %w", err)
	}
	return nil
}

// read copies Docker's archive of the volume to archive.
func (v *volumeSettings) read(ctx context.Context, helper string, archive io.Writer) error {
	files, err := v.engine.ReadArchive(ctx, helper, "/"+volumeMount+"/.")
	if err != nil {
		return fmt.Errorf("read the volume: %w", err)
	}
	defer files.Close() //nolint:errcheck // read-only body
	switch err := volumetar.Pack(archive, files); {
	case errors.Is(err, volumetar.ErrCut):
		return causeError{cause: causeVolumeChanged}
	case errors.Is(err, volumetar.ErrEntry):
		return causeError{cause: causeVolumeUnsupported}
	default:
		return err
	}
}

// empty refuses a volume that holds anything.
func (v *volumeSettings) empty(ctx context.Context, helper string) error {
	files, err := v.engine.ReadArchive(ctx, helper, "/"+volumeMount+"/.")
	if err != nil {
		return fmt.Errorf("read the volume: %w", err)
	}
	defer files.Close() //nolint:errcheck // read-only body
	empty, err := volumetar.Empty(files)
	if err != nil {
		return fmt.Errorf("read the volume: %w", err)
	}
	if !empty {
		return causeError{cause: causeVolumeNotEmpty}
	}
	return nil
}

// write has Docker unpack archive in the volume. Docker unpacks from the root of the container, where a
// relative link that leaves the volume is a link like another, and not an error.
func (v *volumeSettings) write(ctx context.Context, helper string, archive io.ReadCloser) error {
	files, entries := io.Pipe()
	unpacked := make(chan error, 1)
	go func() {
		err := v.engine.WriteArchive(ctx, helper, "/", files)
		// Docker takes nothing more: what waits for the next part of the backup stops waiting.
		_ = files.CloseWithError(errTaken)
		if err != nil {
			_ = archive.Close()
		}
		unpacked <- err
	}()
	err := volumetar.Unpack(entries, archive, volumeMount)
	_ = entries.CloseWithError(err) // nil is the end
	taken := <-unpacked
	var full docker.DiskFullError
	switch {
	case errors.Is(err, volumetar.ErrEntry):
		return causeError{cause: causeArchiveUnsafe}
	case errors.As(taken, &full):
		return taken
	case err != nil && !errors.Is(err, errTaken):
		return err
	case taken != nil:
		return fmt.Errorf("write the volume: %w", taken)
	}
	return err // none, or Docker says that it went well before it read it all
}

// errTaken: Docker ended its side of an archive.
var errTaken = errors.New("docker takes no more of the archive")
