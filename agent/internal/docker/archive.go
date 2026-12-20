package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// DiskFullError is an archive the daemon had no room for.
type DiskFullError struct{}

func (DiskFullError) Error() string { return "docker archive: no space left" }

// Cause is the code the journal keeps.
func (DiskFullError) Cause() string { return CauseDiskFull }

// ImportEmptyImage makes the local image repository:tag, which holds nothing. No registry is asked.
func (c *Client) ImportEmptyImage(ctx context.Context, repository, tag string) error {
	var empty bytes.Buffer
	if err := tar.NewWriter(&empty).Close(); err != nil {
		return fmt.Errorf("write an empty image: %w", err)
	}
	query := url.Values{"fromSrc": {"-"}, "repo": {repository}, "tag": {tag}}
	response, err := c.archive(ctx, c.http, http.MethodPost, "/images/create?"+query.Encode(), &empty)
	if err != nil {
		return err
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if _, err := io.Copy(io.Discard, io.LimitReader(response.Body, maxBody)); err != nil {
		return fmt.Errorf("import an empty image: %w", err)
	}
	return nil
}

// ContainersOfVolume lists the containers that mount the volume, whoever made them: those that run, the
// paused ones among them, or all of them with stopped.
func (c *Client) ContainersOfVolume(ctx context.Context, volume string, stopped bool) ([]ContainerSummary, error) {
	return c.containers(ctx, stopped, map[string][]string{"volume": {volume}})
}

// PausedContainers lists the managed containers that are paused.
func (c *Client) PausedContainers(ctx context.Context) ([]ContainerSummary, error) {
	return c.containers(ctx, false, map[string][]string{"label": {ManagedLabel + "=true"}, "status": {"paused"}})
}

func (c *Client) containers(ctx context.Context, all bool, filters map[string][]string) ([]ContainerSummary, error) {
	encoded, err := json.Marshal(filters)
	if err != nil {
		return nil, fmt.Errorf("encode container filter: %w", err)
	}
	query := url.Values{"all": {strconv.FormatBool(all)}, "filters": {string(encoded)}}
	var containers []ContainerSummary
	if err := c.do(ctx, http.MethodGet, "/containers/json?"+query.Encode(), nil, &containers); err != nil {
		return nil, err
	}
	return containers, nil
}

// PauseContainer freezes the processes of a running container, and reports whether they are: one that
// does not run, or is gone, has none.
func (c *Client) PauseContainer(ctx context.Context, id string) (bool, error) {
	err := c.do(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/pause", nil, nil)
	if err == nil {
		return true, nil
	}
	container, inspectErr := c.Container(ctx, id)
	switch {
	case errors.Is(inspectErr, ErrNotFound), inspectErr == nil && !container.State.Running:
		return false, nil
	case inspectErr == nil && container.State.Status == "paused":
		return true, nil
	}
	return false, err
}

// UnpauseContainer lets a paused container run again. One that is not paused, or is gone, is left as is.
func (c *Client) UnpauseContainer(ctx context.Context, id string) error {
	err := c.do(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/unpause", nil, nil)
	if err == nil {
		return nil
	}
	container, inspectErr := c.Container(ctx, id)
	if errors.Is(inspectErr, ErrNotFound) || inspectErr == nil && container.State.Status != "paused" {
		return nil
	}
	return err
}

// ReadArchive returns the tar Docker makes of what a container has at path, whether it runs or never
// did. Docker may end it early, without an error, when a file changed while it was read.
func (c *Client) ReadArchive(ctx context.Context, id, path string) (io.ReadCloser, error) {
	response, err := c.archive(ctx, c.http, http.MethodGet, "/containers/"+url.PathEscape(id)+"/archive?"+url.Values{"path": {path}}.Encode(), nil)
	if err != nil {
		return nil, err
	}
	return response.Body, nil
}

// WriteArchive has Docker unpack a tar in the container's path, with the owners, modes and times it
// gives. An archive whose Read fails never ends for Docker, which then reports it too.
func (c *Client) WriteArchive(ctx context.Context, id, path string, archive io.Reader) error {
	query := url.Values{"path": {path}, "noOverwriteDirNonDir": {"true"}}
	response, err := c.archive(ctx, c.long, http.MethodPut, "/containers/"+url.PathEscape(id)+"/archive?"+query.Encode(), archive)
	if err != nil {
		return err
	}
	return response.Body.Close() //nolint:wrapcheck // an empty answer
}

// archive makes a request with a tar on either side. Its answer is the daemon's success.
func (c *Client) archive(ctx context.Context, client *http.Client, method, path string, body io.Reader) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, "http://docker/"+apiVersion+path, body)
	if err != nil {
		return nil, fmt.Errorf("build docker request: %w", err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/x-tar")
	}
	// Between two processes of one machine, compressing costs more than it saves.
	request.Header.Set("Accept-Encoding", "identity")
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("docker %s archive: %w", method, err)
	}
	if response.StatusCode == http.StatusOK {
		return response, nil
	}
	defer response.Body.Close() //nolint:errcheck // read-only body
	if response.StatusCode == http.StatusNotFound {
		return nil, ErrNotFound
	}
	// The daemon's message names files: it only tells whether there was room, and is dropped.
	message, _ := io.ReadAll(io.LimitReader(response.Body, maxDaemonMessage))
	if text := strings.ToLower(string(message)); strings.Contains(text, "no space left on device") || strings.Contains(text, "disk quota exceeded") {
		return nil, DiskFullError{}
	}
	return nil, fmt.Errorf("docker %s archive: status %d", method, response.StatusCode)
}
