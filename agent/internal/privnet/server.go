package privnet

import (
	"bufio"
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
	// maxInFlight bounds the queries one gateway answers at once, UDP and TCP each.
	maxInFlight = 64
	// tcpIdle closes a TCP connection that sends nothing for this long.
	tcpIdle = 10 * time.Second
	// listenRetry is how often a gateway whose bridge does not exist yet is tried again.
	listenRetry = 10 * time.Second
)

var errNoResolver = errors.New("no host resolver answered")

// ReadResolvers reads the name servers of a resolv.conf, at most three, on port 53.
func ReadResolvers(path string) ([]netip.AddrPort, error) {
	file, err := os.Open(path) //nolint:gosec // the host's resolver configuration, never remote input
	if err != nil {
		return nil, fmt.Errorf("read the host's resolvers: %w", err)
	}
	defer file.Close() //nolint:errcheck // read-only file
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
	for _, server := range u.Servers {
		outgoing := append([]byte(nil), query...)
		if _, err := rand.Read(outgoing[:2]); err != nil {
			return nil, fmt.Errorf("draw a query id: %w", err)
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
// gateway whose bridge does not exist yet is tried again, and one that left is closed. It needs
// CAP_NET_BIND_SERVICE for port 53.
type Server struct {
	Answerer *Answerer
	// Port is where it listens; zero means 53.
	Port   uint16
	Logger *slog.Logger
	// Retry is how often a gateway that cannot be listened on yet is tried again; zero means ten
	// seconds.
	Retry time.Duration

	mu      sync.Mutex
	wake    chan struct{}
	running map[netip.Addr]context.CancelFunc
	failing map[netip.Addr]bool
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
			for _, stop := range s.running {
				stop()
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
		s.running, s.failing = map[netip.Addr]context.CancelFunc{}, map[netip.Addr]bool{}
	}
	for gateway, stop := range s.running {
		if !wanted[gateway] {
			stop()
			delete(s.running, gateway)
		}
	}
	for gateway := range wanted {
		if _, ok := s.running[gateway]; ok {
			continue
		}
		stop, err := s.listen(ctx, gateway)
		if err != nil {
			// The bridge comes with the environment's network: say it once, try again later.
			if !s.failing[gateway] && s.Logger != nil {
				s.Logger.Warn("internal DNS not listening on a gateway yet", "gateway", gateway.String(), "error", err)
			}
			s.failing[gateway] = true
			continue
		}
		delete(s.failing, gateway)
		s.running[gateway] = stop
	}
}

func (s *Server) listen(ctx context.Context, gateway netip.Addr) (context.CancelFunc, error) {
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
	ctx, stop := context.WithCancel(ctx)
	go func() {
		<-ctx.Done()
		_ = packets.Close()
		_ = stream.Close()
	}()
	go s.serveUDP(ctx, gateway, packets)
	go s.serveTCP(ctx, gateway, stream)
	return stop, nil
}

func (s *Server) serveUDP(ctx context.Context, gateway netip.Addr, conn net.PacketConn) {
	udp, ok := conn.(*net.UDPConn)
	if !ok {
		return
	}
	slots := make(chan struct{}, maxInFlight)
	buffer := make([]byte, 65535)
	for {
		n, source, err := udp.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		select {
		case slots <- struct{}{}:
		default:
			continue // Too many at once: the client asks again.
		}
		query := append([]byte(nil), buffer[:n]...)
		go func() {
			defer func() { <-slots }()
			if answer, ok := s.Answerer.Answer(ctx, gateway, source.Addr(), query, false); ok {
				_, _ = udp.WriteToUDPAddrPort(answer, source)
			}
		}()
	}
}

func (s *Server) serveTCP(ctx context.Context, gateway netip.Addr, listener net.Listener) {
	slots := make(chan struct{}, maxInFlight)
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		select {
		case slots <- struct{}{}:
		default:
			_ = conn.Close()
			continue
		}
		go func() {
			defer func() { <-slots }()
			defer conn.Close() //nolint:errcheck // closed once the client stops asking
			source, err := netip.ParseAddrPort(conn.RemoteAddr().String())
			if err != nil {
				return
			}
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
