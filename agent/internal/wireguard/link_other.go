//go:build !linux

package wireguard

import (
	"errors"
	"fmt"
	"net/netip"
)

// NetlinkLink needs Linux: a server runs Linux, a developer's machine may not.
type NetlinkLink struct{}

var _ Link = NetlinkLink{}

var errNoNetlink = fmt.Errorf("the private network needs Linux: %w", errors.ErrUnsupported)

// Conflicts implements Link.
func (NetlinkLink) Conflicts(netip.Prefix) (bool, error) { return false, errNoNetlink }

// Up implements Link.
func (NetlinkLink) Up(netip.Prefix) error { return errNoNetlink }

// Configure implements Link.
func (NetlinkLink) Configure(Key, int, []Peer) error { return errNoNetlink }

// Present implements Link.
func (NetlinkLink) Present() (bool, error) { return false, nil }

// Down implements Link.
func (NetlinkLink) Down() error { return nil }
