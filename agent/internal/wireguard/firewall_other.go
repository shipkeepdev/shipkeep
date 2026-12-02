//go:build !linux

package wireguard

import (
	"errors"
	"fmt"
)

// SetFirewall needs Linux's nftables: a server runs Linux, a developer's machine may not.
func SetFirewall() error {
	return fmt.Errorf("set the mesh firewall: %w", errors.ErrUnsupported)
}
