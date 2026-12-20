package actions

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const oldImage = "registry.example.com/acme/api@" + digest

func removeImageRequest(ref string) *agentv1.ActionRequest {
	return &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveImage{RemoveImage: &agentv1.RemoveImage{ImageRef: ref}}}
}

func outcomeOf(update *agentv1.ActionUpdate) agentv1.ActionResult_ImageRemovalResult_Outcome {
	return update.GetResult().GetImageRemoval().GetOutcome()
}

// withImage is a server that holds oldImage, as a pull by digest leaves it.
func withImage(change func(*fakeEngine, *docker.Image)) *fakeEngine {
	engine := newFakeEngine()
	engine.usedImages = map[string]bool{}
	image := docker.Image{ID: "old", RepoDigests: []string{oldImage}}
	change(engine, &image)
	engine.images[oldImage] = image
	return engine
}

func TestRemoveImageTakesOnlyOneThatNothingNeeds(t *testing.T) {
	for name, test := range map[string]struct {
		change func(*fakeEngine, *docker.Image)
		want   agentv1.ActionResult_ImageRemovalResult_Outcome
	}{
		"nothing needs it":          {func(*fakeEngine, *docker.Image) {}, agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED},
		"another repository has it": {func(_ *fakeEngine, i *docker.Image) { i.RepoDigests = append(i.RepoDigests, "acme/other@"+digest) }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED},
		// Some versions of Docker list the references by digest, or no name at all, among the tags.
		"listed among the tags": {func(_ *fakeEngine, i *docker.Image) { i.RepoTags = []string{oldImage, "<none>:<none>"} }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED},
		"a container uses it":   {func(e *fakeEngine, _ *docker.Image) { e.usedImages["old"] = true }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE},
		"Docker says it is used": {func(e *fakeEngine, _ *docker.Image) {
			e.removeImageErr = fmt.Errorf("docker DELETE: %w", docker.ErrConflict)
		}, agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE},
		"someone tagged it":       {func(_ *fakeEngine, i *docker.Image) { i.RepoTags = []string{"registry.example.com/acme/api:mine"} }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_TAGGED},
		"gone meanwhile":          {func(e *fakeEngine, _ *docker.Image) { e.removeImageErr = docker.ErrNotFound }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_ABSENT},
		"Docker has another name": {func(_ *fakeEngine, i *docker.Image) { i.RepoDigests = []string{"acme/other@" + digest} }, agentv1.ActionResult_ImageRemovalResult_OUTCOME_ABSENT},
	} {
		engine := withImage(test.change)
		update := run(t, engine, removeImageRequest(oldImage))
		if !succeeded(update) || outcomeOf(update) != test.want {
			t.Errorf("%s: %v", name, update)
		}
		if removed := test.want == agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED; removed != slices.Equal(engine.removedImages, []string{oldImage}) {
			t.Errorf("%s: removed %v", name, engine.removedImages)
		}
	}
	// One that is gone already is what was asked.
	if update := run(t, newFakeEngine(), removeImageRequest(oldImage)); !succeeded(update) || outcomeOf(update) != agentv1.ActionResult_ImageRemovalResult_OUTCOME_ABSENT {
		t.Fatalf("an image that is gone: %v", update)
	}
	// A daemon that fails is a failure, and nothing it says leaves the server.
	failing := withImage(func(e *fakeEngine, _ *docker.Image) {
		e.removeImageErr = errors.New("docker DELETE: status 500 /var/lib/docker")
	})
	if update := run(t, failing, removeImageRequest(oldImage)); succeeded(update) || update.GetError() != errFailed {
		t.Fatalf("a failing daemon: %v", update)
	}
}

func TestRemoveImageRefusesAnythingButARepositoryAndADigest(t *testing.T) {
	for _, ref := range []string{
		"", "nginx", "nginx:latest", "nginx:1.27@" + digest, digest, "sha256", "@" + digest, "*@" + digest, "acme/*@" + digest, "acme/api@sha256:*",
		"acme/api@sha256:" + strings.Repeat("a", 63), "acme/api@" + strings.ToUpper(digest), "ACME/api@" + digest, "../api@" + digest, "acme/../api@" + digest,
		"acme//api@" + digest, "/api@" + digest, "acme/api@" + digest + "?force=true", "acme/api@" + digest + "\n", "acme/api@" + digest + "@" + digest,
		"acme/api%2f..@" + digest, "acme api@" + digest, "$(id)@" + digest, "acme/api;reboot@" + digest, strings.Repeat("a/", 300) + "x@" + digest,
	} {
		engine := withImage(func(*fakeEngine, *docker.Image) {})
		engine.images[ref] = docker.Image{ID: "bad", RepoDigests: []string{ref}}
		if update := run(t, engine, removeImageRequest(ref)); update.GetState() != agentv1.OperationState_OPERATION_STATE_FAILED || update.GetError() != errInvalid || len(engine.removedImages) != 0 {
			t.Errorf("%q: %v, removed %v", ref, update, engine.removedImages)
		}
	}
	if update := run(t, newFakeEngine(), &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveImage{}}); update.GetError() != errInvalid {
		t.Errorf("no image: %v", update)
	}
}

// Two actions that come together run in any order. A removal that runs after a pull asked for later
// leaves the image: a deployment is about to create its container. Asked for after that pull, it goes.
func TestRemoveImageLeavesWhatALaterPullWanted(t *testing.T) {
	const earlier, pull, later = "0192f0c0-0000-7000-8000-000000000001", "0192f0c0-0000-7000-8000-000000000002", "0192f0c0-0000-7000-8000-000000000003"
	engine, store := withImage(func(*fakeEngine, *docker.Image) {}), open(t)
	d := &Dispatcher{Journal: store, Handlers: DockerHandlers(engine, nil, nil, WithPulls(store)), Epoch: func() uint64 { return 3 }}
	send := func(id string, req *agentv1.ActionRequest) *agentv1.ActionUpdate {
		req.ActionId, req.IdempotencyKey, req.LeaseEpoch, req.DeadlineUnixMs = id, "key:"+id, 3, time.Now().Add(time.Minute).UnixMilli()
		out := &recorder{}
		d.Handle(context.Background(), req, out.send)
		return out.last(t)
	}
	if update := send(pull, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: oldImage}}}); !succeeded(update) || len(engine.pulls) != 0 {
		t.Fatalf("pull of a present image: %v", update)
	}
	// Twice: the journal answers the second with what the first found.
	for range 2 {
		if update := send(earlier, removeImageRequest(oldImage)); !succeeded(update) || outcomeOf(update) != agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE || len(engine.removedImages) != 0 {
			t.Fatalf("a removal asked for before the pull: %v", update)
		}
	}
	if update := send(later, removeImageRequest(oldImage)); outcomeOf(update) != agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED || len(engine.removedImages) != 1 {
		t.Fatalf("a removal asked for after the pull: %v", update)
	}
	// What was removed is pulled again when it is needed.
	if update := send("0192f0c0-0000-7000-8000-000000000004", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: oldImage}}}); !succeeded(update) || len(engine.pulls) != 1 {
		t.Fatalf("pull after the removal: %v, pulls %v", update, engine.pulls)
	}
}
