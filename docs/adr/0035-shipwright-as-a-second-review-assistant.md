# ADR 0035: Shipwright as a second review assistant

- Status: Accepted
- Date: 2026-12-05
- Complements: ADR 0018 (CodeRabbit as an optional review assistant)
- Amended: 2026-12-16, automatic reviews only while `SHIPWRIGHT_REVIEW_AUTOMATIC` is `true`; otherwise on a command only
- Amended: 2027-01-02, choosing the team `shipwright` under Reviewers asks for a review, as a command does

## Context

CodeRabbit gives pull requests a first read (ADR 0018). Shipwright is the project's own reviewer: a private tool that runs in the GitHub Actions of `shipkeepdev/shipwright`, reads a pull request through the GitHub API and asks a language model for a review through the model provider's API. It never checks out or runs the code it reviews.

## Decision

- While the repository variable `SHIPWRIGHT_REVIEW_AUTOMATIC` is `true`, Shipwright reviews a pull request without being asked when it is opened, pushed to or marked ready for review, provided that it is not a draft, that its branch is in this repository and that its author is an owner, a member or a collaborator and not a bot. The event names a commit: when several pull requests that meet these conditions have that commit as their head, none is reviewed. The reviewer then leaves alone a change that only touches documentation, generated files or files without a text diff.
- On the comment `/shipwright review` written by an owner, a member or a collaborator, it reviews any pull request, a draft or a fork included. So it does when someone who may write to the repository chooses the team `shipwright` under Reviewers. GitHub lets people ask other people and teams for a review, not an App: the team stands for the reviewer, with read access only.
- Like CodeRabbit, it gives advice only. It is not a required check, and it replaces neither local checks, CI, nor human review of security-sensitive changes.
- This repository holds no review credential and no provider key. `shipwright-review.yml` passes to the reviewer's repository a pull request number, a fixed reason (`push`, `comment` or `request`) and, for a command, the id of the comment, and nothing an author wrote (`docs/SHIPWRIGHT_RELAY.md`).
- Generated code is not sent for review, as for CodeRabbit: it is checked by regenerating it (`CLAUDE.md`, rule 9).

## Consequences

- Pull request diffs, the changed files around them and the reviewed rules (`CLAUDE.md`, `.coderabbit.yaml`) go to a second third party, the model provider. Nothing committed may be secret anyway (`CLAUDE.md`, "Never commit").
- A review has a cost. Its limits are in the reviewer's own configuration, not here.
- Its comments open review threads, which the branch rules require to be resolved before merging, like any other thread.
- Turning it off means setting the repository variable `SHIPWRIGHT_REVIEW_ENABLED` to anything but `true`. The workflow then does nothing.
- Unset, `SHIPWRIGHT_REVIEW_AUTOMATIC` leaves only commands and requests to the team: no review runs unless a maintainer asks for it.
