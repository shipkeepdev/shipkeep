package privnet

import (
	"context"
	"log/slog"
	"net/netip"
	"os"
	"slices"
	"sync"
	"time"
)

// resolversEvery is the least time between two looks at the host's resolv.conf.
const resolversEvery = 5 * time.Second

// HostResolvers forwards to the host's resolvers, read from a resolv.conf again whenever the file
// changes, at most once every few seconds. A resolv.conf rewritten after the agent started, by
// DHCP, systemd-resolved or an operator, reaches the forwarder without a restart; a first read
// that failed is tried again. A file that is briefly missing or unreadable, as during a rewrite,
// leaves the resolvers last read.
type HostResolvers struct {
	Path string
	// Upstreams holds the exchange's bounds; its servers are the ones read.
	Upstreams Upstreams
	Logger    *slog.Logger

	mu      sync.Mutex
	checked time.Time
	file    os.FileInfo
	servers []netip.AddrPort
	err     error
	// bad is the stamp of a file whose read failed, nil when none, or when it was missing: an
	// unchanged bad file is not read again. warned says the failure streak was logged.
	bad    os.FileInfo
	warned bool
	// now is time.Now, unless a test sets it.
	now func() time.Time
}

// Servers is the resolvers read last, read again first when the file changed and the last look is
// old enough; an error until one read succeeded.
func (h *HostResolvers) Servers() ([]netip.AddrPort, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	if h.now != nil {
		now = h.now()
	}
	if !h.checked.IsZero() && now.Sub(h.checked) < resolversEvery {
		return h.servers, h.err
	}
	h.checked = now
	info, statErr := os.Stat(h.Path)
	if statErr == nil && (sameStamp(info, h.file) || sameStamp(info, h.bad)) {
		return h.servers, h.err
	}
	servers, err := ReadResolvers(h.Path)
	if err != nil {
		h.bad = nil
		if statErr == nil {
			h.bad = info
		}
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
	h.file, h.servers, h.err, h.bad, h.warned = info, servers, nil, nil, false
	return servers, nil
}

// sameStamp says whether info is the file of stamp, unchanged: same file, time and size. A nil
// stamp matches nothing.
func sameStamp(info, stamp os.FileInfo) bool {
	return stamp != nil && os.SameFile(info, stamp) && info.ModTime().Equal(stamp.ModTime()) && info.Size() == stamp.Size()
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
