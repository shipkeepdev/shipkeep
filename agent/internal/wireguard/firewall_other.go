//go:build !linux

package wireguard

import (
	"context"
	"errors"
	"fmt"
)

// SetFirewall needs Linux's nftables: a server runs Linux, a developer's machine may not.
func SetFirewall(context.Context, *Private) error {
	return fmt.Errorf("set the mesh firewall: %w", errors.ErrUnsupported)
}

// WatchFirewall needs Linux's nftables too.
func WatchFirewall(context.Context) (<-chan struct{}, error) {
	return nil, fmt.Errorf("watch the mesh firewall: %w", errors.ErrUnsupported)
}
