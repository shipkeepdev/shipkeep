package privnet

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"slices"
	"sync"
	"time"
)

// resolversEvery is the least time between two looks at the host's resolv.conf.
const resolversEvery = 5 * time.Second

// errResolversNotRead answers while the first read of the host's resolvers has not ended.
var errResolversNotRead = errors.New("the host's resolvers are being read")

// HostResolvers forwards to the host's resolvers, read from a resolv.conf again at each look, at
// most once every few seconds. A resolv.conf rewritten after the agent started, by DHCP,
// systemd-resolved or an operator, reaches the forwarder without a restart, whatever its stamp
// says; a read that failed, the first one included, is tried again at the next look. A file that
// is missing, unreadable or without a name server, as during a rewrite, leaves the resolvers last
// read, and the log says so once until a read succeeds again.
type HostResolvers struct {
	Path string
	// Upstreams holds the exchange's bounds; its servers are the ones read.
	Upstreams Upstreams
	Logger    *slog.Logger

	mu      sync.Mutex
	checked time.Time
	servers []netip.AddrPort
	err     error
	// warned says the current failure streak was logged; reading, that a caller reads the file.
	warned  bool
	reading bool
	// now is time.Now, unless a test sets it.
	now func() time.Time
}

// Servers is the resolvers read last, read again first when the last look is old enough; an error
// until one read succeeded. The file is read outside the lock: while one caller reads it, the
// others get the resolvers read last at once, so a read that stalls (a hung mount, a FIFO) holds
// back that one query only.
func (h *HostResolvers) Servers() ([]netip.AddrPort, error) {
	h.mu.Lock()
	now := time.Now()
	if h.now != nil {
		now = h.now()
	}
	if h.reading || (!h.checked.IsZero() && now.Sub(h.checked) < resolversEvery) {
		defer h.mu.Unlock()
		return h.last()
	}
	h.checked, h.reading = now, true
	h.mu.Unlock()
	// Read every time rather than trusted by its stamp: a rewrite of the same size within the
	// file system's time granularity, or a read error that a chmod ends, leaves the stamp as is.
	servers, err := ReadResolvers(h.Path)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.reading = false
	if err != nil {
		if h.servers == nil {
			h.err = err
			return nil, err
		}
		// Kept: a rewrite can leave the file missing or empty for an instant. Said once per
		// failure streak, however long the file stays so.
		if !h.warned {
			h.log().Warn("host resolvers not read again; the previous ones stay", "error", err)
			h.warned = true
		}
		return h.servers, nil
	}
	if h.servers != nil && !slices.Equal(servers, h.servers) {
		h.log().Info("host resolvers changed", "resolvers", len(servers))
	}
	h.servers, h.err, h.warned = servers, nil, false
	return servers, nil
}

// last is the resolvers read last, or why there are none: the failed read, or a first read that
// has not ended yet. Called with h.mu held.
func (h *HostResolvers) last() ([]netip.AddrPort, error) {
	if h.servers == nil && h.err == nil {
		return nil, errResolversNotRead
	}
	return h.servers, h.err
}

// Forward implements Forward with the resolvers read last.
func (h *HostResolvers) Forward(ctx context.Context, query []byte, tcp bool) ([]byte, error) {
	servers, err := h.Servers()
	if err != nil {
		return nil, err
	}
	upstreams := h.Upstreams
	upstreams.Servers = servers
	return upstreams.Forward(ctx, query, tcp)
}

func (h *HostResolvers) log() *slog.Logger {
	if h.Logger != nil {
		return h.Logger
	}
	return slog.New(slog.DiscardHandler)
}
