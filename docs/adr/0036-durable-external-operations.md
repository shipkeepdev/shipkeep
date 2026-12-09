# ADR 0036: Durable external operations

- Status: Proposed
- Date: 2026-12-09
- Issues: #600, #601
- Refines: CLAUDE.md rule 6 (every state change is audited) for changes made outside PostgreSQL

## Context

Some commands change something that a SQL transaction cannot roll back: a commit or a pull request on GitHub, a tag deleted from the registry. Two paths handle this badly today.

- **Repository configuration changes (#600).** With an `Idempotency-Key`, `PrivateIdentityReplay` runs the whole command in one transaction, which holds a pooled connection, the account lock and a 10-second deadline across the GitHub calls. A valid change made of two slow calls (5.5 s each) is committed on GitHub, then the transaction times out: the answer is `503 config_written_unrecorded` and no `application.config_written` event exists. The SPEC tells the user to retry. Nothing records the work, so if nobody retries, nothing finishes it.
- **Image retention (#601).** `ImageRetention` deletes tags, then publishes `application.images_pruned`. When the audit store fails, it logs the tags and returns. The next run cannot rebuild the event, because the tags are already gone.

Both paths have the same shape: decide, change the outside world, record. If the third step fails, the second step is not lost, but nothing durable says it happened.

## Decision

1. **One table, `external_operations`**, under row security like every tenant table:
   - `id` (UUIDv7), `organization_id`, `kind` (a closed list: `repository_config_change`, `registry_tag_deletion`), and the target (`application_id`);
   - `intent` (JSON validated per kind): what is to be done, never a credential. A token is minted when the operation is applied, used once and revoked, as today (ADR 0031);
   - `state`: `pending`, `applied`, `completed` or `abandoned`;
   - `result` (JSON, per kind): what the outside world answered, such as the commit, the pull request or the tags deleted;
   - `actor`, `attempts`, `next_attempt_at`, `created_at`, `completed_at`.

   Rows are kept for 30 days after completion. The audit log keeps the history.

2. **Three steps, none holding a transaction across the network:**
   - **Intent.** One short transaction authorizes, validates and inserts the operation as `pending`. With an `Idempotency-Key`, the key is bound to the operation in the same transaction. A reused key with another body is still refused, and the same key finds the same operation.
   - **Apply.** No SQL transaction and no lock are held. Just before the external change, a short transaction checks the actor's authorization and credentials again. Then the change is made, idempotent by construction: a configuration change carries its name (the `Shipkeep-Change` trailer and the `shipkeep/config-<16 hex>` branch), so a second attempt finds the first commit or pull request instead of writing again. Deleting a tag that is already absent counts as done, and the intent fixes the list of tags, so a retry never claims a tag it did not ask for. The answer is recorded at once in a short transaction: `applied` with its `result`.
   - **Complete.** One transaction publishes the domain events (so the audit rows), stores the replay answer for an idempotent request, and moves the operation from `applied` to `completed`. It updates only a row that is not yet completed, under its row lock, so there is exactly one completion. If the audit store fails, this transaction rolls back and the operation stays `applied`.
3. **Recovery.** A pg-boss job (ADR 0004) runs every minute. It takes the operations that are not completed and whose `next_attempt_at` has passed, with backoff:
   - an `applied` operation is completed;
   - a `pending` one is applied again, which is idempotent, then completed.

   It works across restarts and needs no request from the user. An error that cannot pass (the repository is gone, the GitHub App is uninstalled, access was revoked) ends the operation as `abandoned`, with a `*.failed` audit event, and only when the external change is known not to have happened. An answer that never came (a timeout) is never taken as a failure.

4. **The request.** A configuration change runs the three steps inline, as today, but outside any transaction. If it cannot complete, it answers as now (`503 config_written_unrecorded`). Recovery then completes it, and a retry with the same `Idempotency-Key` returns the completed answer. Image retention records one operation per repository and run.
5. **Rule 6, for external operations.** The command still fails when the audit store fails. The audit event is then guaranteed to be appended later, exactly once, from the durable operation, instead of being left to a log line.

## Consequences

- GitHub calls no longer hold a connection, the account lock or the replay deadline. A slow but valid change succeeds.
- A change made on GitHub or in the registry is always audited in the end, exactly once, even after an audit outage or a restart.
- One more tenant table, its grants in `deploy/postgres/runtime-role.sql`, a job and its tests:
  - a failure before the change, after it, while it is recorded and while it is completed;
  - a restart between steps;
  - two identical retries at once, and a reused key with another body.
- The SPEC sections on repository configuration writes (section 12) and on image retention change. The SPEC line that lets a log keep removed tags goes away.
- Later kinds, such as a DNS provider or a cloud API, use the same table and job instead of a path of their own.

## Alternatives considered

- **A longer transaction deadline.** This holds the connection and the lock longer, and still loses the record when the audit store is down. Rejected, as #600 says.
- **Throwing after the deletion (#601).** The tags are gone anyway, and nothing remains to retry from.
- **A fix per path.** Two recovery mechanisms to keep correct instead of one.
