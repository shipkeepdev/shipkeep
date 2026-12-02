package gateway

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	nodecredentials "github.com/shipkeepdev/shipkeep/agent/internal/credentials"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func TestStateReportsRefreshOnChangeAndPeriodicallyWithoutFalseEmptySnapshots(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		current := &agentv1.StateReport{Containers: []*agentv1.ContainerStatus{{Name: "sk-a", State: agentv1.ContainerStatus_STATE_RUNNING}}}
		var failure error
		var mu sync.Mutex
		r := Runner{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Report: func(context.Context) (*agentv1.StateReport, error) {
			mu.Lock()
			defer mu.Unlock()
			return current, failure
		}}
		output := make(chan *agentv1.StateReport, 4)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		done := make(chan struct{})
		go func() { defer close(done); r.reportStates(ctx, 7, output, ticker.C) }()
		first := <-output
		if first.LeaseEpoch != 7 || first.ObservedAt == nil || current.LeaseEpoch != 0 {
			t.Fatal("epoch/timestamp or snapshot ownership violated")
		}
		time.Sleep(29 * time.Second)
		synctest.Wait()
		if len(output) != 0 {
			t.Fatal("unchanged snapshot sent before refresh interval")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		<-output
		mu.Lock()
		current = &agentv1.StateReport{Containers: []*agentv1.ContainerStatus{{Name: "sk-a", State: agentv1.ContainerStatus_STATE_EXITED}}}
		mu.Unlock()
		time.Sleep(time.Second)
		synctest.Wait()
		if (<-output).Containers[0].State != agentv1.ContainerStatus_STATE_EXITED {
			t.Fatal("manual stop not reported")
		}
		mu.Lock()
		failure = errors.New("daemon unavailable")
		mu.Unlock()
		time.Sleep(31 * time.Second)
		synctest.Wait()
		if len(output) != 0 {
			t.Fatal("daemon failure emitted an inventory")
		}
		mu.Lock()
		failure, current = nil, &agentv1.StateReport{}
		mu.Unlock()
		time.Sleep(time.Second)
		synctest.Wait()
		if len((<-output).Containers) != 0 {
			t.Fatal("removal not reported")
		}
		cancel()
		<-done
	})
}

func TestStateReportFailuresLogOncePerOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var logs bytes.Buffer
		var mu sync.Mutex
		failure := errors.New("daemon unavailable")
		r := Runner{Logger: slog.New(slog.NewTextHandler(&logs, nil)), Report: func(context.Context) (*agentv1.StateReport, error) {
			mu.Lock()
			defer mu.Unlock()
			return &agentv1.StateReport{}, failure
		}}
		output := make(chan *agentv1.StateReport, 8)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		done := make(chan struct{})
		go func() { defer close(done); r.reportStates(ctx, 1, output, ticker.C) }()
		time.Sleep(60 * time.Second)
		synctest.Wait()
		mu.Lock()
		failure = nil
		mu.Unlock()
		time.Sleep(2 * time.Second)
		synctest.Wait()
		cancel()
		<-done
		text := logs.String()
		if strings.Count(text, "collection failed") != 1 || strings.Count(text, "collection recovered") != 1 {
			t.Fatalf("unexpected outage logging: %s", text)
		}
	})
}

func TestRunnerTransmitsStateReportsAfterWelcome(t *testing.T) {
	address, server := startGateway(t, true)
	server.reports = make(chan *agentv1.StateReport, 1)
	bundle, err := Enroll(t.Context(), Endpoint{Address: address}, nodecredentials.Fingerprint(server.ca), false, testToken, nil, "test", "")
	if err != nil {
		t.Fatal(err)
	}
	runner := Runner{Endpoint: Endpoint{Address: address}, StateDir: t.TempDir(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Report: func(context.Context) (*agentv1.StateReport, error) { return &agentv1.StateReport{}, nil }}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runner.Run(ctx, bundle) }()
	select {
	case report := <-server.reports:
		if report.LeaseEpoch != bundle.LeaseEpoch || report.ObservedAt == nil {
			t.Fatal("stream lost report metadata")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no state report received")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("reporter did not stop")
	}
}

// A sample that fails or does not fit is skipped, and the next one goes out with the epoch.
func TestMetricsSkipFailedAndOversizedSamples(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		calls := 0
		var logs bytes.Buffer
		r := Runner{Logger: slog.New(slog.NewTextHandler(&logs, nil)), Metrics: func(context.Context) (*agentv1.MetricsReport, error) {
			calls++
			switch calls {
			case 1:
				return nil, errors.New("docker down")
			case 2:
				return &agentv1.MetricsReport{Hosts: []*agentv1.HostMetrics{{Host: strings.Repeat("h", MaxReportBytes)}}}, nil
			}
			return &agentv1.MetricsReport{Node: &agentv1.NodeMetrics{CpuCores: 3}}, nil
		}}
		output := make(chan *agentv1.MetricsReport, 4)
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		done := make(chan struct{})
		go func() { defer close(done); r.reportMetrics(ctx, 9, output, ticker.C) }()
		sample := <-output
		if calls != 3 || sample.GetLeaseEpoch() != 9 || sample.GetNode().GetCpuCores() != 3 {
			t.Fatalf("calls %d, sample %v", calls, sample)
		}
		if strings.Count(logs.String(), "metrics not sampled") != 1 || !strings.Contains(logs.String(), "metrics sampled again") {
			t.Fatalf("logs = %s", logs.String())
		}
		cancel()
		<-done
	})
}
