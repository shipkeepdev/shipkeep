// Package intentlock serializes, per managed container, a change of its recorded intent with the
// Docker effect that goes with it (#678). A lifecycle action, the disk budget watcher and the
// reconciler each hold a container's lock while they read or write its intent and start, stop or
// remove it: none acts on an intent that another one changed since it read it.
package intentlock

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

// Locks holds one lock per container name. The zero value is ready; a nil *Locks locks nothing,
// for callers that run alone, such as tests.
type Locks struct {
	mu   sync.Mutex
	held map[string]*entry
	// copied names what a copy reads or writes now (ADR 0038).
	copied map[string]bool
}

// ErrCopying refuses what would disturb a backup or a restore.
var ErrCopying = errors.New("a backup or a restore of it is running")

type entry struct {
	// slot holds one token while the lock is taken.
	slot chan struct{}
	// users counts the holder and the waiters: the entry goes once none is left.
	users int
}

// Lock waits until the lock of name is free, or ctx ends, and returns its release, which may be
// called more than once.
func (l *Locks) Lock(ctx context.Context, name string) (func(), error) {
	if l == nil {
		return func() {}, nil
	}
	l.mu.Lock()
	if l.held == nil {
		l.held = map[string]*entry{}
	}
	e := l.held[name]
	if e == nil {
		e = &entry{slot: make(chan struct{}, 1)}
		l.held[name] = e
	}
	e.users++
	l.mu.Unlock()
	select {
	case e.slot <- struct{}{}:
	case <-ctx.Done():
		l.leave(name, e)
		return nil, fmt.Errorf("wait for the intent lock of %s: %w", name, ctx.Err())
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			<-e.slot
			l.leave(name, e)
		})
	}, nil
}

// Copy marks name as being copied until its release, which may be called more than once (ADR
// 0038). It waits for the lock, and does not keep it: a copy lasts hours, during which the
// reconciler still restarts the server's containers, one after the other. Whoever stops or removes
// name asks Copying under the lock, so it acts before the copy begins or not at all.
func (l *Locks) Copy(ctx context.Context, name string) (func(), error) {
	if l == nil {
		return func() {}, nil
	}
	release, err := l.Lock(ctx, name)
	if err != nil {
		return nil, err
	}
	defer release()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.copied[name] {
		return nil, ErrCopying
	}
	if l.copied == nil {
		l.copied = map[string]bool{}
	}
	l.copied[name] = true
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			delete(l.copied, name)
		})
	}, nil
}

// Copying reports whether name is being copied. The answer holds while the caller has its lock.
func (l *Locks) Copying(name string) bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.copied[name]
}

// leave drops a holder or a waiter, and the entry with the last one.
func (l *Locks) leave(name string, e *entry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e.users--
	if e.users == 0 && l.held[name] == e {
		delete(l.held, name)
	}
}

// size is the number of names with a holder or a waiter, for tests.
func (l *Locks) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.held)
}
