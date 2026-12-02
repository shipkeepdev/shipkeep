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
	// firewallInterval is how often the table is set again.
	firewallInterval = 30 * time.Second
)

// Firewall keeps the mesh's table in place: it sets it at once, then every 30 seconds, so a table
// removed or changed comes back (ADR 0033, #604). The interface comes up only while Ready.
type Firewall struct {
	// Set writes the table; nil means SetFirewall.
	Set func() error
	// Interval between two settings; zero means 30 seconds.
	Interval time.Duration
	Logger   *slog.Logger

	mu     sync.Mutex
	ready  bool
	reason error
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
	interval := f.Interval
	if interval <= 0 {
		interval = firewallInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		f.SetNow()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// SetNow sets the table once and records the outcome; the interface code calls it right before
// it brings shipkeep0 up.
func (f *Firewall) SetNow() bool {
	set := f.Set
	if set == nil {
		set = SetFirewall
	}
	err := set()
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
