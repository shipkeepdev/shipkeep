package privnet

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func TestReadResolversTakesTheFirstThreeNameServers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	must(t, os.WriteFile(path, []byte("# comment\noptions edns0\nnameserver 127.0.0.53\nnameserver fe80::1%eth0\nnameserver 2001:db8::53\nnameserver not-an-address\nnameserver 192.0.2.1\nnameserver 192.0.2.2\n"), 0o600))
	servers, err := ReadResolvers(path)
	want := []netip.AddrPort{netip.MustParseAddrPort("127.0.0.53:53"), netip.MustParseAddrPort("[2001:db8::53]:53"), netip.MustParseAddrPort("192.0.2.1:53")}
	if err != nil || !slices.Equal(servers, want) {
		t.Fatalf("servers %v, %v", servers, err)
	}
	empty := filepath.Join(t.TempDir(), "empty.conf")
	must(t, os.WriteFile(empty, []byte("search .\n"), 0o600))
	if _, err := ReadResolvers(empty); err == nil {
		t.Fatal("a resolv.conf without name servers was taken")
	}
}

// fakeResolver answers over UDP on loopback with what reply makes of each query.
func fakeResolver(t *testing.T, reply func(query []byte) []byte) netip.AddrPort {
	t.Helper()
	conn, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp4", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buffer := make([]byte, 65535)
		for {
			n, from, err := conn.ReadFrom(buffer)
			if err != nil {
				return
			}
			_, _ = conn.WriteTo(reply(append([]byte(nil), buffer[:n]...)), from)
		}
	}()
	return netip.MustParseAddrPort(conn.LocalAddr().String())
}

// answerTo builds a response to query: its id and question, one address.
func answerTo(t *testing.T, query []byte, id func(uint16) uint16, name string) []byte {
	t.Helper()
	var parser dnsmessage.Parser
	header, err := parser.Start(query)
	must(t, err)
	question, err := parser.Question()
	must(t, err)
	if name != "" {
		question.Name = dnsmessage.MustNewName(name)
	}
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: id(header.ID), Response: true})
	must(t, builder.StartQuestions())
	must(t, builder.Question(question))
	must(t, builder.StartAnswers())
	must(t, builder.AResource(dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{93, 184, 215, 14}}))
	message, err := builder.Finish()
	must(t, err)
	return message
}

func TestUpstreamsForwardUnderAnIDOfTheirOwn(t *testing.T) {
	same := func(id uint16) uint16 { return id }
	var mu sync.Mutex
	var seen []uint16
	good := fakeResolver(t, func(query []byte) []byte {
		mu.Lock()
		seen = append(seen, binary.BigEndian.Uint16(query[:2]))
		mu.Unlock()
		return answerTo(t, query, same, "")
	})
	message := query(t, "example.com.", dnsmessage.TypeA)
	answer, err := Upstreams{Servers: []netip.AddrPort{good}}.Forward(t.Context(), message, false)
	mu.Lock()
	asked := slices.Clone(seen)
	mu.Unlock()
	if err != nil || len(asked) != 1 {
		t.Fatalf("forward: %v, %d queries", err, len(asked))
	}
	if asked[0] == 0x1234 {
		t.Fatal("the resolver was asked under the client's own id")
	}
	var parser dnsmessage.Parser
	if header, err := parser.Start(answer); err != nil || header.ID != 0x1234 {
		t.Fatalf("the client's id did not come back: %+v %v", header, err)
	}
	// An answer under another id, or to another question, is no answer; the next server is asked.
	wrongID := fakeResolver(t, func(query []byte) []byte { return answerTo(t, query, func(id uint16) uint16 { return id + 1 }, "") })
	wrongName := fakeResolver(t, func(query []byte) []byte { return answerTo(t, query, same, "evil.example.") })
	if _, err := (Upstreams{Servers: []netip.AddrPort{wrongID, wrongName}, Timeout: 500 * time.Millisecond}).Forward(t.Context(), message, false); err == nil {
		t.Fatal("a mismatched answer was taken")
	}
	if _, err := (Upstreams{Servers: []netip.AddrPort{wrongID, good}}).Forward(t.Context(), message, false); err != nil {
		t.Fatalf("the second server was not asked: %v", err)
	}
	if _, err := (Upstreams{Servers: []netip.AddrPort{good}}).Forward(t.Context(), []byte{1, 2}, false); err == nil {
		t.Fatal("a query shorter than its header was sent")
	}
}

func freePort(t *testing.T) uint16 {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp4", "127.0.0.1:0")
	must(t, err)
	port := netip.MustParseAddrPort(listener.Addr().String()).Port()
	_ = listener.Close()
	return port
}

func TestServerAnswersOnEachGatewayOverUDPAndTCP(t *testing.T) {
	answerer := &Answerer{}
	answerer.Use(Config{Environments: []Environment{{
		Subnet: netip.MustParsePrefix("127.0.0.0/27"), Gateway: netip.MustParseAddr("127.0.0.1"), Zone: "prod.shop.internal",
		Names: []Name{{Label: "api", Addresses: []netip.Addr{netip.MustParseAddr("10.216.56.2")}}},
	}}})
	port := freePort(t)
	server := &Server{Answerer: answerer, Port: port, Retry: 50 * time.Millisecond}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { server.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	deadline := time.Now().Add(5 * time.Second)
	for len(server.Listening()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)

	udp, err := (&net.Dialer{}).DialContext(t.Context(), "udp4", address)
	must(t, err)
	defer udp.Close() //nolint:errcheck // test socket
	_ = udp.SetDeadline(time.Now().Add(2 * time.Second))
	_, err = udp.Write(message)
	must(t, err)
	buffer := make([]byte, 512)
	n, err := udp.Read(buffer)
	must(t, err)
	if got := parse(t, buffer[:n]); len(got.answers) != 1 {
		t.Fatalf("UDP: %+v", got)
	}

	tcp, err := (&net.Dialer{}).DialContext(t.Context(), "tcp4", address)
	must(t, err)
	defer tcp.Close() //nolint:errcheck // test socket
	_ = tcp.SetDeadline(time.Now().Add(2 * time.Second))
	_, err = tcp.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...)) //nolint:gosec // a test message, far below 64 KiB
	must(t, err)
	answer, err := readTCPMessage(tcp)
	must(t, err)
	if got := parse(t, answer); len(got.answers) != 1 {
		t.Fatalf("TCP: %+v", got)
	}

	// The environment leaves: so does its listener.
	answerer.Use(Config{})
	server.Sync()
	deadline = time.Now().Add(5 * time.Second)
	for len(server.Listening()) != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(server.Listening()) != 0 {
		t.Fatal("still listening for an environment that left")
	}
}

// loopback serves prod on 127.0.0.0/27, gateway 127.0.0.1, with api at 10.216.56.2.
func loopback() *Answerer {
	answerer := &Answerer{}
	answerer.Use(Config{Environments: []Environment{{
		Subnet: netip.MustParsePrefix("127.0.0.0/27"), Gateway: netip.MustParseAddr("127.0.0.1"), Zone: "prod.shop.internal",
		Names: []Name{{Label: "api", Addresses: []netip.Addr{netip.MustParseAddr("10.216.56.2")}}},
	}}})
	return answerer
}

// start runs server until the test ends.
func start(t *testing.T, server *Server) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { server.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

// eventually waits up to five seconds for condition.
func eventually(condition func() bool) bool {
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if condition() {
			return true
		}
	}
	return condition()
}

// askUDP sends message from source to address and returns the reply.
func askUDP(t *testing.T, source, address string, message []byte) parsed {
	t.Helper()
	dialer := &net.Dialer{LocalAddr: net.UDPAddrFromAddrPort(netip.MustParseAddrPort(source))}
	conn, err := dialer.DialContext(t.Context(), "udp4", address)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	_, err = conn.Write(message)
	must(t, err)
	buffer := make([]byte, 1232)
	n, err := conn.Read(buffer)
	must(t, err)
	return parse(t, buffer[:n])
}

// A gateway that cannot be listened on yet, as before its bridge exists, is tried again until it
// can, and nothing listens meanwhile.
func TestServerWaitsForAGatewayItCannotListenOnYet(t *testing.T) {
	port := freePort(t)
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	taken, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp4", address)
	must(t, err)
	server := &Server{Answerer: loopback(), Port: port, Retry: 20 * time.Millisecond}
	start(t, server)
	time.Sleep(150 * time.Millisecond)
	if len(server.Listening()) != 0 {
		t.Fatal("listening while the address was taken")
	}
	must(t, taken.Close())
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("the gateway was not tried again")
	}
	if got := askUDP(t, "127.0.0.2:0", address, query(t, "api.prod.shop.internal.", dnsmessage.TypeA)); len(got.answers) != 1 {
		t.Fatalf("after waiting: %+v", got)
	}
}

// failingListener fails its first Accept, as one out of file descriptors does.
type failingListener struct {
	net.Listener
}

func (failingListener) Accept() (net.Conn, error) {
	return nil, errors.New("accept tcp: too many open files")
}

// A listener that stops on an error is listened on again at the next check.
func TestServerListensAgainAfterAListenerStops(t *testing.T) {
	port := freePort(t)
	var listeners atomic.Int32
	server := &Server{Answerer: loopback(), Port: port, Retry: 20 * time.Millisecond}
	server.streams = func(stream net.Listener) net.Listener {
		if listeners.Add(1) == 1 {
			return failingListener{stream}
		}
		return stream
	}
	start(t, server)
	if !eventually(func() bool { return listeners.Load() >= 2 && len(server.Listening()) == 1 }) {
		t.Fatalf("listened %d times, listening on %v", listeners.Load(), server.Listening())
	}
	conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp4", netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String())
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	_, err = conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...)) //nolint:gosec // a test message, far below 64 KiB
	must(t, err)
	answer, err := readTCPMessage(conn)
	must(t, err)
	if got := parse(t, answer); len(got.answers) != 1 {
		t.Fatalf("TCP after the restart: %+v", got)
	}
}

// TCP takes only the gateway's own containers, each with at most two connections.
func TestServerBoundsTCPConnections(t *testing.T) {
	port := freePort(t)
	server := &Server{Answerer: loopback(), Port: port, Retry: 20 * time.Millisecond}
	start(t, server)
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("not listening")
	}
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	dial := func(source string) net.Conn {
		t.Helper()
		dialer := &net.Dialer{LocalAddr: net.TCPAddrFromAddrPort(netip.MustParseAddrPort(source))}
		conn, err := dialer.DialContext(t.Context(), "tcp4", address)
		must(t, err)
		t.Cleanup(func() { _ = conn.Close() })
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		return conn
	}
	served := func(conn net.Conn) bool {
		t.Helper()
		if _, err := conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...)); err != nil { //nolint:gosec // a test message, far below 64 KiB
			return false
		}
		answer, err := readTCPMessage(conn)
		return err == nil && len(parse(t, answer).answers) == 1
	}
	// closed reports whether the server closed conn without waiting for a query.
	closed := func(conn net.Conn) bool {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		_, err := conn.Read(make([]byte, 1))
		var timeout net.Error
		return err != nil && (!errors.As(err, &timeout) || !timeout.Timeout())
	}
	if !closed(dial("127.0.0.40:0")) {
		t.Fatal("kept a connection from outside the gateway's subnet")
	}
	first, second := dial("127.0.0.2:0"), dial("127.0.0.2:0")
	if !served(first) || !served(second) {
		t.Fatal("two connections of one container were not served")
	}
	if !closed(dial("127.0.0.2:0")) {
		t.Fatal("kept a third connection of one container")
	}
	if !served(dial("127.0.0.3:0")) {
		t.Fatal("another container was not served")
	}
}

// A slow host resolver holds only forwarded queries, within each container's share: internal names
// and other containers' forwards are answered meanwhile.
func TestServerAnswersInternalNamesWhileForwardsWait(t *testing.T) {
	answerer := loopback()
	release := make(chan struct{})
	var waiting, most atomic.Int32
	answerer.Forward = func(ctx context.Context, message []byte, _ bool) ([]byte, error) {
		var parser dnsmessage.Parser
		header, err := parser.Start(message)
		if err != nil {
			return nil, err
		}
		question, err := parser.Question()
		if err != nil {
			return nil, err
		}
		if question.Name.String() == "slow.example." {
			now := waiting.Add(1)
			defer waiting.Add(-1)
			for current := most.Load(); now > current && !most.CompareAndSwap(current, now); current = most.Load() {
			}
			select {
			case <-release:
			case <-ctx.Done():
			}
			return nil, errNoResolver
		}
		return reply(header, &question, dnsmessage.RCodeSuccess, false), nil
	}
	t.Cleanup(func() { close(release) })
	port := freePort(t)
	server := &Server{Answerer: answerer, Port: port, Retry: 20 * time.Millisecond}
	start(t, server)
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("not listening")
	}
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	slow := query(t, "slow.example.", dnsmessage.TypeA)
	conn, err := (&net.Dialer{LocalAddr: net.UDPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.2:0"))}).DialContext(t.Context(), "udp4", address)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	for range 100 {
		_, err := conn.Write(slow)
		must(t, err)
	}
	if !eventually(func() bool { return waiting.Load() == maxForwardsPerSource }) || most.Load() != maxForwardsPerSource {
		t.Fatalf("%d forwards waiting, at most %d", waiting.Load(), most.Load())
	}
	if got := askUDP(t, "127.0.0.2:0", address, query(t, "api.prod.shop.internal.", dnsmessage.TypeA)); len(got.answers) != 1 {
		t.Fatalf("an internal name while forwards wait: %+v", got)
	}
	if got := askUDP(t, "127.0.0.3:0", address, query(t, "fast.example.", dnsmessage.TypeA)); got.header.RCode != dnsmessage.RCodeSuccess {
		t.Fatalf("another container's forward: %+v", got)
	}
}

// A query that no resolver answers ends within the budget, whatever the number of resolvers.
func TestUpstreamsStopWithinTheirBudget(t *testing.T) {
	servers := make([]netip.AddrPort, 0, maxResolvers)
	for range maxResolvers {
		silent, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp4", "127.0.0.1:0")
		must(t, err)
		t.Cleanup(func() { _ = silent.Close() })
		servers = append(servers, netip.MustParseAddrPort(silent.LocalAddr().String()))
	}
	began := time.Now()
	_, err := (Upstreams{Servers: servers, Timeout: 200 * time.Millisecond, Budget: 300 * time.Millisecond}).Forward(t.Context(), query(t, "example.com.", dnsmessage.TypeA), false)
	if err == nil || time.Since(began) > 500*time.Millisecond {
		t.Fatalf("forward ended after %v: %v", time.Since(began), err)
	}
}

// A caller that gives up ends an exchange with a silent resolver at once, not at its deadline.
func TestUpstreamsStopAsSoonAsTheirCallerGivesUp(t *testing.T) {
	silent, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp4", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { _ = silent.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(100*time.Millisecond, cancel)
	began := time.Now()
	upstreams := Upstreams{Servers: []netip.AddrPort{netip.MustParseAddrPort(silent.LocalAddr().String())}, Timeout: 5 * time.Second, Budget: 5 * time.Second}
	if _, err := upstreams.Forward(ctx, query(t, "example.com.", dnsmessage.TypeA), false); err == nil || time.Since(began) > time.Second {
		t.Fatalf("forward ended after %v: %v", time.Since(began), err)
	}
}

// A TCP connection ends with the server, not tcpIdle later.
func TestServerClosesItsTCPConnectionsWhenItStops(t *testing.T) {
	port := freePort(t)
	server := &Server{Answerer: loopback(), Port: port, Retry: 20 * time.Millisecond}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { server.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("not listening")
	}
	dialer := &net.Dialer{LocalAddr: net.TCPAddrFromAddrPort(netip.MustParseAddrPort("127.0.0.2:0"))}
	conn, err := dialer.DialContext(t.Context(), "tcp4", netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String())
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	// Give the server time to take the connection before it stops.
	time.Sleep(100 * time.Millisecond)
	cancel()
	<-done
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	began := time.Now()
	if _, err := conn.Read(make([]byte, 1)); err == nil || time.Since(began) > time.Second {
		t.Fatalf("the connection outlived the server by %v: %v", time.Since(began), err)
	}
}

// busyListener fails its first Accept for want of descriptors, then accepts as usual.
type busyListener struct {
	net.Listener
	failed atomic.Bool
}

func (l *busyListener) Accept() (net.Conn, error) {
	if l.failed.CompareAndSwap(false, true) {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: os.NewSyscallError("accept4", syscall.EMFILE)}
	}
	return l.Listener.Accept()
}

// An accept that fails for want of descriptors is tried again: the gateway keeps both sockets.
func TestServerAcceptsAgainWhenOutOfDescriptors(t *testing.T) {
	port := freePort(t)
	var listeners atomic.Int32
	logs := &syncBuffer{}
	server := &Server{Answerer: loopback(), Port: port, Retry: time.Hour, Logger: slog.New(slog.NewTextHandler(logs, nil))}
	server.streams = func(stream net.Listener) net.Listener {
		listeners.Add(1)
		return &busyListener{Listener: stream}
	}
	start(t, server)
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("not listening")
	}
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp4", address)
	must(t, err)
	defer conn.Close() //nolint:errcheck // test socket
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	_, err = conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...)) //nolint:gosec // a test message, far below 64 KiB
	must(t, err)
	answer, err := readTCPMessage(conn)
	must(t, err)
	if got := parse(t, answer); len(got.answers) != 1 || listeners.Load() != 1 {
		t.Fatalf("after a busy accept: %+v, %d listeners", got, listeners.Load())
	}
	if said := strings.Count(logs.String(), "for want of resources"); said != 1 {
		t.Fatalf("the busy accept was logged %d times: %s", said, logs.String())
	}
}

// lateListener serves for a while, then stops on an error that is no lack of resources.
type lateListener struct {
	net.Listener
}

func (lateListener) Accept() (net.Conn, error) {
	time.Sleep(relistenAfter + 200*time.Millisecond)
	return nil, errors.New("accept tcp: use of a broken listener")
}

// A listener that served a while is listened on again at once, not at the next check.
func TestServerListensAgainAtOnceAfterAListenerThatServed(t *testing.T) {
	port := freePort(t)
	var listeners atomic.Int32
	server := &Server{Answerer: loopback(), Port: port, Retry: time.Hour}
	server.streams = func(stream net.Listener) net.Listener {
		if listeners.Add(1) == 1 {
			return lateListener{stream}
		}
		return stream
	}
	start(t, server)
	if !eventually(func() bool { return listeners.Load() >= 2 && len(server.Listening()) == 1 }) {
		t.Fatalf("listened %d times within 5 seconds, the next check being an hour away", listeners.Load())
	}
}

// syncBuffer is a log destination the server's goroutines and the test share.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// flappingListener fails every other Accept for want of descriptors, as a node at its limit does.
type flappingListener struct {
	net.Listener
	calls atomic.Int32
}

func (l *flappingListener) Accept() (net.Conn, error) {
	if l.calls.Add(1)%2 == 1 {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: os.NewSyscallError("accept4", syscall.EMFILE)}
	}
	return l.Listener.Accept()
}

// Accepts that fail and succeed in turn log the lack of resources once, not once per failure.
func TestServerLogsAFlappingDescriptorLimitOnce(t *testing.T) {
	port := freePort(t)
	logs := &syncBuffer{}
	server := &Server{Answerer: loopback(), Port: port, Retry: time.Hour, Logger: slog.New(slog.NewTextHandler(logs, nil))}
	server.streams = func(stream net.Listener) net.Listener { return &flappingListener{Listener: stream} }
	start(t, server)
	if !eventually(func() bool { return len(server.Listening()) == 1 }) {
		t.Fatal("not listening")
	}
	address := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port).String()
	for range 5 {
		conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp4", address)
		must(t, err)
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
		_, err = conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...)) //nolint:gosec // a test message, far below 64 KiB
		must(t, err)
		_, err = readTCPMessage(conn)
		must(t, err)
		_ = conn.Close()
	}
	if said := strings.Count(logs.String(), "for want of resources"); said != 1 {
		t.Fatalf("a flapping limit was logged %d times", said)
	}
}
