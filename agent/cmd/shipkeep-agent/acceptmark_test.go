package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestDockerAcceptMarkPrintsTheFileWithTheMarkAndChangesNothing(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, "daemon.json")
	original := "{\n  \"log-driver\": \"json-file\"\n}\n"
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), []string{"docker-accept-mark", path}, &stdout, &stderr); code != exitOK {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	want := "{\n  \"log-driver\": \"json-file\",\n  \"bridge-accept-fwmark\": \"0x1000000/0x1000000\"\n}\n"
	if stdout.String() != want {
		t.Fatalf("printed %q", stdout.String())
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != original {
		t.Fatalf("the file changed: %q, %v", data, err)
	}
	// Without a file, the mark alone.
	stdout.Reset()
	if code := run(context.Background(), []string{"docker-accept-mark", filepath.Join(dir, "missing.json")}, &stdout, &stderr); code != exitOK {
		t.Fatalf("exit %d without a file: %s", code, stderr.String())
	}
	if stdout.String() != "{\n  \"bridge-accept-fwmark\": \"0x1000000/0x1000000\"\n}\n" {
		t.Fatalf("printed %q without a file", stdout.String())
	}
}

func TestDockerAcceptMarkRefusesWhatItWouldNotWriteInPlace(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	write := func(name, text string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	target := write("target.json", `{}`)
	link := filepath.Join(dir, "link.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "fifo.json")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		path, reason string
	}{
		"a link":                  {link, "is a link"},
		"a directory":             {dir, "not a regular file"},
		"a pipe, never waited on": {fifo, "not a regular file"},
		"another mark":            {write("other.json", `{"bridge-accept-fwmark": "0x1"}`), `sets bridge-accept-fwmark to "0x1";`},
		"not JSON":                {write("bad.json", `bridge-accept-fwmark=1`), "not one JSON object"},
		"over 1 MiB":              {write("large.json", `{"a": "`+strings.Repeat("a", 1<<20)+`"}`), "larger than 1 MiB"},
	} {
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), []string{"docker-accept-mark", tc.path}, &stdout, &stderr)
		if code != exitError || stdout.Len() != 0 || !strings.Contains(stderr.String(), tc.reason) {
			t.Errorf("%s: exit %d, stdout %q, stderr %q", name, code, stdout.String(), stderr.String())
		}
	}
}

func TestDockerAcceptMarkTakesOnePath(t *testing.T) {
	t.Parallel()
	for _, args := range [][]string{{}, {""}, {"a.json", "b.json"}} {
		var stdout, stderr bytes.Buffer
		if code := run(context.Background(), append([]string{"docker-accept-mark"}, args...), &stdout, &stderr); code != exitUsage || stdout.Len() != 0 {
			t.Errorf("%q: exit %d, stdout %q", args, code, stdout.String())
		}
	}
}
