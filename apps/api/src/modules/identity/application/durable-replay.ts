/**
 * The `Idempotency-Key` of a command whose change outside PostgreSQL is a durable operation
 * (ADR 0036, #600). No transaction is held across such a command: the key is bound to its
 * operation in the short transaction that records it, and the operation's result, recorded in the
 * transaction that completes it, is the answer a retry with the key gets.
 */
export interface DurableReplay {
  /** The key's digest, bound to its route: never the key itself. */
  readonly key: string;
  /** The request's digest, with who sent it: the same key with another request is refused. */
  readonly request: string;
  /** Set by the command when its answer is an earlier request's. */
  replayed: boolean;
}
