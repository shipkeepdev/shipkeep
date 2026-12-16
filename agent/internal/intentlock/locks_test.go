package intentlock

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestLockExcludesTheSameNameOnly(t *testing.T) {
	var locks Locks
	ctx := context.Background()
	release, err := locks.Lock(ctx, "sk-web-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	// Another name is not held back.
	other, err := locks.Lock(ctx, "sk-api-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	other()
	// The same name waits for the release.
	acquired := make(chan struct{})
	go func() {
		again, err := locks.Lock(ctx, "sk-web-r1-0")
		if err == nil {
			close(acquired)
			again()
		}
	}()
	select {
	case <-acquired:
		t.Fatal("the same name was taken twice")
	case <-time.After(50 * time.Millisecond):
	}
	release()
	release() // a second release changes nothing
	select {
	case <-acquired:
	case <-time.After(time.Second):
		t.Fatal("the waiter never got the lock")
	}
}

func TestLockGivesUpWhenItsContextEnds(t *testing.T) {
	var locks Locks
	release, err := locks.Lock(context.Background(), "sk-web-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := locks.Lock(ctx, "sk-web-r1-0"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("waited past its context: %v", err)
	}
	release()
	// The waiter that gave up holds nothing: the lock is free again, and nothing is left behind.
	again, err := locks.Lock(context.Background(), "sk-web-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	again()
	if locks.size() != 0 {
		t.Fatalf("%d entries left", locks.size())
	}
}

func TestLocksKeepNothingOnceReleased(t *testing.T) {
	var locks Locks
	var wg sync.WaitGroup
	counter := 0
	for i := range 64 {
		wg.Go(func() {
			name := []string{"sk-a", "sk-b"}[i%2]
			release, err := locks.Lock(context.Background(), name)
			if err != nil {
				t.Error(err)
				return
			}
			if name == "sk-a" {
				counter++ // only under sk-a's lock: the race detector would see two at once
			}
			release()
		})
	}
	wg.Wait()
	if counter != 32 || locks.size() != 0 {
		t.Fatalf("counter %d, %d entries left", counter, locks.size())
	}
}

func TestNilLocksLockNothing(t *testing.T) {
	var locks *Locks
	release, err := locks.Lock(context.Background(), "sk-web-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	release()
}
