import type { DomainError, DomainEvent } from '@shipkeep/domain';

import type { ExternalOperation, OperationKind } from '../domain/external-operation';

export const EXTERNAL_OPERATION_STORE = Symbol('ExternalOperationStore');
/**
 * The operations of one organization (ADR 0036). Every state change is one conditional update
 * from the state it expects: two attempts never both win a step, and none moves a row back.
 */
export interface ExternalOperationStore {
  /** Runs work in the organization's tenant transaction, joining one already open. */
  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** Records a pending operation. */
  insert(operation: {
    readonly id: string;
    readonly organizationId: string;
    readonly kind: OperationKind;
    readonly applicationId: string | null;
    readonly intent: unknown;
    readonly now: Date;
  }): Promise<void>;
  find(organizationId: string, id: string): Promise<ExternalOperation | undefined>;
  /** Locks an idempotency key's digest until the transaction ends: one request binds it. */
  lockKey(key: string): Promise<void>;
  /**
   * The latest operation recorded with the idempotency key's digest `key`, with its request's
   * digest. One that ended abandoned or unverified frees its key, unless `ended` asks for it too:
   * a retry is then a new request.
   */
  keyed(
    organizationId: string,
    key: string,
    ended?: boolean,
  ): Promise<{ readonly id: string; readonly request: string } | undefined>;
  /**
   * Claims a pending operation until `until`, counting the attempt; false when it is no longer
   * pending or another attempt's claim has not lapsed at `now`.
   */
  claim(organizationId: string, id: string, now: Date, until: Date): Promise<boolean>;
  /**
   * pending → applied with its result, by the attempt holding the claim `claim`; false when the
   * row was no longer pending, or another attempt claimed it since.
   */
  applied(
    organizationId: string,
    id: string,
    result: unknown,
    now: Date,
    claim: Date,
  ): Promise<boolean>;
  /**
   * Lets go of a claim the attempt holding it no longer needs: the next attempt takes the
   * operation up at once. Nothing when the row is no longer pending, or another attempt claimed it.
   */
  release(organizationId: string, id: string, claim: Date): Promise<void>;
  /**
   * applied → completed, or pending → abandoned or unverified, under the row's lock until the
   * transaction ends; false when the row was not in a state it can leave that way. With `claim`,
   * only while the attempt that holds that claim still holds it.
   */
  end(
    organizationId: string,
    id: string,
    state: 'completed' | 'abandoned' | 'unverified',
    now: Date,
    claim?: Date,
  ): Promise<boolean>;
  /**
   * The earliest operation of the organization and kind, other than `except`, completed with this
   * very result; undefined when there is none.
   */
  completedWith(
    organizationId: string,
    kind: OperationKind,
    result: unknown,
    except: string,
  ): Promise<string | undefined>;
  /** The organization's operations not ended and untouched since `before`, oldest first. */
  unfinished(organizationId: string, before: Date, limit: number): Promise<string[]>;
  /** Marks a not-ended operation as touched at `now`: a sweep then takes the others first. */
  touch(organizationId: string, id: string, now: Date): Promise<void>;
  /** Deletes the organization's operations that ended before `before`; returns how many. */
  prune(organizationId: string, before: Date): Promise<number>;
}

export const OPERATION_RECOVERY = Symbol('OperationRecovery');
/** Takes an operation up again later, should the attempt that recorded it not finish it. */
export interface OperationRecovery {
  /** Queued in the transaction that records the operation: one never exists without the other. */
  schedule(organizationId: string, id: string): Promise<void>;
  /**
   * Makes sure the organization's operations are swept periodically, in the same transaction:
   * an operation whose own job ran out, or expired, is still taken up again.
   */
  watch(organizationId: string): Promise<void>;
}

/**
 * What an attempt may still do outside while it holds its claim (ADR 0036): a change starts only
 * while `inTime()` answers true, checked right before the change is sent, and a wait before a
 * change (for a token, say) stops when `signal` aborts, at the same moment. Past it, another
 * attempt may take over, and this one's client has given up on every change it sent; a change
 * the outside system received and carries out late is the limit ADR 0036 documents.
 */
export interface ClaimFence {
  inTime(): boolean;
  readonly signal: AbortSignal;
}

/**
 * Thrown by a handler's `apply` when its change is known not to have happened and cannot: the
 * operation ends abandoned, audited by the handler's `abandoned`, and the attempt throws `refusal`,
 * which a request answers with (ADR 0036).
 */
export class OperationAbandoned extends Error {
  constructor(readonly refusal: DomainError) {
    super('external operation abandoned');
    this.name = 'OperationAbandoned';
  }
}

/**
 * Thrown by a handler's `apply` when nobody can tell any more whether its change happened, such as
 * without the key it was made with: the operation ends unverified at once, rather than after the
 * seven days that an outside world out of reach is given.
 */
export class OperationUnverifiable extends Error {
  constructor() {
    super('external operation unverifiable');
    this.name = 'OperationUnverifiable';
  }
}

/** Another attempt holds the operation, and has not recorded what it did yet. */
export class OperationInProgress extends Error {
  constructor() {
    super('external operation in progress');
    this.name = 'OperationInProgress';
  }
}

/** How an operation ended, for what follows from it. */
export type OperationOutcome<Result = unknown> =
  | { readonly state: 'completed'; readonly result: Result }
  | { readonly state: 'abandoned'; readonly refusal: DomainError }
  | { readonly state: 'unverified' };

/** What one kind of operation does outside PostgreSQL, and how it is audited (ADR 0036). */
export interface OperationHandler<Intent = unknown, Result = unknown> {
  /**
   * The outside system refuses a change made twice by itself (a compare-and-swap, a name of the
   * change's own): an attempt that fails lets the next one take over at once, rather than once its
   * claim lapses. Without it, the claim holds until it lapses.
   */
  readonly releaseOnFailure?: boolean;
  /** A stored intent, or undefined when it is not one this kind writes. */
  intent(value: unknown): Intent | undefined;
  /** A stored result, or undefined when it is not one this kind writes. */
  result(value: unknown): Result | undefined;
  /**
   * Makes the change, idempotent by construction: a second attempt finds what the first did. It
   * throws when it cannot tell yet; never when the outcome is known. It starts no change outside
   * past its fence, and throws then: the attempt's claim is about to lapse, and another attempt
   * may take over and find what this one did.
   */
  apply(operation: ExternalOperation<Intent, Result>, fence: ClaimFence): Promise<Result>;
  /** The events that audit the operation once its result is recorded. */
  completed(operation: ExternalOperation<Intent, Result>, result: Result, now: Date): DomainEvent[];
  /** The events that audit an operation whose outcome stayed unknowable. */
  unverified(operation: ExternalOperation<Intent, Result>, now: Date): DomainEvent[];
  /**
   * For a kind whose result names the change outside itself (a commit, a pull request): the events
   * that audit an operation completed with the very result an earlier one of the organization
   * completed with, `earlier`. Both found one change outside: it is audited as written once, and
   * this one as repeated. A kind without it audits each operation as `completed` does.
   */
  repeated?(
    operation: ExternalOperation<Intent, Result>,
    result: Result,
    earlier: string,
    now: Date,
  ): DomainEvent[];
  /**
   * The events that audit an operation known not to have happened, which its `apply` abandoned
   * (`OperationAbandoned`). A kind without it never abandons: such an attempt only fails.
   */
  abandoned?(
    operation: ExternalOperation<Intent, Result>,
    refusal: DomainError,
    now: Date,
  ): DomainEvent[];
  /**
   * What follows from the operation's end inside PostgreSQL, once it is audited and in the very
   * transaction that ends it: done once, or not at all. Whatever it throws leaves the operation as
   * it was, and recovery comes back to it: a refusal that would last is for it to catch.
   */
  ended?(
    operation: ExternalOperation<Intent, Result>,
    outcome: OperationOutcome<Result>,
    now: Date,
  ): Promise<void>;
}
