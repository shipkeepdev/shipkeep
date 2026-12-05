package wireguard

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"syscall"
	"time"
)

const (
	// Interface is the mesh's WireGuard interface (ADR 0033).
	Interface = "shipkeep0"
	// FirewallTable is the agent's own nftables table for the mesh, in the inet family. The agent
	// writes it and keeps it, and never touches another table (#604).
	FirewallTable = "shipkeep_mesh"
	// firewallInterval is how often the table is checked, whatever the notifications.
	firewallInterval = 30 * time.Second
)

// Firewall keeps the mesh's table in place: it sets it at once, again as soon as the kernel
// reports a change to it, and every 30 seconds in case a report was lost, so a table removed or
// changed comes back (ADR 0033, #604). The interface comes up only while Ready.
type Firewall struct {
	// Set makes the table what the mesh needs, with the private network's part when private is
	// not nil, leaving it alone when it already is, until ctx ends; nil means SetFirewall.
	Set func(ctx context.Context, private *Private) error
	// Watch reports changes to the table until ctx ends; nil means WatchFirewall.
	Watch func(ctx context.Context) (<-chan struct{}, error)
	// Interval between two settings; zero means 30 seconds.
	Interval time.Duration
	Logger   *slog.Logger

	// watchRetry is how long notifications that stopped wait to start again; zero means a second.
	watchRetry time.Duration

	// setting serializes whole settings, from the read of private to the outcome: a setting under
	// way never writes an older private part over a newer one.
	setting sync.Mutex

	mu        sync.Mutex
	ready     bool
	reason    error
	unwatched bool
	// private is the private network's part of the table (ADR 0034), nil without one.
	private *Private
}

// SetPrivate makes private the private network's part of the table, nil for none, and sets the
// table at once. It reports whether the table was set.
func (f *Firewall) SetPrivate(ctx context.Context, private *Private) bool {
	f.mu.Lock()
	f.private = private
	f.mu.Unlock()
	return f.SetNow(ctx)
}

// Ready reports whether the last setting succeeded, and why not when it did not.
func (f *Firewall) Ready() (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ready, f.reason
}

// Run sets the table until ctx ends. It logs a change of state, not every attempt: an agent
// without CAP_NET_ADMIN says so once, not every 30 seconds.
func (f *Firewall) Run(ctx context.Context) {
	f.keep(ctx, f.Interval, func(ctx context.Context) { f.SetNow(ctx) })
}

// keep calls check at once, whenever the kernel reports a change to the table, and every interval
// (30 seconds when zero), until ctx ends. Notifications that stop, because the kernel dropped
// some, start again a second later, and check runs in between; notifications that cannot start
// are tried again at the next interval.
func (f *Firewall) keep(ctx context.Context, interval time.Duration, check func(context.Context)) {
	if interval <= 0 {
		interval = firewallInterval
	}
	retryAfter := f.watchRetry
	if retryAfter <= 0 {
		retryAfter = time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	changes := f.watch(ctx)
	var retry <-chan time.Time
	for {
		check(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if changes == nil && retry == nil {
				changes = f.watch(ctx)
			}
		case <-retry:
			retry = nil
			changes = f.watch(ctx)
		case _, open := <-changes:
			if !open {
				changes = nil
				retry = time.After(retryAfter)
			}
		}
	}
}

// watch starts the notifications, or returns nil when they cannot start; it logs a change of
// state only.
func (f *Firewall) watch(ctx context.Context) <-chan struct{} {
	watch := f.Watch
	if watch == nil {
		watch = WatchFirewall
	}
	changes, err := watch(ctx)
	f.mu.Lock()
	changed := (err != nil) != f.unwatched
	f.unwatched = err != nil
	f.mu.Unlock()
	if changed && f.Logger != nil {
		if err != nil {
			f.Logger.Warn("mesh firewall changes not watched; the table is checked every 30 seconds only", "error", err)
		} else {
			f.Logger.Info("mesh firewall changes watched again")
		}
	}
	if err != nil {
		return nil
	}
	return changes
}

// SetNow sets the table once and records the outcome; the interface code calls it right before
// it brings shipkeep0 up.
func (f *Firewall) SetNow(ctx context.Context) bool {
	set := f.Set
	if set == nil {
		set = SetFirewall
	}
	f.setting.Lock()
	defer f.setting.Unlock()
	f.mu.Lock()
	private := f.private
	f.mu.Unlock()
	err := set(ctx, private)
	f.mu.Lock()
	changed := (err == nil) != f.ready || (err != nil && f.reason == nil)
	f.ready, f.reason = err == nil, err
	f.mu.Unlock()
	if changed && f.Logger != nil {
		switch {
		case err == nil:
			f.Logger.Info("mesh firewall set", "table", "inet "+FirewallTable)
		case errors.Is(err, syscall.EPERM):
			f.Logger.Warn("mesh firewall not set: the agent lacks CAP_NET_ADMIN; run the server installer with --migrate yes", "error", err)
		default:
			f.Logger.Warn("mesh firewall not set; the private network stays down", "error", err)
		}
	}
	return err == nil
}
