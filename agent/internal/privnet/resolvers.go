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

// resolversStall is how long a read may take before the log says it does not end.
const resolversStall = 10 * time.Second

// errResolversNotRead answers while the first read of the host's resolvers has not ended.
var errResolversNotRead = errors.New("the host's resolvers are being read")

// HostResolvers forwards to the host's resolvers, read from a resolv.conf again at each look, at
// most once every few seconds. A resolv.conf rewritten after the agent started, by DHCP,
// systemd-resolved or an operator, reaches the forwarder without a restart, whatever its stamp
// says; a read that failed, the first one included, is tried again at the next look. A file that
// is missing, unreadable or without a name server, as during a rewrite, leaves the resolvers last
// read, and the log says so once until a read succeeds again.
//
// The file is read in a goroutine of its own, one at a time, which ends with its read. The query
// that started it waits for it only as long as its context allows, and the others not at all while
// there are resolvers read before; a read that never returns (a hung mount) leaves those, and the
// log says so once.
type HostResolvers struct {
	Path string
	// Upstreams holds the exchange's bounds; its servers are the ones read.
	Upstreams Upstreams
	Logger    *slog.Logger

	mu      sync.Mutex
	checked time.Time
	servers []netip.AddrPort
	err     error
	// warned says the current failure streak was logged.
	warned bool
	// reading is closed when the read under way ends, nil without one; since is when it began,
	// and stalled says it was logged as taking too long.
	reading chan struct{}
	since   time.Time
	stalled bool
	// now is time.Now and read ReadResolvers, unless a test sets them.
	now  func() time.Time
	read func(string) ([]netip.AddrPort, error)
}

// Servers is the resolvers read last, read again first when the last look is old enough. The
// caller waits for that read until ctx ends, and for a read under way only while none were ever
// read; an error until one read succeeded.
func (h *HostResolvers) Servers(ctx context.Context) ([]netip.AddrPort, error) {
	h.mu.Lock()
	now := time.Now()
	if h.now != nil {
		now = h.now()
	}
	reading, started := h.reading, false
	switch {
	case reading == nil && (h.checked.IsZero() || now.Sub(h.checked) >= resolversEvery):
		h.checked, h.since, h.stalled = now, now, false
		reading, started = make(chan struct{}), true
		h.reading = reading
		go h.refresh(reading)
	case reading != nil && !h.stalled && now.Sub(h.since) >= resolversStall:
		h.log().Warn("the host's resolv.conf has not been read after 10 s; the previous resolvers stay")
		h.stalled = true
	}
	known := h.servers != nil
	h.mu.Unlock()
	if reading != nil && (started || !known) {
		select {
		case <-reading:
		case <-ctx.Done():
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.servers == nil && h.err == nil {
		return nil, errResolversNotRead
	}
	return h.servers, h.err
}

// refresh reads the file and keeps what it gives, then closes done.
func (h *HostResolvers) refresh(done chan struct{}) {
	defer close(done)
	read := ReadResolvers
	if h.read != nil {
		read = h.read
	}
	// Read every time rather than trusted by its stamp: a rewrite of the same size within the
	// file system's time granularity, or a read error that a chmod ends, leaves the stamp as is.
	servers, err := read(h.Path)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.reading = nil
	if err != nil {
		if h.servers == nil {
			h.err = err
			return
		}
		// Kept: a rewrite can leave the file missing or empty for an instant. Said once per
		// failure streak, however long the file stays so.
		if !h.warned {
			h.log().Warn("host resolvers not read again; the previous ones stay", "error", err)
			h.warned = true
		}
		return
	}
	if h.servers != nil && !slices.Equal(servers, h.servers) {
		h.log().Info("host resolvers changed", "resolvers", len(servers))
	}
	h.servers, h.err, h.warned = servers, nil, false
}

// Forward implements Forward with the resolvers read last. The exchange's budget starts before the
// resolvers are asked for, so a wait for their read counts in it: the whole query stays within it.
func (h *HostResolvers) Forward(ctx context.Context, query []byte, tcp bool) ([]byte, error) {
	budget := h.Upstreams.Budget
	if budget <= 0 {
		budget = forwardBudget
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	servers, err := h.Servers(ctx)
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
