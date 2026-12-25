import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, type DomainError } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  CLAIM_MARGIN_MS,
  CLAIM_MS,
  ENDED,
  type ExternalOperation,
  KEPT_AFTER_END_MS,
  type OperationKind,
  type OperationReplay,
  operationReplay,
  overdue,
} from '../domain/external-operation';

import {
  EXTERNAL_OPERATION_STORE,
  type ExternalOperationStore,
  OPERATION_RECOVERY,
  type ClaimFence,
  OperationAbandoned,
  type OperationHandler,
  OperationInProgress,
  type OperationRecovery,
  OperationUnverifiable,
} from './ports';

/**
 * An operation no attempt touched for this long is taken up by the organization's sweep: as long
 * as a claim, so that an attempt still at work keeps it.
 */
export const SWEEP_AFTER_MS = CLAIM_MS;
/** The most operations one sweep takes up; the next sweep takes the rest. */
const SWEEP_BATCH = 50;

/** What records an operation. Only what the kind's handler reads of `intent` is stored. */
export interface OperationInput {
  readonly organizationId: string;
  readonly kind: OperationKind;
  readonly applicationId: string | null;
  readonly intent: unknown;
}

/**
 * Durable external operations (ADR 0036): an intent recorded before a change outside PostgreSQL,
 * the change made outside any transaction, its result recorded, then audited once. A recovery job,
 * queued with the intent, takes up an operation that the attempt which recorded it did not finish:
 * after a crash, a restart or an audit outage. The organization's periodic sweep takes up any
 * operation that job left: its retries ran out, or it expired.
 */
@Injectable()
export class ExternalOperations {
  private readonly handlers = new Map<OperationKind, OperationHandler>();

  constructor(
    @Inject(EXTERNAL_OPERATION_STORE) private readonly store: ExternalOperationStore,
    @Inject(OPERATION_RECOVERY) private readonly recovery: OperationRecovery,
    private readonly events: DomainEventBus,
  ) {}

  /** The kind's handler, registered once by the module that makes such changes. */
  register<Intent, Result>(kind: OperationKind, handler: OperationHandler<Intent, Result>): void {
    if (this.handlers.has(kind)) throw new Error(`a handler for ${kind} is registered already`);
    this.handlers.set(kind, handler);
  }

  /**
   * Records a pending operation and queues its recovery, in one tenant transaction, before
   * anything changes outside. Only what the kind's handler reads of the intent is stored.
   * Operations that ended long ago go at the same time.
   */
  async begin(input: OperationInput, now = new Date(), replay?: OperationReplay): Promise<string> {
    const handler = this.handler(input.kind);
    const intent = handler.intent(input.intent);
    if (intent === undefined) throw new Error('invalid operation intent');
    const id = uuidv7();
    await this.store.tenant(input.organizationId, async () => {
      await this.store.insert({
        ...input,
        id,
        // The key it was recorded with, beside what its handler reads.
        intent: replay ? { ...(intent as object), replay } : intent,
        now,
      });
      await this.recovery.schedule(input.organizationId, id);
      await this.recovery.watch(input.organizationId);
      await this.store.prune(input.organizationId, new Date(now.getTime() - KEPT_AFTER_END_MS));
    });
    return id;
  }

  /**
   * `begin`, for a request with an `Idempotency-Key` (#600): under a lock on the key until its
   * tenant transaction ends, the operation an earlier request with the key recorded, or else a new
   * one, recorded with the key. A key whose operation ended abandoned or unverified is free again.
   * The same key with another request is refused.
   */
  async beginOnce(
    input: OperationInput,
    replay: OperationReplay,
    now = new Date(),
  ): Promise<{ readonly id: string; readonly earlier: boolean }> {
    return this.once(input.organizationId, replay, () => Promise.resolve(input), now);
  }

  /**
   * `beginOnce`, for an operation whose own transaction records more than its intent: `prepare`
   * does that and answers the input, only when no earlier request with the key did. With `ended`,
   * one that ended abandoned or unverified counts too: what the first request recorded with its
   * operation is there whatever became of it.
   */
  async once(
    organizationId: string,
    replay: OperationReplay,
    prepare: () => Promise<OperationInput>,
    now = new Date(),
    ended = false,
  ): Promise<{ readonly id: string; readonly earlier: boolean }> {
    const key = checkedReplay(replay);
    return this.store.tenant(organizationId, async () => {
      await this.store.lockKey(key.key);
      const earlier = sameRequest(await this.store.keyed(organizationId, key.key, ended), key);
      if (earlier) return { id: earlier, earlier: true };
      return { id: await this.begin(await prepare(), now, key), earlier: false };
    });
  }

  /**
   * The operation an earlier request with this key recorded, read without its lock; with `ended`,
   * one that ended abandoned or unverified too.
   */
  async keyed(
    organizationId: string,
    replay: OperationReplay,
    ended = false,
  ): Promise<string | undefined> {
    const key = checkedReplay(replay);
    return sameRequest(
      await this.store.tenant(organizationId, () =>
        this.store.keyed(organizationId, key.key, ended),
      ),
      key,
    );
  }

  /**
   * Applies the operation if no attempt has, records its result, then completes it with its audit
   * in one transaction. Returns the operation once it has ended, whatever attempt ended it. Throws
   * when it cannot finish yet: the change could not be made or checked, or the audit failed. The
   * recovery job then tries again, and ends it unverified once that has lasted long enough. The
   * attempt that began it may pass its own handler, the one registered for its kind otherwise.
   * The clock is read at each step, the claim's included: an attempt may come long after the run
   * that calls it began. A recovery job passes its pg-boss signal as `cancel`: once it aborts, the
   * attempt starts nothing more outside and stops as at its fence. A handler that finds its change
   * known not to have happened abandons it (`OperationAbandoned`): the operation ends abandoned,
   * audited, and this throws the handler's refusal.
   */
  async run(
    organizationId: string,
    id: string,
    clock: () => Date = () => new Date(),
    own?: OperationHandler,
    cancel?: AbortSignal,
  ): Promise<ExternalOperation> {
    let operation = await this.read(organizationId, id);
    if (ENDED.has(operation.state)) return operation;
    const handler = own ?? this.handler(operation.kind);
    if (operation.state === 'pending') {
      // A job pg-boss cancelled takes no claim.
      if (cancel?.aborted) throw new Error('external operation attempt cancelled');
      // One attempt applies it at a time: another that came meanwhile could still change the
      // outside world after this one recorded what it saw.
      const taken = clock();
      const claim = new Date(taken.getTime() + CLAIM_MS);
      const mine = await this.store.tenant(organizationId, () =>
        this.store.claim(organizationId, id, taken, claim),
      );
      if (mine)
        try {
          await this.attempt(organizationId, id, handler, clock, claim, cancel);
        } catch (error: unknown) {
          // Whatever failed once the claim was taken, a kind that allows it lets the next attempt
          // take over at once. Only while the row is pending and the claim still this attempt's:
          // a recorded operation, or one another attempt holds, stays as it is.
          if (handler.releaseOnFailure) await this.release(organizationId, id, claim);
          throw error;
        }
      operation = await this.read(organizationId, id);
      if (ENDED.has(operation.state)) return operation;
    }
    // Still pending: another attempt holds it, and recovery looks again later.
    if (operation.state !== 'applied') throw new OperationInProgress();
    const result = handler.result(operation.result);
    if (result === undefined) throw new Error('invalid operation result');
    // The audit and the end in one transaction: an audit store that fails leaves it applied.
    const now = clock();
    await this.store.tenant(organizationId, async () => {
      // One completion at a time per result, for a kind that compares them: of two operations
      // that found one change outside, the first audits it written, the other repeated.
      const compared = handler.repeated ? JSON.stringify(result) : undefined;
      if (compared !== undefined)
        await this.store.lockKey(
          createHash('sha256').update(`result:${operation.kind}:${compared}`).digest('hex'),
        );
      if (!(await this.store.end(organizationId, id, 'completed', now))) return;
      const earlier =
        compared !== undefined
          ? await this.store.completedWith(organizationId, operation.kind, result, id)
          : undefined;
      await this.events.publish(
        earlier && handler.repeated
          ? handler.repeated(operation, result, earlier, now)
          : handler.completed(operation, result, now),
      );
      await handler.ended?.(operation, { state: 'completed', result }, now);
    });
    return this.read(organizationId, id);
  }

  /**
   * One attempt under the claim `claim`: applies the operation and records what it did, or ends
   * it abandoned or unverified. Returns without recording anything when another attempt took the
   * operation over meanwhile: the caller then follows what is stored.
   */
  private async attempt(
    organizationId: string,
    id: string,
    handler: OperationHandler,
    clock: () => Date,
    claim: Date,
    cancel?: AbortSignal,
  ): Promise<void> {
    // As claimed: its attempts count this one, so the handler can tell a first attempt, before
    // which nothing was sent outside.
    const operation = await this.read(organizationId, id);
    // The handler starts nothing outside past this deadline, so that by the time another attempt
    // may take over, this one's client has given up on every change it sent. A registry may still
    // carry out late a request it received: that limit no client can fence is documented in ADR
    // 0036 and pinned by the residual-risk tests of image retention. The signal aborts at the
    // deadline too, by the clock's time, the wall clock outside tests, timed from now that the
    // claim is held; and when the job is cancelled, if it is first.
    const deadline = claim.getTime() - CLAIM_MARGIN_MS;
    const stop = new AbortController();
    const left = deadline - clock().getTime();
    const timer =
      left > 0
        ? setTimeout(() => {
            stop.abort();
          }, left)
        : undefined;
    if (left <= 0) stop.abort();
    const signal = cancel ? AbortSignal.any([stop.signal, cancel]) : stop.signal;
    const fence: ClaimFence = {
      inTime: () => !signal.aborted && clock().getTime() < deadline,
      signal,
    };
    let result: unknown;
    try {
      result = await handler.apply(operation, fence);
    } catch (error: unknown) {
      const now = clock();
      // Known not to have happened: ended so, audited once, and the refusal is the answer. Unless
      // another attempt took it over meanwhile: its refusal is then stale, and what is stored is
      // followed instead (CodeRabbit on #703).
      if (error instanceof OperationAbandoned && handler.abandoned) {
        if (await this.endAbandoned(operation, handler, error.refusal, now, claim))
          throw error.refusal;
        return;
      }
      // Stopped at its fence, by its deadline or its job's end: another attempt goes on from
      // there, whatever the operation's age. Only an outcome that stays unknowable past seven days
      // ends it unverified, or one that the handler knows nobody can tell any more.
      if (
        !(error instanceof OperationUnverifiable) &&
        (!fence.inTime() || !overdue(operation, now))
      )
        throw error;
      // Only a pending operation ends unverified: one that another attempt recorded meanwhile
      // completes with that attempt's result.
      await this.endUnverified(operation, handler, now, claim);
      return;
    } finally {
      clearTimeout(timer);
    }
    // An attempt that took over past the claim records its own result: this one is dropped. What
    // is recorded is what the kind's handler reads of it, as for an intent: two operations that
    // found one change outside hold the same result (CodeRabbit on #704).
    await this.store.tenant(organizationId, () =>
      this.store.applied(organizationId, id, handler.result(result) ?? result, clock(), claim),
    );
  }

  /**
   * Takes up again the organization's operations that have not ended and that no attempt touched
   * for SWEEP_AFTER_MS: those whose own recovery job ran out or expired. Each runs as recovery
   * would run it. Returns how many were taken up and how many are still not finished.
   */
  async sweep(
    organizationId: string,
    clock: () => Date = () => new Date(),
    cancel?: AbortSignal,
  ): Promise<{ taken: number; left: number }> {
    const before = new Date(clock().getTime() - SWEEP_AFTER_MS);
    const ids = await this.store.tenant(organizationId, () =>
      this.store.unfinished(organizationId, before, SWEEP_BATCH),
    );
    let taken = 0;
    let left = 0;
    for (const id of ids) {
      // A sweep whose job pg-boss cancelled starts no further operation: the next sweep does.
      if (cancel?.aborted) break;
      taken++;
      // Touched first, so that one that keeps failing goes behind the others: the next sweep
      // takes those, and a batch of lasting failures never holds the rest back.
      await this.store.tenant(organizationId, () => this.store.touch(organizationId, id, clock()));
      try {
        const operation = await this.run(organizationId, id, clock, undefined, cancel);
        if (!ENDED.has(operation.state)) left++;
      } catch {
        // The next sweep tries again: the error may carry the outside world's details.
        left++;
      }
    }
    return { taken, left };
  }

  /** The operation as stored, its intent checked by its kind's handler. */
  find(organizationId: string, id: string): Promise<ExternalOperation> {
    return this.read(organizationId, id);
  }

  private async endUnverified(
    operation: ExternalOperation,
    handler: OperationHandler,
    now: Date,
    claim: Date,
  ): Promise<void> {
    const { organizationId, id } = operation;
    await this.store.tenant(organizationId, async () => {
      if (!(await this.store.end(organizationId, id, 'unverified', now, claim))) return;
      await this.events.publish(handler.unverified(operation, now));
      await handler.ended?.(operation, { state: 'unverified' }, now);
    });
  }

  /**
   * Only while the attempt that abandons it still holds its claim: another may have taken over.
   * Whether it ended it.
   */
  private async endAbandoned(
    operation: ExternalOperation,
    handler: OperationHandler,
    refusal: DomainError,
    now: Date,
    claim: Date,
  ): Promise<boolean> {
    const { organizationId, id } = operation;
    return this.store.tenant(organizationId, async () => {
      if (!(await this.store.end(organizationId, id, 'abandoned', now, claim))) return false;
      await this.events.publish(handler.abandoned?.(operation, refusal, now) ?? []);
      await handler.ended?.(operation, { state: 'abandoned', refusal }, now);
      return true;
    });
  }

  /** The failed attempt lets go of its claim; if that fails too, the claim lapses in its time. */
  private async release(organizationId: string, id: string, claim: Date): Promise<void> {
    try {
      await this.store.tenant(organizationId, () => this.store.release(organizationId, id, claim));
    } catch {
      // The attempt's own error is the one to report.
    }
  }

  private async read(organizationId: string, id: string): Promise<ExternalOperation> {
    const operation = await this.store.tenant(organizationId, () =>
      this.store.find(organizationId, id),
    );
    if (!operation) throw new Error('external operation not found');
    const handler = this.handler(operation.kind);
    const intent = handler.intent(operation.intent);
    if (intent === undefined) throw new Error('invalid operation intent');
    return { ...operation, intent };
  }

  private handler(kind: OperationKind): OperationHandler {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`no handler for ${kind}`);
    return handler;
  }
}

function checkedReplay(replay: OperationReplay): OperationReplay {
  const checked = operationReplay(replay);
  if (!checked) throw new Error('invalid idempotency key');
  return checked;
}

/** The operation's id when its request was this one; another request's is refused. */
function sameRequest(
  found: { readonly id: string; readonly request: string } | undefined,
  replay: OperationReplay,
): string | undefined {
  if (!found) return undefined;
  if (found.request !== replay.request)
    throw new ConflictError(
      'idempotency_key_reused',
      'The idempotency key belongs to a different request.',
    );
  return found.id;
}
