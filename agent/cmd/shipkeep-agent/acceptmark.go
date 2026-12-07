package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"syscall"

	"github.com/shipkeepdev/shipkeep/agent/internal/privnet"
)

// runDockerAcceptMark prints Docker's daemon.json, the file args[0], with the mark the private
// network needs Docker to accept (ADR 0034). The server installer checks the result with dockerd
// --validate, then writes it: this changes no file. A missing file gives a file of the mark alone.
func runDockerAcceptMark(args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 || args[0] == "" {
		_, _ = fmt.Fprintln(stderr, "usage: shipkeep-agent docker-accept-mark /etc/docker/daemon.json")
		return exitUsage
	}
	config, err := readDockerConfig(args[0])
	if err == nil {
		config, err = privnet.WithAcceptMark(config)
	}
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "shipkeep-agent docker-accept-mark:", err)
		return exitError
	}
	if _, err := stdout.Write(config); err != nil {
		return exitError
	}
	return exitOK
}

// readDockerConfig reads the regular file path, nil when it does not exist. A link is refused: the
// installer writes the file in its place.
func readDockerConfig(path string) ([]byte, error) {
	// The installer, as root, names Docker's configuration; it is only read. O_NONBLOCK keeps a pipe
	// in its place from holding the open, and the regular-file check below refuses it.
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0) //nolint:gosec // see above
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil, nil
	case errors.Is(err, syscall.ELOOP):
		return nil, fmt.Errorf("%s is a link; make it a regular file", path)
	case err != nil:
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	config, err := io.ReadAll(io.LimitReader(file, privnet.MaxDockerConfig+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	return config, nil
}
