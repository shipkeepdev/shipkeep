package actions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	"github.com/shipkeepdev/shipkeep/agent/internal/upgrade"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const controlPlaneURL = "https://github.com/shipkeepdev/shipkeep/releases/download/v0.2.0/shipkeep-control-plane_0.2.0.tar.gz"

// controlPlaneNode is the control plane's machine: the agent's folder, and the service's, which answers.
type controlPlaneNode struct {
	upgrader ControlPlaneUpgrader
	github   *github
	store    *journal.Store
	refuse   error
}

func newControlPlaneNode(t *testing.T) *controlPlaneNode {
	t.Helper()
	root := t.TempDir()
	node := &controlPlaneNode{github: &github{archive: []byte("the signed bundle")}, store: open(t)}
	node.upgrader = ControlPlaneUpgrader{
		Here: true, Requests: filepath.Join(root, "control-plane"), Answers: filepath.Join(root, "answers"),
		Client: &http.Client{Transport: node.github}, Every: time.Millisecond,
		Verify: func(signature []byte, digest [32]byte, version upgrade.Version) error {
			if digest != sha256.Sum256(node.github.archive) || version.String() != upgradeTo || len(signature) == 0 {
				return errors.New("another release")
			}
			return node.refuse
		},
	}
	if err := os.MkdirAll(node.upgrader.Answers, 0o755); err != nil { //nolint:gosec // root's folder, which the agent reads
		t.Fatal(err)
	}
	return node
}

func controlPlaneAction() *agentv1.UpgradeControlPlane {
	return &agentv1.UpgradeControlPlane{Version: upgradeTo, CosignBundle: &agentv1.CosignBundle{BundleJson: []byte(`{"mediaType":"x"}`)}}
}

func (n *controlPlaneNode) handle(ctx context.Context, t *testing.T, action *agentv1.UpgradeControlPlane, within time.Duration) *agentv1.ActionUpdate {
	t.Helper()
	d := &Dispatcher{Journal: n.store, Handlers: map[string]Handler{"upgrade_control_plane": UpgradeControlPlaneHandler(n.upgrader)}, Epoch: func() uint64 { return 3 }}
	out := &recorder{}
	d.Handle(ctx, &agentv1.ActionRequest{
		ActionId: testID, IdempotencyKey: "control-plane:0.2.0", LeaseEpoch: 3, DeadlineUnixMs: time.Now().Add(within).UnixMilli(),
		Action: &agentv1.ActionRequest_UpgradeControlPlane{UpgradeControlPlane: action},
	}, out.send)
	return out.last(t)
}

func (n *controlPlaneNode) says(t *testing.T, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(n.upgrader.Answers, answerFile), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

// serve stands for shipkeep-upgrade.service: it takes the request as upgrade.sh does, then answers.
func (n *controlPlaneNode) serve(t *testing.T, answer string) <-chan string {
	t.Helper()
	taken := make(chan string, 1)
	go func() {
		path := filepath.Join(n.upgrader.Requests, requestFile)
		for {
			data, err := os.ReadFile(path)
			if err == nil {
				_ = os.Remove(path)
				_ = os.WriteFile(filepath.Join(n.upgrader.Answers, answerFile), []byte(answer), 0o600)
				taken <- string(data)
				return
			}
			select {
			case <-t.Context().Done():
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	return taken
}

func answerOf(id, state, cause string) string {
	return fmt.Sprintf("id=%s\nstate=%s\ncause=%s\n", id, state, cause)
}

func TestTheControlPlaneIsUpgradedByItsMachine(t *testing.T) {
	node := newControlPlaneNode(t)
	// What an earlier upgrade ended with is not this one's answer.
	node.says(t, answerOf("019d0000-0000-7000-8000-00000000ffff", "rolled_back", "check_failed"))
	taken := node.serve(t, answerOf(testID, "succeeded", ""))
	if update := node.handle(t.Context(), t, controlPlaneAction(), time.Minute); !succeeded(update) {
		t.Fatalf("upgrade: %v", update)
	}
	digest := sha256.Sum256(node.github.archive)
	if got, want := <-taken, "id="+testID+"\nversion=0.2.0\nsha256="+hex.EncodeToString(digest[:])+"\n"; got != want {
		t.Errorf("the service was asked %q, want %q", got, want)
	}
	if len(node.github.asked) != 1 || node.github.asked[0] != controlPlaneURL {
		t.Errorf("downloaded %v", node.github.asked)
	}
	for _, name := range []string{bundleFile} {
		info, err := os.Stat(filepath.Join(node.upgrader.Requests, name))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v, %v", name, info, err)
		}
	}
	// Delivered again by the new control plane: answered from the journal, and nobody is asked twice.
	if update := node.handle(t.Context(), t, controlPlaneAction(), time.Minute); !succeeded(update) || len(node.github.asked) != 1 {
		t.Errorf("delivered again: %v, downloads %v", update, node.github.asked)
	}
}

// Each end upgrade.sh can name has a text for people, and the rest is not shown as it came.
func TestTheControlPlaneSaysHowItsUpgradeEnded(t *testing.T) {
	tests := map[string]string{
		answerOf(testID, "failed", "migration_failed"):                       failureText(causeControlPlaneFailed),
		answerOf(testID, "failed", "whatever"):                               failureText(causeControlPlaneFailed),
		answerOf(testID, "refused", "migration_failed"):                      failureText(causeControlPlaneAnswer),
		answerOf(testID, "rolled_back", ""):                                  failureText(causeControlPlaneAnswer),
		answerOf(testID, "rolled_back", "<script>"):                          failureText(causeControlPlaneAnswer),
		answerOf(testID, "succeeded", "check_failed"):                        failureText(causeControlPlaneAnswer),
		"id=" + testID + "\nstate=succeeded\n":                               failureText(causeControlPlaneAnswer),
		"id=" + testID + "\nid=" + testID + "\nstate=succeeded\ncause=\n":    failureText(causeControlPlaneAnswer),
		answerOf(testID, "succeeded", "") + "more=1\n":                       failureText(causeControlPlaneAnswer),
		answerOf(testID, "succeeded", "") + strings.Repeat("a", 600) + "=\n": failureText(causeControlPlaneAnswer),
	}
	for cause, end := range controlPlaneEnds {
		tests[answerOf(testID, end.state, cause)] = end.text
	}
	for said, want := range tests {
		node := newControlPlaneNode(t)
		node.says(t, said)
		update := node.handle(t.Context(), t, controlPlaneAction(), time.Minute)
		if want == errFailed || succeeded(update) || update.GetError() != want {
			t.Errorf("%q: %v, want %q", said, update, want)
		}
		if len(node.github.asked) != 0 {
			t.Errorf("%q: downloaded for an upgrade that ended", said)
		}
	}
}

func TestTheControlPlaneIsUpgradedOnlyWhereAndWhenItCanBe(t *testing.T) {
	tests := map[string]struct {
		change func(*controlPlaneNode)
		want   string
	}{
		"a server for applications": {func(n *controlPlaneNode) { n.upgrader.Here = false }, causeControlPlaneElsewhere},
		"no service yet":            {func(n *controlPlaneNode) { _ = os.Remove(n.upgrader.Answers) }, causeControlPlaneByHand},
		"a file for the service's folder": {func(n *controlPlaneNode) {
			_ = os.Remove(n.upgrader.Answers)
			_ = os.WriteFile(n.upgrader.Answers, nil, 0o600)
		}, causeControlPlaneByHand},
		"another signature": {func(n *controlPlaneNode) { n.refuse = errors.New("another signature") }, causeUpgradeUnverified},
		"a bundle too large": {func(n *controlPlaneNode) {
			n.github.archive = make([]byte, upgrade.MaxControlPlaneBundleBytes+1)
		}, causeUpgradeUnavailable},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			node := newControlPlaneNode(t)
			test.change(node)
			update := node.handle(t.Context(), t, controlPlaneAction(), time.Minute)
			if succeeded(update) || update.GetError() != failureText(test.want) || failureText(test.want) == errFailed {
				t.Errorf("%v, want %q", update, failureText(test.want))
			}
			for _, name := range []string{requestFile, bundleFile} {
				if _, err := os.Lstat(filepath.Join(node.upgrader.Requests, name)); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("%s was left: %v", name, err)
				}
			}
		})
	}
}

// The agent stops while the machine upgrades: the request may be taken meanwhile. The next delivery
// waits for the same upgrade, and asks for no other.
func TestAControlPlaneUpgradeOutlivesTheAgent(t *testing.T) {
	node := newControlPlaneNode(t)
	stopped, stop := context.WithCancel(t.Context())
	asked := filepath.Join(node.upgrader.Requests, requestFile)
	go func() {
		for {
			if _, err := os.Stat(asked); err == nil {
				stop()
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	if update := node.handle(stopped, t, controlPlaneAction(), time.Minute); succeeded(update) {
		t.Fatalf("ended without an answer: %v", update)
	}
	if err := os.Remove(asked); err != nil {
		t.Fatalf("the request was taken back while its upgrade may run: %v", err)
	}
	node.says(t, answerOf(testID, "rolled_back", "check_failed"))
	update := node.handle(t.Context(), t, controlPlaneAction(), time.Minute)
	if update.GetError() != failureText("control_plane_check_failed") {
		t.Errorf("after the restart: %v", update)
	}
	if _, err := os.Lstat(asked); !errors.Is(err, os.ErrNotExist) || len(node.github.asked) != 1 {
		t.Errorf("asked again: %v, downloads %v", err, node.github.asked)
	}
}

// One nobody took in time is taken back: it would start later, when nobody expects it.
func TestAControlPlaneUpgradeNobodyTookIsTakenBack(t *testing.T) {
	node := newControlPlaneNode(t)
	_ = node.handle(t.Context(), t, controlPlaneAction(), 50*time.Millisecond)
	update := node.handle(t.Context(), t, controlPlaneAction(), -time.Second)
	if update.GetState() != agentv1.OperationState_OPERATION_STATE_COMPENSATED {
		t.Fatalf("overdue: %v", update)
	}
	for _, name := range []string{requestFile, bundleFile} {
		if _, err := os.Lstat(filepath.Join(node.upgrader.Requests, name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s was left: %v", name, err)
		}
	}
}

func TestAControlPlaneUpgradeRefusesMaliciousInput(t *testing.T) {
	large := &agentv1.CosignBundle{BundleJson: make([]byte, 64<<10+1)}
	signature := controlPlaneAction().GetCosignBundle()
	for name, action := range map[string]*agentv1.UpgradeControlPlane{
		"nothing":             nil,
		"no version":          {CosignBundle: signature},
		"a path":              {Version: "../../0.2.0", CosignBundle: signature},
		"a line":              {Version: "0.2.0\nid=x", CosignBundle: signature},
		"a shell":             {Version: "0.2.0;reboot", CosignBundle: signature},
		"a tag":               {Version: "latest", CosignBundle: signature},
		"a long version":      {Version: "0.2.0-" + strings.Repeat("a", 64), CosignBundle: signature},
		"no signature":        {Version: upgradeTo},
		"a large signature":   {Version: upgradeTo, CosignBundle: large},
		"an image of its own": {Version: upgradeTo, CosignBundle: signature, ImageRefs: map[string]string{"api": "example.com/x@sha256:" + strings.Repeat("a", 64)}},
	} {
		node := newControlPlaneNode(t)
		if update := node.handle(t.Context(), t, action, time.Minute); succeeded(update) || update.GetError() != errInvalid {
			t.Errorf("%s: %v", name, update)
		}
		if _, err := os.Lstat(node.upgrader.Requests); len(node.github.asked) != 0 || !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: something was downloaded or written", name)
		}
	}
}

// A link where the agent writes or reads is never followed.
func TestAControlPlaneUpgradeFollowsNoLink(t *testing.T) {
	node := newControlPlaneNode(t)
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(elsewhere, []byte(answerOf(testID, "succeeded", "")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.Mkdir(node.upgrader.Requests, 0o700), os.Symlink(elsewhere, filepath.Join(node.upgrader.Requests, bundleFile+".new")), os.Symlink(elsewhere, filepath.Join(node.upgrader.Requests, requestFile))); err != nil {
		t.Fatal(err)
	}
	<-node.serveLinks(t)
	if data, err := os.ReadFile(elsewhere); err != nil || string(data) != answerOf(testID, "succeeded", "") {
		t.Errorf("the linked file changed: %q, %v", data, err)
	}
	if err := errors.Join(os.Remove(filepath.Join(node.upgrader.Answers, answerFile)), os.Symlink(elsewhere, filepath.Join(node.upgrader.Answers, answerFile))); err != nil {
		t.Fatal(err)
	}
	if cause, answered, err := node.upgrader.answer(testID); answered || err == nil {
		t.Errorf("a linked answer was read: %q", cause)
	}
}

// serveLinks runs one upgrade to its end, over the links left in the agent's folder.
func (n *controlPlaneNode) serveLinks(t *testing.T) <-chan struct{} {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		request := filepath.Join(n.upgrader.Requests, requestFile)
		for {
			if info, err := os.Lstat(request); err == nil && info.Mode().IsRegular() {
				_ = os.WriteFile(filepath.Join(n.upgrader.Answers, answerFile), []byte(answerOf(testID, "succeeded", "")), 0o600)
				return
			}
			select {
			case <-t.Context().Done():
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	if update := n.handle(t.Context(), t, controlPlaneAction(), time.Minute); !succeeded(update) {
		t.Errorf("over links: %v", update)
	}
	return done
}

func FuzzControlPlaneAnswer(f *testing.F) {
	f.Add(answerOf(testID, "succeeded", ""))
	f.Add(answerOf(testID, "rolled_back", "check_failed"))
	f.Add("id=" + testID + "\nstate=failed\ncause=x")
	f.Add("\x00=\n==\n")
	f.Fuzz(func(t *testing.T, said string) {
		answers := t.TempDir()
		if err := os.WriteFile(filepath.Join(answers, answerFile), []byte(said), 0o600); err != nil {
			t.Fatal(err)
		}
		cause, answered, err := ControlPlaneUpgrader{Answers: answers}.answer(testID)
		if answered && cause == "" && said != answerOf(testID, "succeeded", "") && len(strings.Split(strings.TrimSuffix(said, "\n"), "\n")) != 3 {
			t.Errorf("%q was read as a success", said)
		}
		if cause != "" && failureText(cause) == errFailed || err != nil && answered {
			t.Errorf("%q: cause %q has no text, %v", said, cause, err)
		}
	})
}
