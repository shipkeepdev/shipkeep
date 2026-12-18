//go:build !linux

package wireguard

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
)

// NetlinkLink needs Linux: a server runs Linux, a developer's machine may not.
type NetlinkLink struct{}

var _ Link = NetlinkLink{}

var errNoNetlink = fmt.Errorf("the private network needs Linux: %w", errors.ErrUnsupported)

// Conflicts implements Link.
func (NetlinkLink) Conflicts(context.Context, netip.Prefix, netip.Prefix) (bool, error) {
	return false, errNoNetlink
}

// Networks lists nothing: the private network needs Linux.
func (NetlinkLink) Networks(context.Context) ([]netip.Prefix, error) { return nil, errNoNetlink }

// Up implements Link.
func (NetlinkLink) Up(context.Context, netip.Prefix, netip.Prefix) error { return errNoNetlink }

// Configure implements Link.
func (NetlinkLink) Configure(context.Context, Key, int, []Peer) error { return errNoNetlink }

// Seen implements Link.
func (NetlinkLink) Seen(context.Context) ([]Seen, error) { return nil, nil }

// Present implements Link.
func (NetlinkLink) Present(context.Context) (bool, error) { return false, nil }

// Down implements Link.
func (NetlinkLink) Down(context.Context) error { return nil }
