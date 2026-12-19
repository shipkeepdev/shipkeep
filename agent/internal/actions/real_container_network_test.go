//go:build integration

package actions

// ADR 0038 against a real Docker daemon: a container answers to its aliases on an ordinary network,
// and its /dev/shm has the size its spec asks for, whose pages its memory limit counts. Run with the
// other real Docker tests.

import (
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func TestRealDockerNamesAContainerAndSizesItsSharedMemory(t *testing.T) {
	agent := newRealAgent(t, nil)
	const name = "sk-it-alias-db-r1-0"
	agent.forget([]string{name, "sk-it-alias-lookup", "sk-it-shm"}, nil)
	agent.prepare()
	spec := whoamiSpec(name, "alias")
	spec.NetworkAliases = []string{"it-alias-db.it.shop.internal", "it-alias-db"}
	spec.Resources.MemoryBytes, spec.ShmBytes = 128<<20, 96<<20
	id := agent.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
	agent.must("start", itStart(id), time.Minute)
	container, err := agent.engine.Container(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	address := container.NetworkSettings.Networks[itNetwork].IPAddress

	// Another container of the network reaches it by each name, through Docker's DNS alone.
	run := func(name string, memory, shm uint64, script string) (int32, string) {
		t.Helper()
		task := &agentv1.ContainerSpec{Name: name, ImageRef: busyboxImage, Command: []string{"sh", "-c", script}, Network: itNetwork,
			Resources: &agentv1.Resources{CpuMillis: 250, MemoryBytes: memory}, ShmBytes: shm}
		update := agent.must(name, &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RunReleaseTask{RunReleaseTask: &agentv1.RunReleaseTask{Spec: task, Timeout: durationpb.New(time.Minute)}}}, 2*time.Minute)
		var lines []string
		agent.tasks.mu.Lock()
		defer agent.tasks.mu.Unlock()
		for _, line := range agent.tasks.lines {
			if line.action == update.GetActionId() {
				lines = append(lines, line.line.Text)
			}
		}
		return update.GetResult().GetReleaseTask().GetExitCode(), strings.Join(lines, "\n")
	}
	code, out := run("sk-it-alias-lookup", 64<<20, 0, "for name in it-alias-db.it.shop.internal it-alias-db; do ping -c 1 -W 5 $name | head -1; wget -q -O /dev/null http://$name:8080/ && echo reached $name; done; df -k /dev/shm | tail -1")
	if code != 0 || strings.Count(out, "("+address+")") != 2 || strings.Count(out, "reached ") != 2 {
		t.Fatalf("the container at %s is not reached by its names: %d\n%s", address, code, out)
	}
	// Without a size, Docker's own 64 MiB.
	if !slices.Contains(strings.Fields(out), "65536") {
		t.Fatalf("/dev/shm of a spec without a size:\n%s", out)
	}
	// More of it than the memory limit is refused before Docker sees it.
	if update := agent.send(itCreate(&agentv1.ContainerSpec{Name: "sk-it-shm", ImageRef: busyboxImage, Network: itNetwork, ShmBytes: 128 << 20,
		Resources: &agentv1.Resources{CpuMillis: 250, MemoryBytes: 64 << 20}}), time.Minute); update.GetError() != errInvalid || agent.recording.created("sk-it-shm") {
		t.Fatalf("more shared memory than memory: %v", update)
	}
	// As much is all there, and the container's own cgroup counts what fills it.
	code, out = run("sk-it-shm", 128<<20, 128<<20, "df -k /dev/shm | tail -1; dd if=/dev/zero of=/dev/shm/fill bs=1M count=32 2>/dev/null; grep '^shmem ' /sys/fs/cgroup/memory.stat")
	if fields := strings.Fields(out); code != 0 || !slices.Contains(fields, "131072") || !slices.Contains(fields, "33554432") {
		t.Fatalf("shared memory outside the memory limit: exit %d\n%s", code, out)
	}
}
