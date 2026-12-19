//go:build integration

package docker

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// What ADR 0038 measures: Docker walks the volume's files, and counts a hard link once.
func TestRealVolumeSizesCountsWhatAVolumeHolds(t *testing.T) {
	client := realClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	stamp := time.Now().UnixNano()
	managed, foreign := fmt.Sprintf("sk-test-%d", stamp), fmt.Sprintf("test-%d", stamp)
	for name, labels := range map[string]map[string]string{managed: {ManagedLabel: "true"}, foreign: nil} {
		if err := client.CreateVolume(ctx, name, labels); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = client.RemoveVolume(context.Background(), name) })
	}
	repository, digest, _ := strings.Cut(realBusybox, "@")
	if err := client.PullImage(ctx, repository, digest, nil); err != nil {
		t.Fatal(err)
	}
	id, err := client.CreateContainer(ctx, "", ContainerConfig{
		Image:  realBusybox,
		Cmd:    []string{"sh", "-c", "head -c 3145728 /dev/zero > /data/file && ln /data/file /data/same"},
		Labels: map[string]string{"sk.test": "volumes"},
		HostConfig: HostConfig{
			NetworkMode: "none", SecurityOpt: []string{"no-new-privileges"}, PidsLimit: 64,
			Mounts: []Mount{{Type: "volume", Source: managed, Target: "/data"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.RemoveContainer(context.Background(), id, false) })
	if err := client.StartContainer(ctx, id); err != nil {
		t.Fatal(err)
	}
	if code, err := client.WaitContainer(ctx, id); err != nil || code != 0 {
		t.Fatalf("writing in the volume: %d, %v", code, err)
	}
	volumes, err := client.ManagedVolumes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	listed := map[string]bool{}
	for _, volume := range volumes {
		listed[volume.Name] = true
	}
	if !listed[managed] || listed[foreign] {
		t.Fatalf("managed volumes: %v", listed)
	}
	sizes, err := client.VolumeSizes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	measured := map[string]int64{}
	for _, size := range sizes {
		measured[size.Name] = size.Bytes
	}
	// Its directory counts too, for a few kilobytes.
	if size := measured[managed]; size < 3<<20 || size > 3<<20+64<<10 {
		t.Fatalf("%d bytes for a file of 3 MiB and a hard link to it", size)
	}
	if _, ok := measured[foreign]; ok {
		t.Fatal("a volume the agent did not create was measured")
	}
}
