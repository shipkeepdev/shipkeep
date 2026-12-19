package docker

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

func TestManagedContainersIncludesStoppedAndRejectsDaemonFailure(t *testing.T) {
	var fail atomic.Bool
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1.47/containers/json" || r.URL.Query().Get("all") != "true" || r.URL.Query().Get("filters") != `{"label":["sk.managed=true"]}` {
			t.Error("incorrect inventory query")
		}
		if fail.Load() {
			http.Error(w, "private", 500)
			return
		}
		_, _ = w.Write([]byte(`[{"Id":"id","Names":["/sk-a"],"State":"exited","Labels":{"sk.managed":"true"}}]`))
	})
	containers, err := client.ManagedContainers(t.Context())
	if err != nil || len(containers) != 1 || containers[0].State != "exited" {
		t.Fatalf("inventory: %v, %v", containers, err)
	}
	fail.Store(true)
	if containers, err = client.ManagedContainers(t.Context()); err == nil || containers != nil {
		t.Fatal("failed request returned a usable inventory")
	}
}

func TestVolumeSizesKeepsManagedVolumesDockerMeasured(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1.47/volumes" && r.URL.Query().Get("filters") == `{"label":["sk.managed=true"]}`:
			_, _ = w.Write([]byte(`{"Volumes":[{"Name":"sk-a","Labels":{"sk.managed":"true"}}]}`))
		case r.URL.Path == "/v1.47/system/df" && r.URL.Query().Get("type") == "volume":
			_, _ = w.Write([]byte(`{"Volumes":[
				{"Name":"sk-a","Labels":{"sk.managed":"true"},"UsageData":{"Size":4096,"RefCount":1}},
				{"Name":"sk-remote","Labels":{"sk.managed":"true"},"UsageData":{"Size":-1,"RefCount":0}},
				{"Name":"sk-unmeasured","Labels":{"sk.managed":"true"}},
				{"Name":"someone-elses","Labels":null,"UsageData":{"Size":1048576,"RefCount":1}}]}`))
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	})
	volumes, err := client.ManagedVolumes(t.Context())
	if err != nil || len(volumes) != 1 || volumes[0].Name != "sk-a" {
		t.Fatalf("managed volumes: %v, %v", volumes, err)
	}
	sizes, err := client.VolumeSizes(t.Context())
	if err != nil || len(sizes) != 1 || sizes[0] != (VolumeSize{Name: "sk-a", Bytes: 4096}) {
		t.Fatalf("sizes: %v, %v", sizes, err)
	}
}

func TestVolumeSizesBoundsTheAnswer(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"Volumes":[{"Name":"` + strings.Repeat("a", maxUsageBody) + `"}]}`))
	})
	if sizes, err := client.VolumeSizes(t.Context()); err == nil || sizes != nil {
		t.Fatal("an answer larger than the bound was used")
	}
}
