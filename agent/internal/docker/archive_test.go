package docker

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/iotest"
)

func TestImportEmptyImage(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if r.Method != http.MethodPost || r.URL.Path != "/"+apiVersion+"/images/create" || query.Get("fromSrc") != "-" || query.Get("repo") != "shipkeep.invalid/empty" || query.Get("tag") != "1" ||
			r.Header.Get("Content-Type") != "application/x-tar" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		if _, err := tar.NewReader(r.Body).Next(); !errors.Is(err, io.EOF) {
			t.Errorf("the image is not empty: %v", err)
		}
		_, _ = io.WriteString(w, `{"status":"sha256:98dc"}`+"\n")
	})
	if err := client.ImportEmptyImage(context.Background(), "shipkeep.invalid/empty", "1"); err != nil {
		t.Fatal(err)
	}
	client = fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"message":"secret /path"}`, http.StatusInternalServerError)
	})
	if err := client.ImportEmptyImage(context.Background(), "shipkeep.invalid/empty", "1"); err == nil || strings.Contains(err.Error(), "secret") {
		t.Fatal(err)
	}
}

func TestContainersOfAVolumeAndPausedOnes(t *testing.T) {
	var filters map[string][]string
	var all string
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		filters, all = nil, r.URL.Query().Get("all")
		_ = json.Unmarshal([]byte(r.URL.Query().Get("filters")), &filters)
		_, _ = io.WriteString(w, `[{"Id":"c1","Names":["/sk-a"],"State":"paused","Labels":{"sk.managed":"true"}}]`)
	})
	found, err := client.ContainersOfVolume(context.Background(), `sk-vol","x`, true)
	if err != nil || len(found) != 1 || found[0].State != "paused" || all != "true" || len(filters) != 1 || len(filters["volume"]) != 1 || filters["volume"][0] != `sk-vol","x` {
		t.Fatalf("%v, %v, all %q, filters %v", found, err, all, filters)
	}
	if _, err := client.ContainersOfVolume(context.Background(), "sk-vol", false); err != nil || all != "false" {
		t.Fatalf("%v, all %q", err, all)
	}
	if found, err = client.PausedContainers(context.Background()); err != nil || len(found) != 1 || filters["status"][0] != "paused" || filters["label"][0] != "sk.managed=true" {
		t.Fatalf("%v, %v, filters %v", found, err, filters)
	}
	client = fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "{}", http.StatusInternalServerError) })
	if _, err := client.ContainersOfVolume(context.Background(), "sk-vol", true); err == nil {
		t.Fatal("an Engine failure became an empty list")
	}
	if _, err := client.PausedContainers(context.Background()); err == nil {
		t.Fatal("an Engine failure became an empty list")
	}
}

// Docker answers the same 409 for a container that is paused already and for one that does not run, and
// 500 for one that is not paused: what it says of the container then decides.
func TestPauseAndUnpause(t *testing.T) {
	for name, c := range map[string]struct {
		answer        int
		state         string
		gone          bool
		paused, fails bool
		// resumed and stuck are for unpause.
		stuck bool
	}{
		"it runs":           {answer: 204, paused: true},
		"paused already":    {answer: 409, state: "paused", paused: true, stuck: true},
		"it does not run":   {answer: 409, state: "exited"},
		"it runs unpaused":  {answer: 500, state: "running", fails: true},
		"gone":              {answer: 404, gone: true},
		"gone since":        {answer: 500, gone: true},
		"Docker is no help": {answer: 500, state: "", fails: true},
	} {
		t.Run(name, func(t *testing.T) {
			client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost:
					w.WriteHeader(c.answer)
				case c.gone:
					w.WriteHeader(http.StatusNotFound)
				case c.state == "":
					w.WriteHeader(http.StatusInternalServerError)
				default:
					_ = json.NewEncoder(w).Encode(map[string]any{"Id": "c1", "State": map[string]any{"Status": c.state, "Running": c.state != "exited"}})
				}
			})
			paused, err := client.PauseContainer(context.Background(), "c1")
			if paused != c.paused || (err != nil) != c.fails {
				t.Errorf("pause: %v, %v", paused, err)
			}
			if err := client.UnpauseContainer(context.Background(), "c1"); (err != nil) != (c.stuck || name == "Docker is no help") {
				t.Errorf("unpause: %v", err)
			}
		})
	}
}

func TestReadArchive(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/"+apiVersion+"/containers/c1/archive" || r.URL.Query().Get("path") != "/volume/." || r.Header.Get("Accept-Encoding") != "identity" {
			t.Errorf("unexpected request %s %s %v", r.Method, r.URL, r.Header)
		}
		_, _ = io.WriteString(w, "the archive")
	})
	archive, err := client.ReadArchive(context.Background(), "c1", "/volume/.")
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close() //nolint:errcheck // test
	if data, err := io.ReadAll(archive); err != nil || string(data) != "the archive" {
		t.Fatalf("%q, %v", data, err)
	}
	for status, want := range map[int]error{http.StatusNotFound: ErrNotFound, http.StatusInternalServerError: nil} {
		client = fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) { http.Error(w, `{"message":"secret /path"}`, status) })
		if _, err := client.ReadArchive(context.Background(), "c1", "/volume/."); err == nil || want != nil && !errors.Is(err, want) || strings.Contains(err.Error(), "secret") {
			t.Errorf("%d: %v", status, err)
		}
	}
}

func TestWriteArchive(t *testing.T) {
	for name, c := range map[string]struct {
		status  int
		message string
		cause   string
		err     error
	}{
		"taken":          {status: 200},
		"no room":        {500, "write /volume/big: no space left on device", CauseDiskFull, nil},
		"no more quota":  {500, "write /volume/big: disk quota exceeded", CauseDiskFull, nil},
		"another reason": {500, "secret /path", "", nil},
		"gone":           {404, "No such container: c1", "", ErrNotFound},
	} {
		t.Run(name, func(t *testing.T) {
			client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
				query := r.URL.Query()
				if r.Method != http.MethodPut || r.URL.Path != "/"+apiVersion+"/containers/c1/archive" || query.Get("path") != "/" || query.Get("noOverwriteDirNonDir") != "true" || query.Has("copyUIDGID") ||
					r.Header.Get("Content-Type") != "application/x-tar" {
					t.Errorf("unexpected request %s %s", r.Method, r.URL)
				}
				if data, err := io.ReadAll(r.Body); err != nil || string(data) != "the archive" {
					t.Errorf("%q, %v", data, err)
				}
				w.WriteHeader(c.status)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": c.message})
			})
			err := client.WriteArchive(context.Background(), "c1", "/", strings.NewReader("the archive"))
			if c.status == 200 {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			var caused interface{ Cause() string }
			if err == nil || c.err != nil && !errors.Is(err, c.err) || errors.As(err, &caused) != (c.cause != "") || c.cause != "" && caused.Cause() != c.cause || strings.Contains(err.Error(), "/") {
				t.Fatalf("%v", err)
			}
		})
	}
	// An archive that fails is never taken for one that ended.
	ended := make(chan error, 1)
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		ended <- err
		w.WriteHeader(http.StatusOK)
	})
	broken := errors.New("broken")
	if err := client.WriteArchive(context.Background(), "c1", "/", io.MultiReader(strings.NewReader("the arch"), iotest.ErrReader(broken))); !errors.Is(err, broken) {
		t.Fatal(err)
	}
	if err := <-ended; err == nil {
		t.Fatal("Docker saw the end of an archive that had none")
	}
}
