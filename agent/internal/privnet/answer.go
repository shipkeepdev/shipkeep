package privnet

import (
	"context"
	"net/netip"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

const (
	// nameTTL is the time to live of an internal name: instances come and go with deployments and
	// failover, so a resolver asks again soon.
	nameTTL = 5
	// classicUDP is the largest UDP answer to a query without EDNS (RFC 1035).
	classicUDP = 512
	// maxUDP caps what an EDNS client may ask for, the size that avoids fragmentation (DNS flag day
	// 2020).
	maxUDP = 1232
	// queriesPerSecond and burst bound the queries of one source address.
	queriesPerSecond = 200
	burst            = 400
)

// Forward sends a query that is not an internal name to the host's resolvers and returns their
// answer, with the query's id. tcp says how the query came.
type Forward func(ctx context.Context, query []byte, tcp bool) ([]byte, error)

// Answerer answers the DNS queries that reach an environment's gateway (ADR 0034): the names of
// that environment for a container inside its subnet, NXDOMAIN for every other name under
// .internal, and the host's resolvers for the rest.
type Answerer struct {
	Forward Forward
	// Now is the clock of the rate limit; nil means time.Now.
	Now func() time.Time

	mu    sync.RWMutex
	views map[netip.Addr]view
	// bucket holds each source's tokens, under limits.
	limits sync.Mutex
	bucket map[netip.Addr]*tokens
}

type view struct {
	subnet netip.Prefix
	zone   string
	names  map[string][]netip.Addr
}

type tokens struct {
	left float64
	at   time.Time
}

// Use makes config's environments the ones the answerer serves.
func (a *Answerer) Use(config Config) {
	views := make(map[netip.Addr]view, len(config.Environments))
	for _, environment := range config.Environments {
		names := make(map[string][]netip.Addr, len(environment.Names))
		for _, name := range environment.Names {
			// Validate keeps only IPv4 container addresses; an A record takes nothing else.
			addresses := make([]netip.Addr, 0, len(name.Addresses))
			for _, address := range name.Addresses {
				if address.Unmap().Is4() {
					addresses = append(addresses, address.Unmap())
				}
			}
			names[name.Label] = addresses
		}
		views[environment.Gateway] = view{subnet: environment.Subnet, zone: environment.Zone, names: names}
	}
	a.mu.Lock()
	a.views = views
	a.mu.Unlock()
}

// Gateways are the addresses the answerer serves.
func (a *Answerer) Gateways() []netip.Addr {
	a.mu.RLock()
	defer a.mu.RUnlock()
	gateways := make([]netip.Addr, 0, len(a.views))
	for gateway := range a.views {
		gateways = append(gateways, gateway)
	}
	return gateways
}

// Serves reports whether source may ask gateway: a gateway the answerer serves, and a source
// inside its subnet.
func (a *Answerer) Serves(gateway, source netip.Addr) bool {
	a.mu.RLock()
	environment, ok := a.views[gateway]
	a.mu.RUnlock()
	return ok && environment.subnet.Contains(source.Unmap())
}

// Answer returns the reply to query, which came from source to gateway over UDP or TCP, and false
// when the query gets no reply at all: not a query, or a source over its rate. A name outside
// .internal waits on the host's resolvers.
func (a *Answerer) Answer(ctx context.Context, gateway, source netip.Addr, query []byte, tcp bool) ([]byte, bool) {
	answer, forward, ok := a.local(gateway, source, query, tcp)
	if forward == nil {
		return answer, ok
	}
	return a.forwarded(ctx, forward, query, tcp), true
}

// forwarding is a query the host's resolvers answer, and what a failure replies.
type forwarding struct {
	header   dnsmessage.Header
	question dnsmessage.Question
	// limit is the largest answer the client takes over UDP, as for an internal name.
	limit int
}

// failed is the reply to a forwarded query that got no answer.
func (f *forwarding) failed() []byte {
	return reply(f.header, &f.question, dnsmessage.RCodeServerFailure, false)
}

// forwarded asks the host's resolvers. Over UDP, an answer larger than the client takes comes back
// truncated, as an internal name's does, and the client asks again over TCP.
func (a *Answerer) forwarded(ctx context.Context, forward *forwarding, query []byte, tcp bool) []byte {
	answer, err := a.Forward(ctx, query, tcp)
	if err != nil {
		return forward.failed()
	}
	if !tcp && len(answer) > forward.limit {
		truncated := forward.header
		truncated.Truncated = true
		return reply(truncated, &forward.question, dnsmessage.RCodeSuccess, false)
	}
	return answer
}

// local answers query without waiting on anything, as Answer does, except for a name the host's
// resolvers answer: then forward says what to ask them.
func (a *Answerer) local(gateway, source netip.Addr, query []byte, tcp bool) ([]byte, *forwarding, bool) {
	var parser dnsmessage.Parser
	header, err := parser.Start(query)
	if err != nil || header.Response {
		return nil, nil, false
	}
	a.mu.RLock()
	environment, ok := a.views[gateway]
	a.mu.RUnlock()
	if !ok || !environment.subnet.Contains(source.Unmap()) {
		// Only the environment's own containers ask here.
		return reply(header, nil, dnsmessage.RCodeRefused, false), nil, true
	}
	if !a.allow(source.Unmap()) {
		return nil, nil, false
	}
	if header.OpCode != 0 {
		return reply(header, nil, dnsmessage.RCodeNotImplemented, false), nil, true
	}
	questions, err := parser.AllQuestions()
	if err != nil || len(questions) != 1 {
		return reply(header, nil, dnsmessage.RCodeFormatError, false), nil, true
	}
	question := questions[0]
	if question.Type == dnsmessage.TypeALL || question.Type == dnsmessage.TypeAXFR || question.Type == dnsmessage.Type(251) { // 251 is IXFR
		return reply(header, &question, dnsmessage.RCodeRefused, false), nil, true
	}
	name := strings.ToLower(question.Name.String())
	if name != "internal." && !strings.HasSuffix(name, ".internal.") {
		if question.Class != dnsmessage.ClassINET || a.Forward == nil {
			return reply(header, &question, dnsmessage.RCodeRefused, false), nil, true
		}
		return nil, &forwarding{header: header, question: question, limit: udpLimit(&parser)}, true
	}
	label, found := strings.CutSuffix(name, "."+environment.zone+".")
	addresses, known := environment.names[label]
	if !found || !known || question.Class != dnsmessage.ClassINET {
		return reply(header, &question, dnsmessage.RCodeNameError, true), nil, true
	}
	if question.Type != dnsmessage.TypeA {
		// The name exists, with no record of that type.
		return reply(header, &question, dnsmessage.RCodeSuccess, true), nil, true
	}
	limit := udpLimit(&parser)
	answer := records(header, question, addresses)
	if !tcp && len(answer) > limit {
		// Too large for this client over UDP: it asks again over TCP.
		truncated := header
		truncated.Truncated = true
		return reply(truncated, &question, dnsmessage.RCodeSuccess, true), nil, true
	}
	return answer, nil, true
}

// allow takes a token of source's bucket.
func (a *Answerer) allow(source netip.Addr) bool {
	now := time.Now
	if a.Now != nil {
		now = a.Now
	}
	at := now()
	a.limits.Lock()
	defer a.limits.Unlock()
	if a.bucket == nil {
		a.bucket = map[netip.Addr]*tokens{}
	}
	bucket, ok := a.bucket[source]
	if !ok {
		// A /27 has 29 containers: the map stays small, and a forged source is dropped before.
		bucket = &tokens{left: burst, at: at}
		a.bucket[source] = bucket
	}
	bucket.left = min(burst, bucket.left+at.Sub(bucket.at).Seconds()*queriesPerSecond)
	bucket.at = at
	if bucket.left < 1 {
		return false
	}
	bucket.left--
	return true
}

// udpLimit is the largest answer the client takes over UDP: what EDNS announces, between the classic
// 512 bytes and the 1232 that avoid fragmentation. parser has read the question.
func udpLimit(parser *dnsmessage.Parser) int {
	if size, ok := ednsSize(parser); ok {
		return max(classicUDP, min(int(size), maxUDP))
	}
	return classicUDP
}

// ednsSize reads the UDP size an EDNS client announces, from the query's additional section.
func ednsSize(parser *dnsmessage.Parser) (dnsmessage.Class, bool) {
	if parser.SkipAllAnswers() != nil || parser.SkipAllAuthorities() != nil {
		return 0, false
	}
	for {
		header, err := parser.AdditionalHeader()
		if err != nil {
			return 0, false
		}
		if header.Type == dnsmessage.TypeOPT {
			return header.Class, true
		}
		if parser.SkipAdditional() != nil {
			return 0, false
		}
	}
}

// reply is an answer without records: the question, when there is one, and the code.
func reply(query dnsmessage.Header, question *dnsmessage.Question, code dnsmessage.RCode, authoritative bool) []byte {
	header := dnsmessage.Header{
		ID: query.ID, Response: true, OpCode: query.OpCode, Authoritative: authoritative,
		Truncated: query.Truncated && code == dnsmessage.RCodeSuccess, RecursionDesired: query.RecursionDesired,
		RecursionAvailable: true, RCode: code,
	}
	builder := dnsmessage.NewBuilder(nil, header)
	if question != nil {
		if builder.StartQuestions() != nil || builder.Question(*question) != nil {
			return nil
		}
	}
	message, err := builder.Finish()
	if err != nil {
		return nil
	}
	return message
}

// records is the authoritative answer of a name's addresses.
func records(query dnsmessage.Header, question dnsmessage.Question, addresses []netip.Addr) []byte {
	header := dnsmessage.Header{ID: query.ID, Response: true, Authoritative: true, RecursionDesired: query.RecursionDesired, RecursionAvailable: true}
	builder := dnsmessage.NewBuilder(nil, header)
	builder.EnableCompression()
	if builder.StartQuestions() != nil || builder.Question(question) != nil || builder.StartAnswers() != nil {
		return nil
	}
	for _, address := range addresses {
		record := dnsmessage.ResourceHeader{Name: question.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: nameTTL}
		if builder.AResource(record, dnsmessage.AResource{A: address.As4()}) != nil {
			return nil
		}
	}
	message, err := builder.Finish()
	if err != nil {
		return nil
	}
	return message
}
