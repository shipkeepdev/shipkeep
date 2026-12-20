package actions

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/journal"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

// What became of an image, as the journal keeps it (journal.Outcome.Answer).
const (
	imageRemoved = "removed"
	imageAbsent  = "absent"
	imageInUse   = "in_use"
	imageTagged  = "tagged"
)

var imageOutcomes = map[string]agentv1.ActionResult_ImageRemovalResult_Outcome{
	imageRemoved: agentv1.ActionResult_ImageRemovalResult_OUTCOME_REMOVED,
	imageAbsent:  agentv1.ActionResult_ImageRemovalResult_OUTCOME_ABSENT,
	imageInUse:   agentv1.ActionResult_ImageRemovalResult_OUTCOME_IN_USE,
	imageTagged:  agentv1.ActionResult_ImageRemovalResult_OUTCOME_TAGGED,
}

// imageRemovalTimeout bounds a removal, which holds up the server's other actions. Docker finishes one
// it has begun: the next request finds the image gone.
const imageRemovalTimeout = time.Minute

// Pulls knows the pulls this agent made: the journal.
type Pulls interface {
	// PulledSince reports whether a pull of that digest succeeded under an action asked for after action.
	PulledSince(ctx context.Context, digest, action string) (bool, error)
}

// WithPulls keeps an image that a later action pulled: two actions that come together run in any order,
// and the image a deployment has just pulled must still be there when its container is created.
func WithPulls(pulls Pulls) Option {
	return func(o *handlerOptions) { o.pulls = pulls }
}

// removeImage removes one image that a pull left, by its repository and digest (ADR 0030), and only when
// nothing needs it: no container, running or not and whoever made it, no tag, which someone else gave,
// and no pull asked for since. Docker is never forced, and checks the containers again itself. An image
// that stays is an answer, never a failure.
func removeImage(engine Engine, pulls Pulls, action string, request *agentv1.RemoveImage) (journal.Plan, error) {
	ref := request.GetImageRef()
	match := imageRef.FindStringSubmatch(ref)
	if len(ref) > maxImageRef || match == nil {
		return journal.Plan{}, errInput
	}
	digest := match[3]
	answer := func(what string) journal.Outcome {
		return journal.Outcome{Digest: digest, Answer: what}
	}
	return journal.Plan{Version: "remove-image-v1", Steps: []journal.Step{{
		Name:      "remove",
		RetrySafe: true,
		Apply: func(ctx context.Context) (journal.Outcome, error) {
			ctx, cancel := context.WithTimeout(ctx, imageRemovalTimeout)
			defer cancel()
			image, err := engine.Image(ctx, ref)
			switch {
			case errors.Is(err, docker.ErrNotFound):
				return answer(imageAbsent), nil
			case err != nil:
				return journal.Outcome{}, fmt.Errorf("inspect image: %w", err)
			case !slices.Contains(image.RepoDigests, ref):
				// Docker found an image by another name: the one asked for is not here.
				return answer(imageAbsent), nil
			case slices.ContainsFunc(image.RepoTags, isTag):
				// Docker may take the tags of the same repository with the digest.
				return answer(imageTagged), nil
			}
			used, err := engine.ImageUsed(ctx, image.ID)
			if err != nil {
				return journal.Outcome{}, fmt.Errorf("list the image's containers: %w", err)
			}
			if !used && pulls != nil {
				if used, err = pulls.PulledSince(ctx, digest, action); err != nil {
					return journal.Outcome{}, fmt.Errorf("read later pulls: %w", err)
				}
			}
			if used {
				return answer(imageInUse), nil
			}
			switch err := engine.RemoveImage(ctx, ref); {
			case errors.Is(err, docker.ErrNotFound):
				return answer(imageAbsent), nil
			case errors.Is(err, docker.ErrConflict):
				return answer(imageInUse), nil
			case err != nil:
				return journal.Outcome{}, fmt.Errorf("remove image: %w", err)
			}
			return answer(imageRemoved), nil
		},
		// The registry has what was removed: a deployment that needs it pulls it again.
		Compensate: func(context.Context) error { return nil },
	}}}, nil
}

// isTag tells a tag from what some versions of Docker list beside them: the references by digest, and
// `<none>:<none>` for an image without a tag.
func isTag(name string) bool {
	return name != "" && !strings.Contains(name, "@") && !strings.HasPrefix(name, "<none>")
}

func imageRemovalResult(outcome journal.Outcome) *agentv1.ActionResult {
	return &agentv1.ActionResult{Result: &agentv1.ActionResult_ImageRemoval{
		ImageRemoval: &agentv1.ActionResult_ImageRemovalResult{Outcome: imageOutcomes[outcome.Answer]},
	}}
}
