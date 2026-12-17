import type { DomainEvent } from '@shipkeep/domain';

import type { DomainEventBus } from '../platform/events/domain-event-bus';
import { ExternalOperations } from '../modules/operations/application/external-operations';
import type {
  ExternalOperationStore,
  OperationRecovery,
} from '../modules/operations/application/ports';
import type {
  ExternalOperation,
  OperationState,
} from '../modules/operations/domain/external-operation';

const LEAVES: Record<'completed' | 'abandoned' | 'unverified', OperationState[]> = {
  completed: ['applied'],
  abandoned: ['pending'],
  unverified: ['pending', 'applied'],
};

/**
 * External operations in memory, for unit tests: the store keeps the conditional rules of the
 * PostgreSQL one, and a transaction whose events fail to publish leaves the operation as it was.
 */
export interface MemoryOperations {
  readonly operations: ExternalOperations;
  readonly rows: Map<string, ExternalOperation & { endedAt: Date | null }>;
  readonly scheduled: string[];
  readonly events: DomainEvent[];
  readonly store: ExternalOperationStore;
}

export function memoryOperations(options: { failingAudit?: () => boolean } = {}): MemoryOperations {
  const rows = new Map<string, ExternalOperation & { endedAt: Date | null }>();
  const scheduled: string[] = [];
  const events: DomainEvent[] = [];
  let pending: (() => void)[] | undefined;
  const store: ExternalOperationStore = {
    async tenant(_organizationId, work) {
      if (pending) return work();
      // A transaction: the row changes it made apply only if it ends without an error.
      pending = [];
      const snapshot = new Map([...rows].map(([id, row]) => [id, { ...row }]));
      try {
        const value = await work();
        return value;
      } catch (error: unknown) {
        rows.clear();
        for (const [id, row] of snapshot) rows.set(id, row);
        throw error;
      } finally {
        pending = undefined;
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
        endedAt: null,
      });
      return Promise.resolve();
    },
    find: (organizationId, id) => {
      const row = rows.get(id);
      return Promise.resolve(row && row.organizationId === organizationId ? { ...row } : undefined);
    },
    attempt: (_organizationId, id) => {
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, attempts: row.attempts + 1 });
      return Promise.resolve();
    },
    applied: (_organizationId, id, result) => {
      const row = rows.get(id);
      if (row?.state !== 'pending') return Promise.resolve(false);
      rows.set(id, { ...row, state: 'applied', result: structuredClone(result) });
      return Promise.resolve(true);
    },
    end: (_organizationId, id, state, now) => {
      const row = rows.get(id);
      if (!row || !LEAVES[state].includes(row.state)) return Promise.resolve(false);
      rows.set(id, { ...row, state, endedAt: now });
      return Promise.resolve(true);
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
  };
  const bus = {
    publish: (batch: DomainEvent[]) => {
      if (options.failingAudit?.()) return Promise.reject(new Error('audit store down'));
      events.push(...batch);
      return Promise.resolve();
    },
  } as unknown as DomainEventBus;
  return {
    operations: new ExternalOperations(store, recovery, bus),
    rows,
    scheduled,
    events,
    store,
  };
}
