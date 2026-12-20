package docker

import (
	"context"
	"net/http"
	"net/url"
)

// ContainerSummary deliberately excludes environment, commands and arbitrary inspect data.
type ContainerSummary struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	State  string            `json:"State"`
	Labels map[string]string `json:"Labels"`
	// SizeRw is the size of the container's writable layer, only in ManagedContainersWithSize.
	SizeRw int64 `json:"SizeRw"`
	// NetworkSettings names the networks the container is attached to, running or not.
	NetworkSettings struct {
		Networks map[string]struct{} `json:"Networks"`
	} `json:"NetworkSettings"`
}

// ManagedContainers includes stopped containers; an Engine failure never becomes an empty list.
func (c *Client) ManagedContainers(ctx context.Context) ([]ContainerSummary, error) {
	query := url.Values{"all": {"true"}, "filters": {`{"label":["sk.managed=true"]}`}}
	var containers []ContainerSummary
	if err := c.do(ctx, http.MethodGet, "/containers/json?"+query.Encode(), nil, &containers); err != nil {
		return nil, err
	}
	return containers, nil
}

// ManagedContainersWithSize also reports each writable layer's size (SizeRw). Docker walks every
// layer to compute it, so callers ask for it rarely (ADR 0022: once a minute).
func (c *Client) ManagedContainersWithSize(ctx context.Context) ([]ContainerSummary, error) {
	query := url.Values{"all": {"true"}, "size": {"true"}, "filters": {`{"label":["sk.managed=true"]}`}}
	var containers []ContainerSummary
	if err := c.do(ctx, http.MethodGet, "/containers/json?"+query.Encode(), nil, &containers); err != nil {
		return nil, err
	}
	return containers, nil
}

// ManagedVolumes lists the volumes the agent created, without their sizes: a cheap question.
func (c *Client) ManagedVolumes(ctx context.Context) ([]Volume, error) {
	query := url.Values{"filters": {`{"label":["sk.managed=true"]}`}}
	var list struct {
		Volumes []Volume `json:"Volumes"`
	}
	if err := c.do(ctx, http.MethodGet, "/volumes?"+query.Encode(), nil, &list); err != nil {
		return nil, err
	}
	return list.Volumes, nil
}

// VolumeSize is what Docker measures of one managed volume.
type VolumeSize struct {
	Name  string
	Bytes int64
}

// maxUsageBody bounds the answer of VolumeSizes, which lists every volume of the server with its
// labels: about 400 bytes each.
const maxUsageBody = 8 << 20

// VolumeSizes measures the managed volumes. Docker walks every file of every volume of the server
// to answer, whoever made them, and cannot be asked for some only: callers ask rarely, and with a
// deadline, at which Docker stops the walk. One it did not measure is left out.
func (c *Client) VolumeSizes(ctx context.Context) ([]VolumeSize, error) {
	var usage struct {
		Volumes []struct {
			Volume
			UsageData *struct {
				Size int64 `json:"Size"`
			} `json:"UsageData"`
		} `json:"Volumes"`
	}
	if err := c.requestUpTo(ctx, maxUsageBody, c.long, http.MethodGet, "/system/df?type=volume", nil, &usage); err != nil {
		return nil, err
	}
	sizes := []VolumeSize{}
	for _, volume := range usage.Volumes {
		// Docker gives -1 for a volume it cannot measure.
		if volume.Labels[ManagedLabel] == "true" && volume.UsageData != nil && volume.UsageData.Size >= 0 {
			sizes = append(sizes, VolumeSize{Name: volume.Name, Bytes: volume.UsageData.Size})
		}
	}
	return sizes, nil
}
