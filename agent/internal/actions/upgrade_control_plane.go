package actions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/upgrade"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// Where this machine's own service takes a request, and where it answers (ADR 0028, section 3):
// shipkeep-upgrade.service runs upgrade.sh, which the installer of the control plane set up. The first
// folder is the agent's, the second is root's.
const (
	ControlPlaneRequests = "/var/lib/shipkeep/control-plane"
	ControlPlaneAnswers  = "/var/lib/shipkeep-upgrade"
)

const (
	requestFile = "request"
	bundleFile  = "bundle.tar.gz"
	answerFile  = "result"
	maxAnswer   = 512
	// answerEvery is how often the agent looks for the answer.
	answerEvery = 2 * time.Second
)

// Causes the agent finds itself; the others are the service's, controlPlaneCauses.
const (
	causeControlPlaneElsewhere = "control_plane_elsewhere"
	causeControlPlaneByHand    = "control_plane_by_hand"
	causeControlPlaneAnswer    = "control_plane_answer"
)

// controlPlaneEnds are the causes upgrade.sh names: the state each comes with, and the fixed text the
// control plane shows. Any other is an answer the agent does not understand.
var controlPlaneEnds = map[string]struct{ state, text string }{
	"invalid_bundle":   {"refused", "the release's bundle is not complete"},
	"not_running":      {"refused", "the control plane was not running normally"},
	"same_release":     {"refused", "the control plane already runs this version"},
	"files_changed":    {"refused", "files of the installation were changed by hand: upgrade it by hand, which says which"},
	"pull_failed":      {"refused", "the images of the release could not be downloaded"},
	"older_release":    {"refused", "the release is older than the one that runs"},
	"no_room":          {"refused", "the disk has no room for a copy of the database"},
	"postgres_major":   {"refused", "the release runs another major version of PostgreSQL, which needs its own procedure"},
	"other_files":      {"refused", "the installation was started with Compose files of its own: upgrade it by hand"},
	"copy_failed":      {"rolled_back", "the database could not be copied; the previous version runs again"},
	"migration_failed": {"rolled_back", "the new version did not start, or its migrations failed; the previous version runs again"},
	"check_failed":     {"rolled_back", "the new version did not answer; the previous version runs again"},
	"start_failed":     {"failed", "the new version was checked, then did not open: see journalctl -u shipkeep-upgrade on the server"},
	"interrupted":      {"rolled_back", "the upgrade was cut short; the previous version runs again"},
}

const (
	controlPlanePrefix = "control_plane_"
	// causeControlPlaneFailed is said when going back did not finish: only the machine's journal says
	// more.
	causeControlPlaneFailed = controlPlanePrefix + "failed"
)

// withControlPlaneTexts adds why the control plane's upgrade did not happen.
func withControlPlaneTexts(texts map[string]string) map[string]string {
	texts[causeControlPlaneElsewhere] = "this server does not run the control plane"
	texts[causeControlPlaneByHand] = "this control plane was never upgraded with upgrade.sh: upgrade it by hand once"
	texts[causeControlPlaneAnswer] = "the upgrade service of the server gave an answer this agent does not know"
	texts[causeControlPlaneFailed] = "the upgrade failed, and going back did not finish: see journalctl -u shipkeep-upgrade on the server"
	for cause, end := range controlPlaneEnds {
		texts[controlPlanePrefix+cause] = end.text
	}
	return texts
}

// ControlPlaneUpgrader is what UpgradeControlPlane needs from the node (ADR 0028). Production wiring sets
// Verify to upgrade.Verify; tests replace the network and the signature check.
type ControlPlaneUpgrader struct {
	// Here says that this machine runs the control plane: its role in the agent's local configuration,
	// which the installer writes, and the control plane never does.
	Here     bool
	Requests string
	Answers  string
	Client   *http.Client
	Verify   func(bundle []byte, digest [32]byte, version upgrade.Version) error
	// Every is how often the answer is looked for; zero means answerEvery.
	Every time.Duration
}

// UpgradeControlPlaneHandler downloads a release of the control plane, checks that Shipkeep's release
// workflow signed it, and hands it to the machine's own service, which upgrades and answers. The agent
// executes nothing. While the service works, the control plane that asked is stopped: the action ends
// once it is back and delivers it again, whatever happened to the agent meanwhile.
func UpgradeControlPlaneHandler(u ControlPlaneUpgrader) Handler {
	return Handler{Plan: func(req *agentv1.ActionRequest) (journal.Plan, error) {
		return u.plan(req.GetActionId(), req.GetUpgradeControlPlane())
	}}
}

func (u ControlPlaneUpgrader) plan(id string, action *agentv1.UpgradeControlPlane) (journal.Plan, error) {
	if action == nil || !actionID.MatchString(id) {
		return journal.Plan{}, errInput
	}
	version, err := upgrade.ParseVersion(action.GetVersion())
	if err != nil {
		return journal.Plan{}, errInput
	}
	signature := action.GetCosignBundle().GetBundleJson()
	// The signed bundle names its images, by digest: the control plane names none.
	if len(signature) == 0 || len(signature) > 64<<10 || len(action.GetImageRefs()) != 0 {
		return journal.Plan{}, errInput
	}
	return journal.Plan{Version: "upgrade-control-plane-v1", Lane: journal.HandoverLane, Steps: []journal.Step{
		{
			Name:      "fetch",
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				if !u.Here {
					return journal.Outcome{}, causeError{causeControlPlaneElsewhere}
				}
				// The service's folder is there once upgrade.sh set it up.
				if info, err := os.Lstat(u.Answers); err != nil || !info.IsDir() {
					return journal.Outcome{}, causeError{causeControlPlaneByHand}
				}
				// Taken up again after a restart: the service may have it already, or be done.
				if _, answered, err := u.answer(id); answered || err != nil {
					return journal.Outcome{ResourceID: version.String()}, err
				}
				bundle, err := upgrade.Download(ctx, u.Client, upgrade.ControlPlaneBundleURL(version), upgrade.MaxControlPlaneBundleBytes)
				if err != nil {
					return journal.Outcome{}, errors.Join(err, causeError{causeUpgradeUnavailable})
				}
				if err := u.Verify(signature, sha256.Sum256(bundle), version); err != nil {
					return journal.Outcome{}, errors.Join(err, causeError{causeUpgradeUnverified})
				}
				if err := os.MkdirAll(u.Requests, 0o700); err != nil {
					return journal.Outcome{}, fmt.Errorf("make the requests' folder: %w", err)
				}
				return journal.Outcome{ResourceID: version.String()}, writeWhole(filepath.Join(u.Requests, bundleFile), bundle)
			},
			Compensate: func(context.Context) error { return removeFile(filepath.Join(u.Requests, bundleFile)) },
		},
		{
			Name: "upgrade",
			// Asking twice is asking once: the service reads no request it answered already.
			RetrySafe: true,
			Apply: func(ctx context.Context) (journal.Outcome, error) {
				if cause, answered, err := u.answer(id); answered || err != nil {
					return u.outcome(version, cause, err)
				}
				bundle, err := os.ReadFile(filepath.Join(u.Requests, bundleFile))
				if err != nil {
					return journal.Outcome{}, fmt.Errorf("read the bundle: %w", err)
				}
				digest := sha256.Sum256(bundle)
				request := "id=" + id + "\nversion=" + version.String() + "\nsha256=" + hex.EncodeToString(digest[:]) + "\n"
				if err := writeWhole(filepath.Join(u.Requests, requestFile), []byte(request)); err != nil {
					return journal.Outcome{}, err
				}
				every := u.Every
				if every == 0 {
					every = answerEvery
				}
				ticker := time.NewTicker(every)
				defer ticker.Stop()
				for {
					select {
					case <-ctx.Done():
						return journal.Outcome{}, fmt.Errorf("wait for the upgrade: %w", ctx.Err())
					case <-ticker.C:
					}
					if cause, answered, err := u.answer(id); answered || err != nil {
						return u.outcome(version, cause, err)
					}
				}
			},
			// One the service has not taken yet is taken back. One it took goes on to its end, which puts
			// everything back by itself when it fails.
			Compensate: func(context.Context) error { return removeFile(filepath.Join(u.Requests, requestFile)) },
		},
	}}, nil
}

func (u ControlPlaneUpgrader) outcome(version upgrade.Version, cause string, err error) (journal.Outcome, error) {
	if err != nil {
		return journal.Outcome{}, err
	}
	if cause != "" {
		return journal.Outcome{}, causeError{cause}
	}
	return journal.Outcome{ResourceID: version.String()}, nil
}

// answer reads what the service said of this request: false when it has not ended it. The cause is
// empty for an upgrade that succeeded.
func (u ControlPlaneUpgrader) answer(id string) (string, bool, error) {
	file, err := os.OpenFile(filepath.Join(u.Answers, answerFile), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("read the upgrade's answer: %w", err)
	}
	defer file.Close() //nolint:errcheck // read-only file
	data, err := io.ReadAll(io.LimitReader(file, maxAnswer+1))
	if err != nil {
		return "", false, fmt.Errorf("read the upgrade's answer: %w", err)
	}
	said := map[string]string{}
	for line := range bytes.Lines(data) {
		key, value, found := strings.Cut(strings.TrimSuffix(string(line), "\n"), "=")
		if _, twice := said[key]; !found || twice {
			return "", false, causeError{causeControlPlaneAnswer}
		}
		said[key] = value
	}
	// Another request's: this one has no answer yet.
	if len(data) <= maxAnswer && said["id"] != id {
		return "", false, nil
	}
	state, cause := said["state"], said["cause"]
	end, known := controlPlaneEnds[cause]
	switch {
	case len(data) > maxAnswer || len(said) != 3:
	case state == "succeeded" && cause == "":
		return "", true, nil
	case known && state == end.state:
		return controlPlanePrefix + cause, true, nil
	case state == "failed":
		return causeControlPlaneFailed, true, nil
	}
	return causeControlPlaneAnswer, true, nil
}

// writeWhole writes a file that is there whole or not at all, and only the agent's user and root read.
func writeWhole(path string, data []byte) error {
	draft := path + ".new"
	// A draft an interrupted attempt left, or a link somebody put there, goes first.
	if err := removeFile(draft); err != nil {
		return err
	}
	file, err := os.OpenFile(draft, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600) //nolint:gosec // a fixed name in the agent's own folder
	if err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	_, err = file.Write(data)
	if err = errors.Join(err, file.Sync(), file.Close()); err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	if err := os.Rename(draft, path); err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	return nil
}

func removeFile(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", filepath.Base(path), err)
	}
	return nil
}
