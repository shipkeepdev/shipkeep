package privnet

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

var (
	prodGateway    = netip.MustParseAddr("10.216.56.1")
	stagingGateway = netip.MustParseAddr("10.216.56.33")
	prodContainer  = netip.MustParseAddr("10.216.56.2")
)

// testConfig serves prod (api on this node and another) and staging (its own api).
func testConfig() Config {
	return Config{Environments: []Environment{
		{
			Network: "sk-env-prod", Subnet: netip.MustParsePrefix("10.216.56.0/27"), Gateway: prodGateway, Zone: "prod.shop.internal",
			Names: []Name{{Label: "api", Addresses: []netip.Addr{netip.MustParseAddr("10.216.56.2"), netip.MustParseAddr("10.216.8.5")}}},
		},
		{
			Network: "sk-env-staging", Subnet: netip.MustParsePrefix("10.216.56.32/27"), Gateway: stagingGateway, Zone: "staging.shop.internal",
			Names: []Name{{Label: "api", Addresses: []netip.Addr{netip.MustParseAddr("10.216.56.34")}}},
		},
	}}
}

func query(t *testing.T, name string, kind dnsmessage.Type, options ...func(*dnsmessage.Header)) []byte {
	t.Helper()
	header := dnsmessage.Header{ID: 0x1234, RecursionDesired: true}
	for _, option := range options {
		option(&header)
	}
	builder := dnsmessage.NewBuilder(nil, header)
	must(t, builder.StartQuestions())
	must(t, builder.Question(dnsmessage.Question{Name: dnsmessage.MustNewName(name), Type: kind, Class: dnsmessage.ClassINET}))
	message, err := builder.Finish()
	must(t, err)
	return message
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type parsed struct {
	header  dnsmessage.Header
	answers []netip.Addr
}

func parse(t *testing.T, message []byte) parsed {
	t.Helper()
	var parser dnsmessage.Parser
	header, err := parser.Start(message)
	must(t, err)
	must(t, parser.SkipAllQuestions())
	result := parsed{header: header}
	for {
		resource, err := parser.Answer()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			return result
		}
		must(t, err)
		a, ok := resource.Body.(*dnsmessage.AResource)
		if !ok || resource.Header.TTL != nameTTL {
			t.Fatalf("answer %+v", resource)
		}
		result.answers = append(result.answers, netip.AddrFrom4(a.A))
	}
}

func testAnswerer() *Answerer {
	answerer := &Answerer{}
	answerer.Use(testConfig())
	return answerer
}

func ask(t *testing.T, answerer *Answerer, gateway, source netip.Addr, message []byte) parsed {
	t.Helper()
	answer, ok := answerer.Answer(context.Background(), gateway, source, message, false)
	if !ok {
		t.Fatal("no reply")
	}
	return parse(t, answer)
}

func TestAnswererGivesAnEnvironmentItsOwnNames(t *testing.T) {
	answerer := testAnswerer()
	for _, name := range []string{"api.prod.shop.internal.", "API.Prod.Shop.Internal."} {
		got := ask(t, answerer, prodGateway, prodContainer, query(t, name, dnsmessage.TypeA))
		if got.header.RCode != dnsmessage.RCodeSuccess || !got.header.Authoritative || got.header.ID != 0x1234 ||
			len(got.answers) != 2 || got.answers[1] != netip.MustParseAddr("10.216.8.5") {
			t.Fatalf("%s: %+v", name, got)
		}
	}
	// The name exists without an IPv6 address.
	if got := ask(t, answerer, prodGateway, prodContainer, query(t, "api.prod.shop.internal.", dnsmessage.TypeAAAA)); got.header.RCode != dnsmessage.RCodeSuccess || len(got.answers) != 0 {
		t.Fatalf("AAAA: %+v", got)
	}
	// Staging's api, from staging, is staging's own.
	if got := ask(t, answerer, stagingGateway, netip.MustParseAddr("10.216.56.34"), query(t, "api.staging.shop.internal.", dnsmessage.TypeA)); len(got.answers) != 1 || got.answers[0] != netip.MustParseAddr("10.216.56.34") {
		t.Fatalf("staging: %+v", got)
	}
}

// ADR 0034: another environment's names look exactly like names that do not exist.
// A name never answers what an A record cannot hold, even if a set ever carried it.
func TestAnswererAnswersOnlyIPv4Addresses(t *testing.T) {
	config := testConfig()
	config.Environments[0].Names[0].Addresses = []netip.Addr{
		netip.MustParseAddr("fd00::2"), {}, netip.MustParseAddr("::ffff:10.216.56.3"), netip.MustParseAddr("10.216.56.2"),
	}
	answerer := &Answerer{}
	answerer.Use(config)
	got := ask(t, answerer, prodGateway, prodContainer, query(t, "api.prod.shop.internal.", dnsmessage.TypeA))
	if len(got.answers) != 2 || got.answers[0] != netip.MustParseAddr("10.216.56.3") || got.answers[1] != netip.MustParseAddr("10.216.56.2") {
		t.Fatalf("answers %v", got.answers)
	}
}

func TestAnswererHidesOtherEnvironmentsNames(t *testing.T) {
	answerer := testAnswerer()
	for _, name := range []string{"api.staging.shop.internal.", "db.prod.shop.internal.", "x.api.prod.shop.internal.", "prod.shop.internal.", "internal.", "api.prod.other.internal."} {
		got := ask(t, answerer, prodGateway, prodContainer, query(t, name, dnsmessage.TypeA))
		if got.header.RCode != dnsmessage.RCodeNameError || len(got.answers) != 0 {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestAnswererRefusesWhatItDoesNotServe(t *testing.T) {
	answerer := testAnswerer()
	a := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	cases := map[string]struct {
		gateway, source netip.Addr
		message         []byte
		code            dnsmessage.RCode
	}{
		"a source outside the subnet": {prodGateway, netip.MustParseAddr("10.216.56.40"), a, dnsmessage.RCodeRefused},
		"a source of another node":    {prodGateway, netip.MustParseAddr("10.216.8.5"), a, dnsmessage.RCodeRefused},
		"a gateway it does not serve": {netip.MustParseAddr("10.216.56.65"), netip.MustParseAddr("10.216.56.66"), a, dnsmessage.RCodeRefused},
		"ANY":                         {prodGateway, prodContainer, query(t, "api.prod.shop.internal.", dnsmessage.TypeALL), dnsmessage.RCodeRefused},
		"a zone transfer":             {prodGateway, prodContainer, query(t, "prod.shop.internal.", dnsmessage.TypeAXFR), dnsmessage.RCodeRefused},
		"an incremental transfer":     {prodGateway, prodContainer, query(t, "prod.shop.internal.", dnsmessage.Type(251)), dnsmessage.RCodeRefused},
		"an update": {prodGateway, prodContainer, query(t, "prod.shop.internal.", dnsmessage.TypeA, func(h *dnsmessage.Header) {
			h.OpCode = 5
		}), dnsmessage.RCodeNotImplemented},
		"a forwarded name without a forwarder": {prodGateway, prodContainer, query(t, "example.com.", dnsmessage.TypeA), dnsmessage.RCodeRefused},
	}
	for name, c := range cases {
		if got := ask(t, answerer, c.gateway, c.source, c.message); got.header.RCode != c.code || len(got.answers) != 0 {
			t.Errorf("%s: %+v", name, got)
		}
	}
	// Two questions are malformed; a response, or bytes that are no message, get nothing back.
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: 7})
	must(t, builder.StartQuestions())
	for range 2 {
		must(t, builder.Question(dnsmessage.Question{Name: dnsmessage.MustNewName("api.prod.shop.internal."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}))
	}
	two, err := builder.Finish()
	must(t, err)
	if got := ask(t, answerer, prodGateway, prodContainer, two); got.header.RCode != dnsmessage.RCodeFormatError {
		t.Errorf("two questions: %+v", got)
	}
	response := query(t, "api.prod.shop.internal.", dnsmessage.TypeA, func(h *dnsmessage.Header) { h.Response = true })
	for name, message := range map[string][]byte{"a response": response, "garbage": []byte("\x00\x01not dns"), "empty": nil} {
		if _, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false); ok {
			t.Errorf("%s got a reply", name)
		}
	}
}

func TestAnswererForwardsOtherNames(t *testing.T) {
	answerer := testAnswerer()
	var forwarded []byte
	answerer.Forward = func(_ context.Context, message []byte, tcp bool) ([]byte, error) {
		forwarded = message
		if tcp {
			return nil, errors.New("no TCP here")
		}
		return []byte("upstream answer"), nil
	}
	message := query(t, "example.com.", dnsmessage.TypeA)
	if answer, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false); !ok || string(answer) != "upstream answer" || string(forwarded) != string(message) {
		t.Fatalf("forwarded %q, answer %q", forwarded, answer)
	}
	answer, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, true)
	if got := parse(t, answer); !ok || got.header.RCode != dnsmessage.RCodeServerFailure {
		t.Fatalf("a failed forward: %+v", got)
	}
	// A source outside the subnet never reaches the host's resolvers.
	forwarded = nil
	_, _ = answerer.Answer(context.Background(), prodGateway, netip.MustParseAddr("10.216.56.40"), message, false)
	if forwarded != nil {
		t.Fatal("a refused source was forwarded")
	}
}

func TestAnswererLimitsEachSource(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	answerer := testAnswerer()
	answerer.Now = func() time.Time { return now }
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	for range burst {
		if _, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false); !ok {
			t.Fatal("dropped within the burst")
		}
	}
	if _, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false); ok {
		t.Fatal("answered past the burst")
	}
	// Another container keeps its own budget.
	if _, ok := answerer.Answer(context.Background(), prodGateway, netip.MustParseAddr("10.216.56.3"), message, false); !ok {
		t.Fatal("one source's burst stopped another")
	}
	now = now.Add(time.Second)
	for range queriesPerSecond {
		if _, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false); !ok {
			t.Fatal("dropped after a second's refill")
		}
	}
}

func TestAnswererTruncatesALargeAnswerOverUDP(t *testing.T) {
	config := testConfig()
	many := make([]netip.Addr, 0, MaxAddresses)
	for index := range MaxAddresses {
		many = append(many, netip.MustParseAddr(fmt.Sprintf("10.216.%d.%d", 8+index/29, 2+index%29)))
	}
	config.Environments[0].Names[0].Addresses = many
	answerer := &Answerer{}
	answerer.Use(config)
	message := query(t, "api.prod.shop.internal.", dnsmessage.TypeA)
	if got := ask(t, answerer, prodGateway, prodContainer, message); !got.header.Truncated || len(got.answers) != 0 {
		t.Fatalf("UDP without EDNS: %+v", got)
	}
	answer, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, true)
	if got := parse(t, answer); !ok || got.header.Truncated || len(got.answers) != MaxAddresses {
		t.Fatalf("TCP: %+v", got)
	}
	// An EDNS client that takes 1232 bytes gets them all over UDP.
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: 9})
	must(t, builder.StartQuestions())
	must(t, builder.Question(dnsmessage.Question{Name: dnsmessage.MustNewName("api.prod.shop.internal."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}))
	must(t, builder.StartAdditionals())
	var opt dnsmessage.ResourceHeader
	must(t, opt.SetEDNS0(1232, dnsmessage.RCodeSuccess, false))
	must(t, builder.OPTResource(opt, dnsmessage.OPTResource{}))
	edns, err := builder.Finish()
	must(t, err)
	if got := ask(t, answerer, prodGateway, prodContainer, edns); got.header.Truncated || len(got.answers) != MaxAddresses {
		t.Fatalf("EDNS 1232: %+v", got)
	}
}

// A forwarded answer larger than the client takes over UDP comes back truncated, as an internal
// name's does; over TCP it comes back whole.
func TestAnswererTruncatesALargeForwardedAnswerOverUDP(t *testing.T) {
	answerer := testAnswerer()
	large := make([]byte, 2000)
	answerer.Forward = func(context.Context, []byte, bool) ([]byte, error) { return large, nil }
	message := query(t, "example.com.", dnsmessage.TypeTXT)
	answer, ok := answerer.Answer(context.Background(), prodGateway, prodContainer, message, false)
	if got := parse(t, answer); !ok || !got.header.Truncated || len(answer) > classicUDP {
		t.Fatalf("over UDP: %d bytes, %+v", len(answer), got.header)
	}
	if answer, _ := answerer.Answer(context.Background(), prodGateway, prodContainer, message, true); len(answer) != len(large) {
		t.Fatalf("over TCP: %d bytes", len(answer))
	}
}
