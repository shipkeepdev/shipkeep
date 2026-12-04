package privnet

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sync"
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

// A gateway whose bridge does not exist yet is tried again, without listening anywhere else.
func TestServerWaitsForAGatewayItCannotListenOnYet(t *testing.T) {
	answerer := &Answerer{}
	answerer.Use(Config{Environments: []Environment{{Subnet: netip.MustParsePrefix("192.0.2.0/27"), Gateway: netip.MustParseAddr("192.0.2.1"), Zone: "prod.shop.internal"}}})
	server := &Server{Answerer: answerer, Port: freePort(t), Retry: 20 * time.Millisecond}
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	server.Run(ctx)
	if len(server.Listening()) != 0 {
		t.Fatal("listened on an address the host does not have")
	}
}
