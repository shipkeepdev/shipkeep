//go:build integration

package actions

// RemoveImage against a real Docker daemon (#217): an old image goes once nothing needs it, and one that
// a container uses, even a stopped one, or that someone tagged stays. Run with the other real Docker
// tests.

import (
	"context"
	"errors"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// whoamiBefore is an earlier version of whoamiImage, in the same repository, that no other test uses.
const whoamiBefore = "traefik/whoami@sha256:1474027c316661cdec87df2623e13a41e7e1ce0ba99c24917631de8f300b5420"

// call makes one request to Docker that the agent's client has no method for, and no body.
func (a *realAgent) call(method, path string) {
	a.t.Helper()
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", a.socket)
	}}}
	request, err := http.NewRequestWithContext(a.t.Context(), method, "http://docker"+path, nil)
	if err != nil {
		a.t.Fatal(err)
	}
	response, err := client.Do(request)
	if err != nil {
		a.t.Fatal(err)
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if response.StatusCode/100 != 2 {
		a.t.Fatalf("%s %s: docker answered %d", method, path, response.StatusCode)
	}
}

// holds says whether the image is there under exactly this reference.
func (a *realAgent) holds(ref string) bool {
	return present(context.Background(), a.engine, ref)
}

func TestRealDockerRemovesOnlyAnImageThatNothingNeeds(t *testing.T) {
	agent := newRealAgent(t, nil)
	const name, tag = "sk-it-image-r1-0", "sk-it-image:kept"
	agent.forget([]string{name}, nil)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		_ = agent.engine.RemoveImage(ctx, whoamiBefore)
	})
	pull := func(ref string) {
		t.Helper()
		agent.must("pull "+ref, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_PullImage{PullImage: &agentv1.PullImage{ImageRef: ref}}}, 5*time.Minute)
		if !agent.holds(ref) {
			t.Fatalf("%s is not there after its pull", ref)
		}
	}
	remove := func(when string, want agentv1.ActionResult_ImageRemovalResult_Outcome, stays bool) {
		t.Helper()
		if got := outcomeOf(agent.must(when, removeImageRequest(whoamiBefore), 2*time.Minute)); got != want {
			t.Fatalf("%s: %v, want %v", when, got, want)
		}
		if agent.holds(whoamiBefore) != stays {
			t.Fatalf("%s: the image is there: %v", when, !stays)
		}
		// The release that runs has its image in the same repository: it is another one.
		if !agent.holds(whoamiImage) {
			t.Fatalf("%s: the other image of the repository went too", when)
		}
	}
	agent.prepare()
	pull(whoamiBefore)

	// A container that was only created uses its image, and so does one that stopped.
	spec := whoamiSpec(name, "before")
	spec.ImageRef = whoamiBefore
	id := agent.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
	remove("a container was created from it", agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE, true)
	agent.must("start", itStart(id), time.Minute)
	remove("its container runs", agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE, true)
	agent.must("stop", itStop(id), time.Minute)
	remove("its container stopped", agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE, true)
	// Docker refuses it by itself too, whatever the agent looked at before.
	if err := agent.engine.RemoveImage(t.Context(), whoamiBefore); !errors.Is(err, docker.ErrConflict) {
		t.Fatalf("Docker let go an image in use: %v", err)
	}
	agent.must("remove the container", itRemove(id), time.Minute)

	// Someone who tagged the image keeps it under that name: it is theirs as well.
	agent.call(http.MethodPost, "/images/"+whoamiBefore+"/tag?repo=sk-it-image&tag=kept")
	remove("someone tagged it", agentv1.ActionResult_ImageRemovalResult_OUTCOME_TAGGED, true)
	agent.call(http.MethodDelete, "/images/"+tag)

	remove("nothing needs it", agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED, false)
	remove("it is gone", agentv1.ActionResult_ImageRemovalResult_OUTCOME_ABSENT, false)
	// A rollback to it pulls it again.
	pull(whoamiBefore)
}
