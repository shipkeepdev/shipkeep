# Optional Shipwright Actions relay

The relay workflows `shipwright-comment-relay.yml` and `shipwright-pull-relay.yml`
are disabled unless repository variable `SHIPWRIGHT_RELAYS_ENABLED` is exactly `true`. This change installs no credential,
does not enable a provider and does not authorize a live review. The integration
belongs to the separate private Shipwright review engine; it does not change the
Shipkeep control plane, node agent, deployment contract or user data model.

## Review request

`shipwright-review.yml` is the direct path to the reviewer. It is disabled unless
repository variable `SHIPWRIGHT_REVIEW_ENABLED` is exactly `true`, and it is
independent of the two relay workflows below: either path can be on while the
other is off. The signal workflow `shipwright-collector.yml` serves both and runs
when either variable is `true`.

GitHub does not run `pull_request_target` on a public repository unless an
Actions policy allows it, and this repository keeps the default. A pull request
event therefore reaches the reviewer in two steps: the signal workflow runs on the
event with no secret and no permission, and `shipwright-review.yml` runs from the
default branch when that signal completes. It also runs when a comment on a pull
request holds a command: `/shipwright` or `@shipwrightbot`, one space, then
`review` or `help`, in any letter case. Who starts a review depends on what asks:

- After a signal, the job looks up the commit the signal names through the API.
  It asks for a review only when exactly one open pull request has that commit as
  its head, is not a draft, comes from a branch of this repository and was opened
  by an owner, a member or a collaborator. A draft, a fork or a bot author is
  never reviewed on an event, and no token is minted for them.
- Choosing the team `shipwright` under Reviewers starts it on any pull request, a
  draft or a fork included. A second signal, `shipwright-request-signal.yml`, runs
  on that event, also with no secret and no permission. Whoever wrote the branch
  can forge it, so the job asks for a review only when exactly one open pull
  request has the signalled commit as its head, the team is asked for a review of
  it at that moment, and the account that caused the run may write to this
  repository. A contributor who pushes while the team is asked gets nothing. The
  team holds nobody who reviews, and has read access only: it makes the reviewer
  selectable, which GitHub offers for people and teams but not for an App. It stays listed
  after the review, because GitHub ignores an App that withdraws the request. To
  ask again, remove the team and choose it again, or comment. GitHub runs no
  workflow on a pull request that has merge conflicts: choosing the team does
  nothing there, and a comment works.
- A command starts it on any pull request, a draft or a fork included, when the
  comment is written by an owner, a member or a collaborator. Asking for the
  review of someone else's pull request is their decision to make. A comment
  its author edits into a command counts, so a typo can be corrected in place,
  in the trigger word or after it. The same test says what a command is before
  and after the edit: a comment asks once, when it is created as a command or
  when it becomes one. An edit by anyone else, an App included, asks for
  nothing, and so does an edit of a comment that already held a command: to ask
  again, write a new comment.

The workflow has two jobs. The first, `request`, holds no secret: it reads the
API and decides whether there is a review to ask for. The second, `ask`, runs only
when there is one; it holds the App key and reads nothing.

A pull request event asks for a review only when repository variable
`SHIPWRIGHT_REVIEW_AUTOMATIC` is `true`. Unset, or anything else, reviews are
asked for only by a person, with a command (`/shipwright review`) or through the
team, and this variable affects neither. When automatic reviews are on, the first review of a pull request is
asked for at once. Once the reviewer has
written on a pull request, a push asks for the next review only after the pull
request has been quiet for ten minutes: `ask` waits, and the next push cancels it
before any token is minted. A burst of pushes therefore ends in one review, of
the last commit, instead of one paid review per push. Only a run with a review to
ask for can cancel another: a signal that arrives late, about a commit that is no
longer the head, asks for nothing and cancels nothing. Repository variable
`SHIPWRIGHT_REVIEW_QUIET_SECONDS` sets the wait in seconds, from 0 (ask at once)
to 1800; unset, or anything else, it is 600. A command is never delayed. To know
whether the reviewer has written on the pull request, `request` lists its
comments and looks at who wrote each one, never at its text. It reads the first
hundred; if that page is full or cannot be read, the review is asked for after
the wait. For a review asked of the team, it reads instead the open pull requests,
the requested reviewers of one and the permission of the account that asked.

Neither job checks out anything or runs code from the pull request. When there is
something to ask for, `ask` mints a token of the relay App, valid for Actions on
the private repository only, and dispatches the fixed workflow `direct-review.yml`
there with three inputs: the pull request number, a fixed reason (`push`,
`comment` or `request`) and, for a command, the id of the comment. No title, branch name or
description reaches a script, the text of a comment is never read, and none of it
leaves the workflow. The reviewer reads
the pull request and the comment or the requested team again through the API and
decides by itself whether to review, so a forged dispatch can at most ask for a review that a
maintainer could ask for. It uses the same variables and secret as the relays:
`SHIPWRIGHT_RELAY_CLIENT_ID` and `SHIPWRIGHT_RELAY_PRIVATE_KEY`.

Commands, in a comment on the pull request: `/shipwright review` reviews what
changed since the last review, `/shipwright review full` reviews the whole
change again, `/shipwright help` lists the commands.

## Events and trust boundary

`shipwright-collector.yml` emits a fixed signal for pull requests opened,
synchronized or marked ready for review. It has no repository permissions or
secrets. This signal is untrusted input, never proof of target correctness.
`shipwright-pull-relay.yml` runs from the default branch after that signal and
checks the configured workflow ID, exact source head and unique PR association.
`shipwright-comment-relay.yml` retains created-comment coordinates and an exact
UTF-8 body digest for commands and ordinary comments alike. It does not copy the
comment body into its receipt or decide who may trigger paid work.

Every executable statement is inline. No workflow checks out target code, runs a
PR's tools, consumes a target artifact, installs a dependency or evaluates a comment
as shell/Python source. A relay produces one bounded `receipt.json` in an immutable
artifact named `shipwright-relay-{run_id}-1`, retained for one day. The private
engine verifies native run/job/artifact provenance, pinned workflow bytes and fresh
PR/comment/permission data before admitting anything. Artifacts and dispatch inputs
are not authority, budgets or authorization.

The receipt is uploaded before the separate wake step. A lost token-mint/dispatch
response leaves the receipt available to private cursor polling. That step has no
provider call and sends only `{"ref":"main"}` to the fixed private
`actions-worker.yml`. It carries no command, model, PR number or budget override.

## Explicit owner setup

Keep the enable variable absent while reviewing the private controller, state
authority, reader policy, actual App permissions and source-activation anchors.
[The disabled worksheet](shipwright-relay.example.json) contains known repository
bindings and exact proposed workflow SHA-256 values; unknown IDs are deliberately
null and are not valid runtime configuration.

Configure a dedicated relay GitHub App installed on only the private
`shipkeepdev/shipwright` repository (ID 1483275589), with Actions write and implicit
Metadata read. Its token can write Actions across that repository: GitHub does not
offer a token permission restricted to one workflow. Only the reviewed relay code
restricts its dispatch endpoint. Do not grant Contents, Pull requests, repository
administration or secrets permissions. Do not reuse the private reviewer App.

The required source variables are `SHIPWRIGHT_RELAY_CLIENT_ID`,
`SHIPWRIGHT_RELAY_INSTALLATION_ID`, `SHIPWRIGHT_RELAY_BOT_LOGIN`,
`SHIPWRIGHT_WORKER_WORKFLOW_ID` and `SHIPWRIGHT_COLLECTOR_WORKFLOW_ID`. The dedicated
key belongs only in `SHIPWRIGHT_RELAY_PRIVATE_KEY`. Neither provider nor reviewer
App keys belong in Shipkeep. The fixed wake step verifies actual installation,
App identity, the sole accessible repository and the expected private workflow
before dispatch. The pinned token action revokes its token after the job.

Install the exact reviewed workflow bytes on `main`, discover their real numeric
IDs, and configure the private engine's source policies with those IDs and hashes.
An administrator must select an intentional harmless successful first-attempt run
as each stream's cutover anchor. The anchor itself and earlier runs are excluded;
there is no sweep of old PRs. Changing workflow bytes requires an explicit private
source-policy transition. Never reset the cursor or guess an ID to make startup
appear successful.

## Recovery limits

The private cursor advances only through consecutive authenticated relay run
numbers. No public concurrency group replaces pending events. Failed, cancelled,
skipped or rerun relay attempts, expired/missing artifacts, modified/deleted
comments and unverifiable collector coordinates stop that stream visibly. A failed
or maliciously modified collector can therefore block the pull stream. The current
protocol has no authenticated skip for that case; rerunning it is not recovery.

Ordinary comments, bots, ordinary issues, closed PRs, drafts and superseded heads
can be retained as inert observations when their provenance is verifiable. GitHub
may suppress token-originated events or delay fork workflow approval; the relay
cannot manufacture absent events. Private polling must run often enough for the
one-day retention window. A long outage can require explicit operator recovery.

Actions compute/storage and private wake costs are separate from provider spending.
This integration does not claim free private Actions or guaranteed event delivery.

## Validation

`tools/ci/test_shipwright_relays.py` executes the actual inline Python offline with
synthetic events/API responses. It covers Unicode and injection text, ordinary and
command comments, strict JSON/size bounds, fork/superseded heads, ambiguous/failed
collectors, fixed dispatch scope and safe failure output. The security workflow
runs these tests and the existing pinned Actionlint. No test mints a real token,
dispatches a workflow or contacts a model. Runtime steps use Python's standard
library; Ubuntu's `python3-yaml` package is used only by the offline tests.
