import { AsyncLocalStorage } from 'node:async_hooks';

import type { DomainEvent } from '@shipkeep/domain';

import type { DomainEventBus } from '../platform/events/domain-event-bus';
import { ExternalOperations } from '../modules/operations/application/external-operations';
import type {
  ExternalOperationStore,
  OperationRecovery,
} from '../modules/operations/application/ports';
import {
  type ExternalOperation,
  operationReplay,
  type OperationState,
} from '../modules/operations/domain/external-operation';

const LEAVES: Record<'completed' | 'abandoned' | 'unverified', OperationState[]> = {
  completed: ['applied'],
  abandoned: ['pending'],
  unverified: ['pending'],
};

/**
 * External operations in memory, for unit tests: the store keeps the conditional rules of the
 * PostgreSQL one, and a transaction whose events fail to publish leaves the operation as it was.
 * Transactions run one at a time, each owned by the async flow that opened it, where a nested one
 * joins: what a key's lock serializes in PostgreSQL is serialized here too (CodeRabbit on #703).
 */
export interface MemoryOperations {
  readonly operations: ExternalOperations;
  readonly rows: Map<string, Row>;
  readonly scheduled: string[];
  /** The organizations whose sweep was scheduled. */
  readonly watched: string[];
  readonly events: DomainEvent[];
  readonly store: ExternalOperationStore;
}

type Row = ExternalOperation & { endedAt: Date | null; updatedAt: Date; claimedUntil: Date | null };

export function memoryOperations(
  options: { failingAudit?: (batch: DomainEvent[]) => boolean } = {},
): MemoryOperations {
  const rows = new Map<string, Row>();
  const scheduled: string[] = [];
  const watched: string[] = [];
  const events: DomainEvent[] = [];
  // The transaction of the async flow that opened it, and the end of the one under way.
  const owner = new AsyncLocalStorage<symbol>();
  let free: Promise<void> = Promise.resolve();
  const store: ExternalOperationStore = {
    async tenant(_organizationId, work) {
      // Within its owner's transaction, a nested one joins it.
      if (owner.getStore()) return work();
      const previous = free;
      let done: () => void = () => undefined;
      free = new Promise<void>((resolve) => (done = resolve));
      await previous;
      try {
        return await owner.run(Symbol('transaction'), async () => {
          // A transaction: the row changes it made apply only if it ends without an error.
          const snapshot = new Map([...rows].map(([id, row]) => [id, { ...row }]));
          const published = events.length;
          try {
            return await work();
          } catch (error: unknown) {
            rows.clear();
            for (const [id, row] of snapshot) rows.set(id, row);
            // The audit rows go with the transaction too.
            events.length = published;
            throw error;
          }
        });
      } finally {
        done();
      }
    },
    insert: (operation) => {
      rows.set(operation.id, {
        id: operation.id,
        organizationId: operation.organizationId,
        kind: operation.kind,
        applicationId: operation.applicationId,
        intent: structuredClone(operation.intent),
        state: 'pending',
        result: null,
        attempts: 0,
        createdAt: operation.now,
        updatedAt: operation.now,
        claimedUntil: null,
        endedAt: null,
      });
      return Promise.resolve();
    },
    find: (organizationId, id) => {
      const row = rows.get(id);
      return Promise.resolve(row && row.organizationId === organizationId ? { ...row } : undefined);
    },
    // Transactions run one at a time: holding one holds the key until it ends.
    lockKey: () =>
      owner.getStore()
        ? Promise.resolve()
        : Promise.reject(new Error('a key is locked within a transaction')),
    keyed: (organizationId, key, ended = false) => {
      const found = [...rows.values()]
        .filter(
          (row) =>
            row.organizationId === organizationId &&
            (ended || (row.state !== 'abandoned' && row.state !== 'unverified')) &&
            operationReplay((row.intent as Record<string, unknown>)['replay'])?.key === key,
        )
        .at(-1);
      const replay = operationReplay(
        (found?.intent as Record<string, unknown> | undefined)?.['replay'],
      );
      return Promise.resolve(
        found && replay ? { id: found.id, request: replay.request } : undefined,
      );
    },
    claim: (_organizationId, id, now, until) => {
      const row = rows.get(id);
      if (row?.state !== 'pending' || (row.claimedUntil && row.claimedUntil > now))
        return Promise.resolve(false);
      rows.set(id, { ...row, attempts: row.attempts + 1, claimedUntil: until, updatedAt: now });
      return Promise.resolve(true);
    },
    applied: (_organizationId, id, result, now, claim) => {
      const row = rows.get(id);
      if (row?.state !== 'pending' || row.claimedUntil?.getTime() !== claim.getTime())
        return Promise.resolve(false);
      rows.set(id, { ...row, state: 'applied', result: structuredClone(result), updatedAt: now });
      return Promise.resolve(true);
    },
    release: (_organizationId, id, claim) => {
      const row = rows.get(id);
      if (row?.state === 'pending' && row.claimedUntil?.getTime() === claim.getTime())
        rows.set(id, { ...row, claimedUntil: null });
      return Promise.resolve();
    },
    end: (_organizationId, id, state, now, claim) => {
      const row = rows.get(id);
      if (!row || !LEAVES[state].includes(row.state)) return Promise.resolve(false);
      if (claim && row.claimedUntil?.getTime() !== claim.getTime()) return Promise.resolve(false);
      rows.set(id, { ...row, state, endedAt: now, updatedAt: now });
      return Promise.resolve(true);
    },
    completedWith: (organizationId, kind, result, except) =>
      Promise.resolve(
        [...rows.values()]
          .filter(
            (row) =>
              row.organizationId === organizationId &&
              row.kind === kind &&
              row.state === 'completed' &&
              row.id !== except &&
              // As jsonb compares them: the same keys and values, whatever their order.
              sorted(row.result) === sorted(result),
          )
          .sort((a, b) => (a.endedAt?.getTime() ?? 0) - (b.endedAt?.getTime() ?? 0))
          .at(0)?.id,
      ),
    unfinished: (organizationId, before, limit) =>
      Promise.resolve(
        [...rows.values()]
          .filter(
            (row) =>
              row.organizationId === organizationId && !row.endedAt && row.updatedAt < before,
          )
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
          .slice(0, limit)
          .map((row) => row.id),
      ),
    touch: (_organizationId, id, now) => {
      const row = rows.get(id);
      if (row && !row.endedAt) rows.set(id, { ...row, updatedAt: now });
      return Promise.resolve();
    },
    prune: (_organizationId, before) => {
      let count = 0;
      for (const [id, row] of rows)
        if (row.endedAt && row.endedAt < before) {
          rows.delete(id);
          count++;
        }
      return Promise.resolve(count);
    },
  };
  const recovery: OperationRecovery = {
    schedule: (_organizationId, id) => {
      scheduled.push(id);
      return Promise.resolve();
    },
    watch: (organizationId) => {
      watched.push(organizationId);
      return Promise.resolve();
    },
  };
  const bus = {
    publish: (batch: DomainEvent[]) => {
      if (options.failingAudit?.(batch)) return Promise.reject(new Error('audit store down'));
      events.push(...batch);
      return Promise.resolve();
    },
  } as unknown as DomainEventBus;
  return {
    operations: new ExternalOperations(store, recovery, bus),
    rows,
    scheduled,
    watched,
    events,
    store,
  };
}

/** A value as JSON with its keys sorted. */
function sorted(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}
