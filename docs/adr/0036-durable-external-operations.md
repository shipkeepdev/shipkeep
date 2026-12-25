# ADR 0036: Durable external operations

- Status: Accepted
- Date: 2026-12-16 (proposed 2026-12-09)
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
   - `state`: `pending`, `applied`, `completed`, `abandoned` or `unverified`;
   - `result` (JSON, per kind): what the outside world answered, such as the commit, the pull request or the tags deleted;
   - `actor`, `attempts`, `next_attempt_at`, `created_at`, `completed_at`.

   Rows are kept for 30 days after they end. The audit log keeps the history.

2. **Three steps, none holding a transaction across the network.** Each state change is one conditional update: a step changes a row only from the state it expects, so two attempts never both win a step, and none moves a row back.
   - **Intent.** One short transaction authorizes, validates and inserts the operation as `pending`. With an `Idempotency-Key`, the key is bound to the operation in the same transaction. A reused key with another body is still refused, and the same key finds the same operation. A refusal here (authorization, validation) creates nothing and keeps its own answer.
   - **Apply.** No SQL transaction and no lock are held across the change:
     1. **Authorization.** A short transaction checks the actor's authorization and credentials again and, when they hold, counts the attempt (`attempts`) before anything is sent outside. If they no longer hold:
        - when no attempt was counted before, nothing was changed outside: the operation ends `abandoned`, with its `*.failed` audit event, and the request keeps that error;
        - when an earlier attempt was counted, it may have written before a crash, so the outcome is unknown: the operation is retried, and ends `unverified` as recovery says, never `abandoned`.
     2. **The change**, idempotent by construction:
        - **A configuration change** carries its name: the `Shipkeep-Change` trailer and the `shipkeep/config-<16 hex>` branch. The intent records the branch head the change was built on (`base`). An attempt first looks for an earlier one: the pull request by its branch, or the commit by its trailer among the commits from `base` to the branch's head (GitHub's compare, at most 250 commits). It writes only when none is found, so later commits on the branch never hide the first one.
        - **A tag deletion.** The intent fixes the candidate tags, an upper bound. Just before deleting, the attempt reads the registry and the releases again and computes retention afresh. It deletes only the candidates that retention still drops: a tag that a rollback or a deployment needs since the intent is kept.
     3. **The answer**, recorded at once in a short transaction: `pending` → `applied`, with its `result`. An attempt that finds the row already `applied` or `completed` keeps the stored `result` and goes on to complete; it never writes its own.
   - **Complete.** One transaction publishes the domain events (so the audit rows), stores the replay answer for an idempotent request, and moves the operation from `applied` to `completed`, under its row lock: there is exactly one completion. If the audit store fails, this transaction rolls back and the operation stays `applied`.
   - **A tag deletion reports what it saw, never more.** Its `result` gives each candidate as `deleted` (this attempt deleted it), `kept` (retention keeps it now) or `absent` (already gone when the attempt looked). An attempt that resumes after a crash cannot tell a tag it deleted from one another actor removed, so such a tag is `absent`. `application.images_pruned` gives both lists.

3. **Recovery.** A pg-boss job (ADR 0004) runs every minute. It takes the operations that have not ended and whose `next_attempt_at` has passed, with backoff:
   - an `applied` operation is completed;
   - a `pending` one is applied again, which is idempotent, then completed.

   It works across restarts and needs no request from the user.

   - **Abandoned.** An error that cannot pass, when the external change is known not to have happened, ends the operation as `abandoned`, with a `*.failed` audit event. Examples: the authorization check fails before any attempt was counted, or the lookup finds no earlier attempt and the write is refused.
   - **Never a failure.** An answer that never came, a timeout, is never taken as one.
   - **Unverified.** The outcome may stay unknowable: a write may have reached GitHub before a crash, then access was revoked, the App uninstalled or the repository deleted, so no lookup can say whether it did. After 7 days of failed attempts, such an operation ends `unverified`. Its audit event (`*.unverified`) records the intent and says that the outcome could not be checked.

4. **The request.** A configuration change runs the three steps inline, as today, but outside any transaction.
   - A refusal before the change keeps its own answer (403, 404, 409, 422).
   - `503 config_written_unrecorded` is kept for a change that was made, or may have been, and is not yet completed. Recovery then completes it, and a retry with the same `Idempotency-Key` returns the completed answer.
   - Image retention records one operation per repository and run.
5. **Rule 6, for external operations.** The command still fails when the audit store fails. Every operation then ends with exactly one audit event appended from the durable row, instead of being left to a log line: completed, failed (known not to have happened) or unverified (unknowable).

## Consequences

- GitHub calls no longer hold a connection, the account lock or the replay deadline. A slow but valid change succeeds.
- A change made on GitHub or in the registry is always audited in the end, exactly once, even after an audit outage or a restart. When it cannot be checked, the audit log says so rather than claim an outcome.
- One more tenant table, its grants in `deploy/postgres/runtime-role.sql`, a job and its tests:
  - a failure before the change, after it, while it is recorded and while it is completed;
  - a restart between steps;
  - two attempts at once: one records `applied` and completes, the other keeps that result, and one event is appended;
  - two identical retries at once, and a reused key with another body;
  - a commit found after later commits moved the branch;
  - a tag that a rollback needs since the intent, kept;
  - a crash between two deletions, which reports the first tag `absent`;
  - access lost after an unknown outcome, which ends `unverified`;
  - an authorization refused at the first apply, which ends `abandoned` and answers with that error;
  - an authorization refused when an earlier attempt was counted, which keeps retrying and ends `unverified`.
- The SPEC sections on repository configuration writes (section 12) and on image retention change. The SPEC line that lets a log keep removed tags goes away.
- Later kinds, such as a DNS provider or a cloud API, use the same table and job instead of a path of their own.

## Alternatives considered

- **A longer transaction deadline.** This holds the connection and the lock longer, and still loses the record when the audit store is down. Rejected, as #600 says.
- **Throwing after the deletion (#601).** The tags are gone anyway, and nothing remains to retry from.
- **A fix per path.** Two recovery mechanisms to keep correct instead of one.
- **Recording each tag before deleting it.** It would tell a resumed attempt which tags it deleted, at the cost of one write per tag. It still could not tell whether the deletion itself went through before a crash: `absent` stays the honest answer.

## Implementation notes

Image retention (#601) is the first kind. Its implementation departs from the decision above in three points, with the same guarantees:

- **Recovery is one pg-boss job per operation, and a sweep per organization rather than one for all.** The job is queued in the transaction that inserts the operation, so neither exists without the other. It carries the organization, so each attempt runs under that organization's row security. The first attempt runs inline; the job looks two minutes later, then retries with backoff (one minute, doubling, at most one hour, 250 retries, about ten days). pg-boss keeps that schedule, so there is no `next_attempt_at` column.
  - A job has a finite life, though: an audit store down longer than its retries, or a queued job kept past pg-boss's retention, would leave its operation unfinished (CodeRabbit on #690). So the transaction that inserts an operation also schedules a sweep for its organization, keyed by its id, which pg-boss keeps for good: every 15 minutes it takes up the organization's operations not ended and untouched for 30 minutes, under that organization's row security. It takes at most 50, oldest first, and marks each as touched before it runs it, so that a batch of lasting failures goes behind the others instead of holding them back. A single sweep of every organization would have to read past row security, which nothing in the API does.
  - Only a `pending` operation ends `unverified`, and only for an outcome that stays unknowable. An `applied` one holds its result: an attempt that finds it so, even one past seven days, completes it with that result. An attempt its fence stopped, by its deadline or by its job's end, proves nothing about the outside: the operation stays pending, whatever its age, and another attempt goes on from there (CodeRabbit on #690).
  - One attempt applies an operation at a time (CodeRabbit on #690): before applying, an attempt claims it for 30 minutes (`claimed_until`, a conditional update from `pending` with no claim or a lapsed one), and only the attempt holding that claim records a result or ends it unverified. Otherwise the inline attempt and recovery could both apply it: one could record a tag as failed while the other still deleted it. Past the claim, an attempt is taken for lost and another may take over; the lost one's late answer is dropped. The sweep waits as long as a claim before it takes up an operation.
  - The claim fences the row, not the outside world, so each attempt also gets a fence for the outside: its deadline is one minute before its claim lapses, longer than any one request outside lasts (registry requests give up after 10 seconds), so that its client has given up on each of its changes once another attempt may take over (CodeRabbit on #690). The registry client checks it at the last moment it can, once the deletion's token is made and just before the request is sent, and stops waiting for a token when the deadline comes. Past it, the attempt throws, records nothing, and the operation stays pending for the attempt that takes over, which finds what this one did. The claim runs from the clock read when the attempt takes it, not from when the run or sweep that calls it began, and the fence's timer from when the claim is held: one held past its deadline is closed from the start. The registry's reads under a claim stop at the fence too.
  - pg-boss cancels a job that outlives its expiry, and a handler that ignored it would keep its worker from fetching other jobs. Both workers pass the job's signal on: it closes the attempt's fence as the deadline does, and a cancelled sweep starts no further operation. The recovery job's expiry is a claim's 30 minutes, so pg-boss never cancels an attempt before its own fence closes, a minute earlier. The sweep's stays 15 minutes, its period, so that one organization's sweep never holds the queue past the next: the attempt under way when it is cancelled stops as at its fence, its claim lapses, and the next attempt takes it up.
  - Attempts keep no partial result: only the one that ends an operation records outcomes, for all its candidates, in its single audit. A run of deletions that each time out can fill an attempt's window before it reaches the candidates behind them, and an operation with more of those than one window holds stays pending, retried by its job then by the sweep, until the registry answers. No ordering that keeps no state would guarantee progress, since a crash or a cancelled sweep can cut any attempt short; durable progress per attempt would, and is left for later (CodeRabbit on #690).
  - What no client can fence is a registry that received a deletion and carries it out late: at least 50 seconds after the client gave up on it, since the attempt that sent it lost its claim no sooner than that. The deletion is idempotent and was intended: the lost attempt found the tag droppable from the releases it read, at most 29 minutes before. The attempt that took over may then have recorded that tag `failed` (its own deletion refused, the registry read again still holding it) or `kept` (a deployment came to need it in between), while it is gone. Nothing corrects that record: the next daily run reads only the tags the registry holds, so it opens no operation for that tag, and the sweep never takes up an operation that ended. The same holds without a takeover, when the registry carries out a deletion after the attempt that sent it gave up and read the registry again. Tests of image retention named for this residual risk pin that outcome down; it is a known limit, not a guarantee. A release whose tag is gone keeps the digest recorded when it was resolved, and agents pull by digest; the manifest stays until the registry's garbage collection finds no tag naming it.
- **`ended_at`, not `completed_at`.** It marks every end (`completed`, `abandoned` or `unverified`), and the 30-day prune reads it.
- **No `actor` column.** Retention has no actor; repository configuration changes (#600) keep theirs in their intent (below).
- **The application is a foreign key of the same organization**, `(organization_id, application_id)`, set to null when the application is deleted: the operation and its intent stay as history. Its audit names the application all the same: retention reads it from the intent's repository, `<organization>/<application>` (CodeRabbit on #690).
- **The stored intent is what the kind's handler reads of it**, nothing more: a field a caller adds never reaches the row.
- **A failed recovery or sweep job keeps a fixed error.** pg-boss stores a failed job's error, and the outside world's answer, a registry's malformed body quoted by a parser for one, must not end up there.

Repository configuration changes (#600) are the second kind, `repository_config_change`. Only the closed list of kinds grows in the database. Their implementation departs from the decision above, or settles what it left open, in these points, choosing the more cautious option each time:

- **Who asked is in the intent, not in an `actor` column**: the user, their security version and their address, which only this kind's handler reads, to check them again and to audit as them. Never a credential: the browser session is not stored, and recovery never checks one. A column can come with a reader outside the kind.
- **The `Idempotency-Key` is bound in the intent**, as `replay`: the SHA-256 of the key with its route, and the digest of the request with who sent it, never the key. `beginOnce` takes an advisory lock on the key's digest in the transaction that records the operation, finds the operation an earlier request recorded with it, or records one; another request under the same key is refused (`idempotency_key_reused`). `identity_replays` is not used for it: its rows live exactly five minutes (a rule of the table), and an operation may wait days for recovery. The answer a retry gets is the completed operation's result, recorded in the transaction that completes it, for as long as the operation is kept, rather than an answer kept five minutes. An operation that ended abandoned or unverified frees its key: a retry is a new request, as when a request failed before. Nothing indexes the key's digest yet: an organization's operations are few, kept 30 days after they end.
- **The check of who asked comes right after the claim**, in its own short transaction under the account's lock, before anything is sent. The claim is what counts an attempt, so a first attempt is exactly one whose claim counted one: refused there, nothing was ever sent, and it ends abandoned (`application.config_write_failed`); a later one refused there is retried and ends unverified after seven days. The request's own attempt also checks its browser session; recovery checks the account, its security version and the permission.
- **The first attempt does not look before writing**: no attempt came before it. Any attempt looks after a refused write, since another attempt or another request for the same change may have written it; a first attempt whose write was refused and whose lookup fails ends abandoned all the same.
- **A failed attempt lets go of its claim** (`releaseOnFailure`), whatever fails once it holds it: the change, recording its result, or ending it (CodeRabbit on #703): GitHub refuses the same change twice by itself (the blob a commit names, the branch named after the change), so a late write of a lost attempt and a new one cannot both land. The user's retry, or recovery's first look after two minutes, takes it up at once rather than after 30 minutes. Image retention keeps its claims until they lapse.
- **The lookup reads the branch's commits**, 100 a page from its head, rather than GitHub's compare, whose first page carries every changed file's patch and can pass the 2 MiB bound of an answer. It stops at the change's base; past 250 commits it cannot tell (`config_change_lookup_incomplete`, never a refusal). The pull request is found whatever became of it since, merged or closed, its branch deleted included: GitHub filters pull requests by the head they recorded, and the commit at that head must carry the change's whole name (CodeRabbit on #703). A history that ends within 250 commits, at exactly 250 included, says the change is not there.
- **A change sent again once the branch moved on by it** is answered with that commit and recorded nothing again, rather than recorded a second time: its operation records it.
- **A request that finds the operation held by another attempt waits for it up to 15 seconds**, then answers its result, or 503 `config_written_unrecorded`.

The review of #704 (CodeRabbit) settled a few more points of this kind:

- **Looking before the check of who asked.** An attempt after the first looks for the earlier write before it checks who asked. The lookup is read only and stays within the operation's organization and repository: found, the change is recorded as who asked then, even if they lost the right to write since. Only a new write needs the account, the permission, the file and, for the request's own attempt, the session to hold now.
- **One write, one `config_written`.** Two requests can send one change: another key, none, or another user. The second's operation finds what GitHub already holds and makes no write of its own. It is still recorded and completed, but the transaction that completes it takes a lock on the result and compares it with the operations completed before it, so it is audited as `application.config_write_repeated`, naming the first. Results are stored as the kind's handler reads them, so one change compares as one. This is deliberately not a join at the intent: a change sent again after its pull request was closed should open a new one, which a join would answer with the closed one. The limit is attribution: the operation that completes first is the one audited as written, so after an audit outage two concurrent requests may complete in another order than they wrote. No schema change: the comparison is jsonb equality under an advisory lock.
- **A pull request refused once the change is committed on its branch** is not a refusal (`config_pull_request_refused`, never abandoned): the change exists on GitHub. Each attempt first takes up a change branch holding the change, and opens its pull request from there, whatever the file did since. A pull request GitHub keeps refusing ends unverified after seven days, its audit naming what was to be written. Recording it as a third kind of result, a branch without a pull request, would change the answer's contract, so it is left out. A change branch whose commit GitHub refuses holds nothing of the change, at the head. It is never deleted: GitHub's REST API deletes a ref whatever its head, so a deletion could take what another writer pushed since. The refusal names it and its head, and the abandonment's audit records them (`leftBranch`, `leftBranchHead`), so the effect left outside is recorded rather than hidden. A later attempt moves a change branch left behind an older head up to the head with a fast-forward, never forced, so a branch holding other commits is never moved nor written over (CodeRabbit on #704).
- **What an operation finds is its own only since it began.** A pull request of the change's branch closed without being merged before the operation was recorded was an earlier, deliberate write that its author closed. It is never taken for this operation's result, so a change sent again opens a new pull request, even when its first attempt failed before opening it. The operation's own creation time tells them apart; an earlier attempt of the operation itself wrote after it, so reconciling those still comes before the check of who asked. A clock behind GitHub's by more than the time between recording an operation and its pull request could misread one closed at once; nothing else is compared.
- **Every answer is checked again**, its result or its failure alike (a timeout, an abandonment, an unverified end), in one short transaction: the caller's account, session and `deploy.run`. Recovery and the audit go on regardless. A request that waited for another's attempt never answers past them. Its wait never sleeps or starts an attempt past its 15 seconds. A change that ended unverified answers 409 `config_write_unverified`, never the 503 that promises a record.

The first `shipkeep.yml` of an application deployed in one click (ADR 0039, #927) is the kind `repository_config_creation`. It is written, looked up and audited by the handler of `repository_config_change`, and adds two things:

- **A handler can do more in the transaction that ends its operation** (`ended`, after the audit). This kind records the commit and queues its deployment there, or records the refusal on the application. Whoever ends the operation, the request or recovery, it happens once. An error there rolls the end back, and recovery tries again.
- **More can be recorded with the operation** (`once`): the project, the environment, the secrets and the application are created in the transaction that records it, only when no earlier request with the key did. What was created is there whatever became of the file, so an operation that ended abandoned or unverified keeps its key: a retry answers the application.

The digest of a request bound to an operation is now an HMAC keyed by the `Idempotency-Key`, for every kind: this one's requests hold secrets, and a plain digest kept for 30 days would let whoever reads it check a guess. A key used before the upgrade to this release answers 409 `idempotency_key_reused` after it: nothing is written twice, and the change it made shows on the application's page.

The state of a deployment on its commit (#845) is the kind `commit_status`, which settles these points:

- **The change of state queues a job, not the operation.** Recording an operation also schedules its organization's sweep, one row that every other transaction of the organization recording one waits for. A deployment's transaction holds locks of its own, so it only sends a job, which commits with it; the job records the operation. Nothing of this can make a deployment wait, or fail for another reason than its own database.
- **The first attempt comes from that job**, seconds after the change, rather than from the request, which would wait for GitHub, or from recovery, whose first look comes after two minutes.
- **What is sent is the state of now.** The intent keeps the state it was recorded for, used only once the application is deleted. An attempt reads the newest deployment of the commit just before it sends, and again once GitHub has answered. Of two attempts whose statuses cross, the one whose status arrives last reads the state after it arrived, hence after the change the other one showed: it sends that one. An attempt whose answer never came fails, and is tried again. So no order of arrival leaves an old state, without a lock held across the network.
- **A failed attempt lets go of its claim** (`releaseOnFailure`): sending a status twice changes nothing.
- **A refusal completes the operation**, with the reason as its result (`shown: false`), instead of abandoning it: there is no request to answer, and nothing more to learn by trying again.

The order of a server at a provider ([ADR 0044](0044-servers-created-at-a-provider.md)) is the kind `server_order`, which settles these points:

- **Only the request that confirmed the order makes the change.** Every other attempt looks for the server by the label it carries, and buys nothing. The request alone holds what it sends, a first-boot script that is written nowhere; the intent holds the identifier of the order.
- **An attempt can say that nobody can tell any more** (`OperationUnverifiable`), here when the key the order was sent with is gone. The operation ends `unverified` at once: waiting seven days would change nothing.

The deletion of that server at its provider is the kind `server_deletion`. Asking twice deletes once, so any attempt asks. Since days may pass before the provider answers, every attempt first checks that the server was not connected to Shipkeep again meanwhile, and abandons the operation if it was.
