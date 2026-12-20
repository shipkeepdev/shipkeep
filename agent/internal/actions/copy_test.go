package actions

import (
	"context"
	"testing"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// ADR 0038: a database is never stopped or removed under its own copy, nor a volume. The action is
// refused at once, saying why: waiting would hold up every other action of the server.
func TestNothingIsStoppedOrRemovedWhileItIsCopied(t *testing.T) {
	const name = "sk-db-r1-0"
	for action, request := range map[string]*agentv1.ActionRequest{
		"stop":   {Action: &agentv1.ActionRequest_StopContainer{StopContainer: &agentv1.StopContainer{ContainerId: name}}},
		"remove": {Action: &agentv1.ActionRequest_RemoveContainer{RemoveContainer: &agentv1.RemoveContainer{ContainerId: name}}},
		// With its volumes, the removal has a confirmation to spend.
		"remove with volumes": {Action: &agentv1.ActionRequest_RemoveContainer{RemoveContainer: &agentv1.RemoveContainer{ContainerId: name, RemoveVolumes: true, ConfirmationToken: wellformed}}},
		"remove volume":       {Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: name, ConfirmationToken: wellformed}}},
	} {
		t.Run(action, func(t *testing.T) {
			engine := newFakeEngine()
			container := docker.Container{ID: "c" + name, Name: "/" + name}
			container.Config.Labels = map[string]string{docker.ManagedLabel: "true"}
			engine.containers = []docker.Container{container}
			engine.volumes[name] = docker.Volume{Name: name, Labels: map[string]string{docker.ManagedLabel: "true"}}
			locks, confirmed := &intentlock.Locks{}, &countingConfirmer{}
			run := func(key string) *agentv1.ActionUpdate {
				d := &Dispatcher{Journal: open(t), Handlers: DockerHandlers(engine, confirmed, nil, WithIntentLocks(locks)), Epoch: func() uint64 { return 3 }}
				request.ActionId, request.IdempotencyKey, request.LeaseEpoch = testID, key, 3
				request.DeadlineUnixMs = time.Now().Add(time.Minute).UnixMilli()
				out := &recorder{}
				d.Handle(context.Background(), request, out.send)
				return out.last(t)
			}
			copied, other := name, volumeLock(name)
			if action == "remove volume" {
				copied, other = other, copied
			}
			done, err := locks.Copy(t.Context(), copied)
			if err != nil {
				t.Fatal(err)
			}
			if update := run("copying"); succeeded(update) || update.GetError() != "a backup or a restore of it is running" ||
				len(engine.stopped)+len(engine.removedContainers)+len(engine.removed) != 0 {
				t.Fatalf("%v, stopped %v, removed %v %v", update, engine.stopped, engine.removedContainers, engine.removed)
			}
			if confirmed.count != 0 {
				t.Fatal("the refusal spent the confirmation")
			}
			done()
			// A volume and a container of the same name are two things.
			if done, err = locks.Copy(t.Context(), other); err != nil {
				t.Fatal(err)
			}
			defer done()
			if update := run("copied"); !succeeded(update) {
				t.Fatalf("after the copy: %v", update)
			}
		})
	}
}

// countingConfirmer accepts every confirmation and counts them.
type countingConfirmer struct{ count int }

func (c *countingConfirmer) Consume(context.Context, string, string, string) error {
	c.count++
	return nil
}
