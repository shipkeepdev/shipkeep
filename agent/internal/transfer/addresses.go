package transfer

import (
	"context"
	"net/url"
	"slices"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/shipkeepdev/shipkeep/lib/secret"
)

const (
	// partsAtOnce is how many addresses are asked for at a time.
	partsAtOnce = 32
	// expiryMargin is kept before the end of an address: a request must start before it.
	expiryMargin = time.Minute
	maxValidity  = time.Hour
)

// refusals are the control plane's answers for what is not a running copy of this server, such as one
// that was cancelled. Asking again changes nothing. Unauthenticated is not one of them: the session's
// certificate is revoked as soon as it is renewed, just before the next session starts.
var refusals = []codes.Code{codes.NotFound, codes.InvalidArgument, codes.PermissionDenied, codes.FailedPrecondition}

// waits are how long a copy waits for what it needs.
type waits struct {
	// resend is the pause before a part is sent again, doubled up to resendMax.
	resend, resendMax time.Duration
	// sign is the pause before the control plane is asked again, doubled up to signMax, for
	// patience at most.
	sign, signMax, patience time.Duration
	// stall bounds one write to a storage that stops reading, answer its answer once it has the
	// part, attempt one request in all.
	stall, answer, attempt time.Duration
}

var defaultWaits = waits{
	resend: time.Second, resendMax: 30 * time.Second,
	sign: time.Second, signMax: 30 * time.Second, patience: 10 * time.Minute,
	stall: time.Minute, answer: 2 * time.Minute, attempt: 15 * time.Minute,
}

// addresses holds the signed addresses of the next parts, and asks for more as they are needed.
type addresses struct {
	client *Client
	action string
	// last is the last part there can be.
	last int
	// allowed checks one part's address, and reads the upload it belongs to.
	allowed func(raw string, part int) (*url.URL, string, error)
	// next are those of the parts from first on, until until.
	next  []secret.String
	first int
	until time.Time
	// upload is the one every address of a backup must belong to, known from the first.
	upload string
}

// of is the address of part, checked against the copy.
func (a *addresses) of(ctx context.Context, part int) (*url.URL, error) {
	signed, err := a.signed(ctx, part)
	if err != nil {
		return nil, err
	}
	address, upload, err := a.allowed(signed.Expose(), part)
	if err != nil || a.upload != "" && upload != a.upload {
		return nil, ErrSigning
	}
	a.upload = upload
	return address, nil
}

// signed is the address of part: one it holds, or one of those the control plane then signs. It asks
// again while the control plane is out of reach, for the copy's patience, and not at all once it
// refused.
func (a *addresses) signed(ctx context.Context, part int) (secret.String, error) {
	if index := part - a.first; index >= 0 && index < len(a.next) && time.Now().Before(a.until) {
		return a.next[index], nil
	}
	count := min(partsAtOnce, a.last-part+1)
	patience, cancel := context.WithTimeout(ctx, a.client.waits.patience)
	defer cancel()
	for pause := a.client.waits.sign; ; pause = min(2*pause, a.client.waits.signMax) {
		asked := time.Now()
		answer, err := a.client.signer.SignTransfer(patience, a.action, uint32(part), uint32(count)) //nolint:gosec // at most maxParts
		if err == nil {
			validity := answer.GetValidFor()
			if len(answer.GetParts()) != count || validity.CheckValid() != nil || validity.AsDuration() <= expiryMargin || validity.AsDuration() > maxValidity {
				return secret.String{}, ErrSigning
			}
			next := make([]secret.String, 0, count)
			for index, signed := range answer.GetParts() {
				if int(signed.GetNumber()) != part+index {
					return secret.String{}, ErrSigning
				}
				next = append(next, secret.NewString(signed.GetUrl()))
			}
			// Counted on this server's clock from before the question: no other clock is compared.
			a.next, a.first, a.until = next, part, asked.Add(validity.AsDuration()-expiryMargin)
			return next[0], nil
		}
		if slices.Contains(refusals, status.Code(err)) {
			return secret.String{}, ErrSigning
		}
		// The patience ends with the copy as well, whose own end is then the reason.
		if err := sleep(patience, pause); err != nil {
			if ctx.Err() == nil {
				err = ErrNoAddress
			}
			return secret.String{}, err
		}
	}
}

// drop forgets the addresses it holds: one of them was refused.
func (a *addresses) drop() { a.next = nil }
