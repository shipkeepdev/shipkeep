package privnet

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

const (
	// dnsPort is where containers ask, on their network's gateway.
	dnsPort = 53
	// maxResolvers is how many name servers a resolv.conf may list (resolv.conf(5)).
	maxResolvers = 3
	// forwardTimeout bounds one exchange with a host resolver.
	forwardTimeout = 2 * time.Second
	// forwardBudget bounds a forwarded query, every resolver tried included: under the 5 seconds
	// glibc and musl wait before they ask again.
	forwardBudget = 4 * time.Second
	// maxForwards bounds the queries one gateway forwards at once over UDP, and
	// maxForwardsPerSource one container's share of them. Internal names never wait on these.
	maxForwards          = 64
	maxForwardsPerSource = 8
	// maxInFlight bounds the TCP connections one gateway serves at once, and maxTCPPerSource one
	// container's share: a /27's 29 containers cannot hold them all.
	maxInFlight     = 64
	maxTCPPerSource = 2
	// tcpIdle closes a TCP connection that sends nothing for this long.
	tcpIdle = 10 * time.Second
	// listenRetry is how often a gateway whose bridge does not exist yet is tried again.
	listenRetry = 10 * time.Second
)

var errNoResolver = errors.New("no host resolver answered")

// ReadResolvers reads the name servers of a resolv.conf, at most three, on port 53. Only a regular
// file is read, opened without blocking: a FIFO or a device there is refused at once rather than
// waited on.
func ReadResolvers(path string) ([]netip.AddrPort, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0) //nolint:gosec // the host's resolver configuration, never remote input
	if err != nil {
		return nil, fmt.Errorf("read the host's resolvers: %w", err)
	}
	defer file.Close() //nolint:errcheck // read-only file
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("read the host's resolvers: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("the host's resolv.conf is not a regular file")
	}
	var servers []netip.AddrPort
	scanner := bufio.NewScanner(io.LimitReader(file, 64<<10))
	for scanner.Scan() && len(servers) < maxResolvers {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		if address, err := netip.ParseAddr(fields[1]); err == nil && address.Zone() == "" {
			servers = append(servers, netip.AddrPortFrom(address.Unmap(), dnsPort))
		}
	}
	if len(servers) == 0 {
		return nil, errors.New("the host's resolv.conf lists no name server")
	}
	return servers, nil
}

// Upstreams forwards queries to the host's resolvers, one after the other.
type Upstreams struct {
	Servers []netip.AddrPort
	// Timeout bounds one exchange; zero means two seconds.
	Timeout time.Duration
	// Budget bounds the whole query, every resolver tried; zero means four seconds.
	Budget time.Duration
}

// Forward implements Forward: the query goes out under an id of its own, and only an answer to
// that id and that question comes back, under the query's id.
func (u Upstreams) Forward(ctx context.Context, query []byte, tcp bool) ([]byte, error) {
	if len(query) < 12 {
		return nil, errors.New("query shorter than its header")
	}
	timeout := u.Timeout
	if timeout <= 0 {
		timeout = forwardTimeout
	}
	budget := u.Budget
	if budget <= 0 {
		budget = forwardBudget
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	for _, server := range u.Servers {
		if ctx.Err() != nil {
			break
		}
		// A fresh id, never the client's: an answer to the client's own guess is no answer.
		outgoing := append([]byte(nil), query...)
		for bytes.Equal(outgoing[:2], query[:2]) {
			if _, err := rand.Read(outgoing[:2]); err != nil {
				return nil, fmt.Errorf("draw a query id: %w", err)
			}
		}
		answer, err := exchange(ctx, server, outgoing, tcp, timeout)
		if err != nil || !answers(outgoing, answer) {
			continue
		}
		copy(answer[:2], query[:2])
		return answer, nil
	}
	return nil, errNoResolver
}

func exchange(ctx context.Context, server netip.AddrPort, query []byte, tcp bool, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	network := "udp"
	if tcp {
		network = "tcp"
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, network, server.String())
	if err != nil {
		return nil, fmt.Errorf("reach a host resolver: %w", err)
	}
	defer conn.Close() //nolint:errcheck // one exchange
	// A caller that gives up ends the exchange at once, not at its deadline.
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	if !tcp {
		if _, err := conn.Write(query); err != nil {
			return nil, fmt.Errorf("ask a host resolver: %w", err)
		}
		buffer := make([]byte, 65535)
		n, err := conn.Read(buffer)
		if err != nil {
			return nil, fmt.Errorf("read a host resolver's answer: %w", err)
		}
		return buffer[:n], nil
	}
	if _, err := conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(query))), query...)); err != nil { //nolint:gosec // a DNS message fits 16 bits
		return nil, fmt.Errorf("ask a host resolver: %w", err)
	}
	return readTCPMessage(conn)
}

// answers reports whether answer is a response to query: the same id and the same question.
func answers(query, answer []byte) bool {
	var asked, answered dnsmessage.Parser
	queryHeader, err := asked.Start(query)
	if err != nil {
		return false
	}
	answerHeader, err := answered.Start(answer)
	if err != nil || !answerHeader.Response || answerHeader.ID != queryHeader.ID {
		return false
	}
	questions, err := asked.AllQuestions()
	if err != nil {
		return false
	}
	replied, err := answered.AllQuestions()
	if err != nil || len(replied) != len(questions) {
		return false
	}
	for index, question := range questions {
		if !strings.EqualFold(question.Name.String(), replied[index].Name.String()) ||
			question.Type != replied[index].Type || question.Class != replied[index].Class {
			return false
		}
	}
	return true
}

func readTCPMessage(conn net.Conn) ([]byte, error) {
	var length [2]byte
	if _, err := io.ReadFull(conn, length[:]); err != nil {
		return nil, fmt.Errorf("read a DNS message's length: %w", err)
	}
	message := make([]byte, binary.BigEndian.Uint16(length[:]))
	if _, err := io.ReadFull(conn, message); err != nil {
		return nil, fmt.Errorf("read a DNS message: %w", err)
	}
	return message, nil
}

// Server listens on every gateway its Answerer serves, UDP and TCP, and keeps up with the set: a
// gateway whose bridge does not exist yet is tried again, one whose listener stopped on an error
// is listened on again, and one that left is closed. It needs CAP_NET_BIND_SERVICE for port 53.
type Server struct {
	Answerer *Answerer
	// Port is where it listens; zero means 53.
	Port   uint16
	Logger *slog.Logger
	// Retry is how often a gateway that cannot be listened on is tried again; zero means ten
	// seconds.
	Retry time.Duration

	mu      sync.Mutex
	wake    chan struct{}
	running map[netip.Addr]*listener
	failing map[netip.Addr]bool
	// streams wraps each TCP listener, in tests; nil keeps it.
	streams func(net.Listener) net.Listener
}

// listener is one gateway's pair of sockets.
type listener struct {
	stop context.CancelFunc
	// since is when it started: one that served a while is listened on again at once when it
	// stops, one that failed at once waits for the next check, so a failing gateway never spins.
	since time.Time
}

// relistenAfter is how long a listener must have served to be listened on again at once.
const relistenAfter = time.Second

// busyWarningEvery bounds how often a gateway logs accepts that fail for want of resources.
const busyWarningEvery = time.Minute

// outOfResources reports whether an accept failed for want of descriptors or memory, which passes.
func outOfResources(err error) bool {
	return errors.Is(err, syscall.EMFILE) || errors.Is(err, syscall.ENFILE) ||
		errors.Is(err, syscall.ENOBUFS) || errors.Is(err, syscall.ENOMEM) || errors.Is(err, syscall.ECONNABORTED)
}

// limiter bounds what runs at once, in all and per source.
type limiter struct {
	mu        sync.Mutex
	total     int
	perSource map[netip.Addr]int
	max, each int
}

func newLimiter(total, each int) *limiter {
	return &limiter{perSource: map[netip.Addr]int{}, max: total, each: each}
}

// take reserves a place for source, false when there is none.
func (l *limiter) take(source netip.Addr) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.total >= l.max || l.perSource[source] >= l.each {
		return false
	}
	l.total++
	l.perSource[source]++
	return true
}

func (l *limiter) release(source netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.total--
	if l.perSource[source]--; l.perSource[source] <= 0 {
		delete(l.perSource, source)
	}
}

// Sync asks Run to listen on the Answerer's gateways now.
func (s *Server) Sync() {
	s.mu.Lock()
	if s.wake == nil {
		s.wake = make(chan struct{}, 1)
	}
	wake := s.wake
	s.mu.Unlock()
	select {
	case wake <- struct{}{}:
	default:
	}
}

// Run listens until ctx ends. Every listener stops with it.
func (s *Server) Run(ctx context.Context) {
	s.mu.Lock()
	if s.wake == nil {
		s.wake = make(chan struct{}, 1)
	}
	wake := s.wake
	s.mu.Unlock()
	retry := s.Retry
	if retry <= 0 {
		retry = listenRetry
	}
	ticker := time.NewTicker(retry)
	defer ticker.Stop()
	for {
		s.sync(ctx)
		select {
		case <-ctx.Done():
			s.mu.Lock()
			for _, listening := range s.running {
				listening.stop()
			}
			s.running = nil
			s.mu.Unlock()
			return
		case <-ticker.C:
		case <-wake:
		}
	}
}

// Listening are the gateways it listens on.
func (s *Server) Listening() []netip.Addr {
	s.mu.Lock()
	defer s.mu.Unlock()
	gateways := make([]netip.Addr, 0, len(s.running))
	for gateway := range s.running {
		gateways = append(gateways, gateway)
	}
	return gateways
}

func (s *Server) sync(ctx context.Context) {
	wanted := map[netip.Addr]bool{}
	for _, gateway := range s.Answerer.Gateways() {
		wanted[gateway] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running == nil {
		s.running, s.failing = map[netip.Addr]*listener{}, map[netip.Addr]bool{}
	}
	for gateway, listening := range s.running {
		if !wanted[gateway] {
			listening.stop()
			delete(s.running, gateway)
		}
	}
	for gateway := range wanted {
		if _, ok := s.running[gateway]; ok {
			continue
		}
		listening, err := s.listen(ctx, gateway)
		if err != nil {
			// The bridge comes with the environment's network: say it once, try again later.
			if !s.failing[gateway] && s.Logger != nil {
				s.Logger.Warn("internal DNS not listening on a gateway yet", "gateway", gateway.String(), "error", err)
			}
			s.failing[gateway] = true
			continue
		}
		delete(s.failing, gateway)
		s.running[gateway] = listening
	}
}

func (s *Server) listen(ctx context.Context, gateway netip.Addr) (*listener, error) {
	port := s.Port
	if port == 0 {
		port = dnsPort
	}
	address := netip.AddrPortFrom(gateway, port).String()
	var config net.ListenConfig
	packets, err := config.ListenPacket(ctx, "udp4", address)
	if err != nil {
		return nil, fmt.Errorf("listen on UDP: %w", err)
	}
	stream, err := config.Listen(ctx, "tcp4", address)
	if err != nil {
		_ = packets.Close()
		return nil, fmt.Errorf("listen on TCP: %w", err)
	}
	if s.streams != nil {
		stream = s.streams(stream)
	}
	ctx, stop := context.WithCancel(ctx)
	listening := &listener{stop: stop, since: time.Now()}
	go func() {
		<-ctx.Done()
		_ = packets.Close()
		_ = stream.Close()
	}()
	// A serve loop that ends on its own leaves the gateway to the next check, which listens again.
	lost := func(transport string, err error) {
		if ctx.Err() != nil {
			return
		}
		stop()
		// Closed here, not later by the goroutine waiting on ctx: listening again needs the port.
		_ = packets.Close()
		_ = stream.Close()
		s.mu.Lock()
		if s.running[gateway] == listening {
			delete(s.running, gateway)
		}
		s.mu.Unlock()
		if s.Logger != nil {
			s.Logger.Warn("internal DNS stopped listening on a gateway; it listens again",
				"gateway", gateway.String(), "transport", transport, "error", err)
		}
		if time.Since(listening.since) >= relistenAfter {
			s.Sync()
		}
	}
	go func() { lost("udp", s.serveUDP(ctx, gateway, packets)) }()
	go func() { lost("tcp", s.serveTCP(ctx, gateway, stream)) }()
	return listening, nil
}

// serveUDP answers internal names at once, and forwards the rest in a pool of their own, so a slow
// host resolver never delays an internal name.
func (s *Server) serveUDP(ctx context.Context, gateway netip.Addr, conn net.PacketConn) error {
	udp, ok := conn.(*net.UDPConn)
	if !ok {
		return errors.New("not a UDP socket")
	}
	forwards := newLimiter(maxForwards, maxForwardsPerSource)
	buffer := make([]byte, 65535)
	for {
		n, source, err := udp.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return fmt.Errorf("read: %w", err)
		}
		from := source.Addr().Unmap()
		answer, forward, ok := s.Answerer.local(gateway, from, buffer[:n], false)
		switch {
		case forward == nil:
			if ok {
				_, _ = udp.WriteToUDPAddrPort(answer, source)
			}
		case !forwards.take(from):
			// Too many forwarded at once: the client hears so at once.
			_, _ = udp.WriteToUDPAddrPort(forward.failed(), source)
		default:
			query := append([]byte(nil), buffer[:n]...)
			go func() {
				defer forwards.release(from)
				_, _ = udp.WriteToUDPAddrPort(s.Answerer.forwarded(ctx, forward, query, false), source)
			}()
		}
	}
}

// serveTCP serves the containers of the gateway's subnet only, each with at most two connections.
// An accept that fails for want of resources is tried again, the UDP socket serving meanwhile.
func (s *Server) serveTCP(ctx context.Context, gateway netip.Addr, stream net.Listener) error {
	connections := newLimiter(maxInFlight, maxTCPPerSource)
	var delay time.Duration
	var warned time.Time
	for {
		conn, err := stream.Accept()
		if err != nil {
			if !outOfResources(err) {
				return fmt.Errorf("accept: %w", err)
			}
			// Said at most once a minute, even when accepts keep failing and succeeding in turn:
			// the agent may be leaking descriptors.
			if time.Since(warned) >= busyWarningEvery && s.Logger != nil {
				warned = time.Now()
				s.Logger.Warn("internal DNS cannot accept TCP connections on a gateway for want of resources; it tries again",
					"gateway", gateway.String(), "error", err)
			}
			delay = min(max(2*delay, 5*time.Millisecond), time.Second)
			select {
			case <-ctx.Done():
				return fmt.Errorf("accept: %w", ctx.Err())
			case <-time.After(delay):
			}
			continue
		}
		delay = 0
		source, err := netip.ParseAddrPort(conn.RemoteAddr().String())
		if err != nil || !s.Answerer.Serves(gateway, source.Addr()) || !connections.take(source.Addr().Unmap()) {
			_ = conn.Close()
			continue
		}
		go func() {
			defer connections.release(source.Addr().Unmap())
			defer conn.Close() //nolint:errcheck // closed once the client stops asking
			// The gateway leaving or the server stopping closes the connection at once.
			stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
			defer stop()
			for ctx.Err() == nil {
				_ = conn.SetDeadline(time.Now().Add(tcpIdle))
				query, err := readTCPMessage(conn)
				if err != nil {
					return
				}
				answer, ok := s.Answerer.Answer(ctx, gateway, source.Addr(), query, true)
				if !ok {
					return
				}
				if _, err := conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(answer))), answer...)); err != nil { //nolint:gosec // a DNS message fits 16 bits
					return
				}
			}
		}()
	}
}
