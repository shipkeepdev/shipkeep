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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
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
	// The same name waits: asked to give up at a deadline, it does.
	short, cancelShort := context.WithTimeout(ctx, 20*time.Millisecond)
	_, err = locks.Lock(short, "sk-web-r1-0")
	cancelShort()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the same name was taken twice: %v", err)
	}
	// A waiter gets it once released.
	var waiter sync.WaitGroup
	acquired := make(chan error, 1)
	waiter.Go(func() {
		again, err := locks.Lock(ctx, "sk-web-r1-0")
		if err == nil {
			again()
		}
		acquired <- err
	})
	defer waiter.Wait()
	release()
	release() // a second release changes nothing
	select {
	case err := <-acquired:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for i := range 64 {
		wg.Go(func() {
			name := []string{"sk-a", "sk-b"}[i%2]
			release, err := locks.Lock(ctx, name)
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

// ADR 0038: a copy lasts an hour, so it only marks its container: whoever holds the lock sees the
// mark, and the lock stays free for the reconciler. It never begins inside another's turn.
func TestACopyMarksItsNameAndLeavesTheLockFree(t *testing.T) {
	var locks Locks
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	release, err := locks.Lock(ctx, "sk-db-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	short, cancelShort := context.WithTimeout(ctx, 20*time.Millisecond)
	_, err = locks.Copy(short, "sk-db-r1-0")
	cancelShort()
	if !errors.Is(err, context.DeadlineExceeded) || locks.Copying("sk-db-r1-0") {
		t.Fatalf("a copy began while the name was held: %v", err)
	}
	release()
	done, err := locks.Copy(ctx, "sk-db-r1-0")
	if err != nil || !locks.Copying("sk-db-r1-0") || locks.Copying("sk-web-r1-0") {
		t.Fatalf("marked %v, another %v: %v", locks.Copying("sk-db-r1-0"), locks.Copying("sk-web-r1-0"), err)
	}
	// The lock is free meanwhile, and a second copy of the name is refused.
	again, err := locks.Lock(ctx, "sk-db-r1-0")
	if err != nil {
		t.Fatal(err)
	}
	again()
	if _, err := locks.Copy(ctx, "sk-db-r1-0"); !errors.Is(err, ErrCopying) {
		t.Fatalf("copied twice at once: %v", err)
	}
	done()
	done() // a second release changes nothing
	if locks.Copying("sk-db-r1-0") || locks.size() != 0 {
		t.Fatal("the mark stays after the copy")
	}
	// Without locks, as in tests of one part alone, nothing is ever copied.
	var none *Locks
	if done, err := none.Copy(ctx, "sk-db-r1-0"); err != nil || none.Copying("sk-db-r1-0") {
		t.Fatal(err)
	} else {
		done()
	}
}
