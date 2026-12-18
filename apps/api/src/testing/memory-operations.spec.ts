import { describe, expect, it } from 'vitest';

import type { OperationHandler } from '../modules/operations/application/ports';

import { memoryOperations } from './memory-operations';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NOW = new Date('2026-12-18T12:00:00Z');
const intent = { repository: `${ORG}/0190f5a8-7b1c-7e2d-8f3a-0000000000ab`, candidates: ['1'] };
const input = {
  organizationId: ORG,
  kind: 'registry_tag_deletion' as const,
  applicationId: null,
  intent,
};
const replay = { key: 'a'.repeat(64), request: 'b'.repeat(64) };

/** A handler that keeps the intent as given. */
const handler: OperationHandler = {
  intent: (value) => (value && typeof value === 'object' ? value : undefined),
  result: (value) => value ?? undefined,
  apply: () => Promise.resolve({}),
  completed: () => [],
  unverified: () => [],
};

/** CodeRabbit on #703: the memory store serializes what PostgreSQL does, so tests can trust it. */
describe('external operations in memory', () => {
  it("binds two overlapping requests with one key to one operation, as the key's lock does", async () => {
    const memory = memoryOperations();
    memory.operations.register('registry_tag_deletion', handler);
    const bound = await Promise.all([
      memory.operations.beginOnce(input, replay, NOW),
      memory.operations.beginOnce(input, replay, NOW),
    ]);
    expect(new Set(bound.map((one) => one.id)).size).toBe(1);
    expect(bound.filter((one) => one.earlier)).toHaveLength(1);
    expect(memory.rows.size).toBe(1);
    expect(memory.scheduled).toHaveLength(1);
  });

  it('keeps a failed transaction to itself: another waits for it, then commits its own', async () => {
    const memory = memoryOperations();
    memory.operations.register('registry_tag_deletion', handler);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const failing = memory.store.tenant(ORG, async () => {
      // Its nested begin joins it, and goes with it.
      await memory.operations.begin(input, NOW);
      await gate;
      throw new Error('the command failed');
    });
    const other = memory.operations.begin(input, NOW);
    release();
    await expect(failing).rejects.toThrow('the command failed');
    const id = await other;
    expect([...memory.rows.keys()]).toEqual([id]);
  });

  it('locks a key only within a transaction', async () => {
    const memory = memoryOperations();
    await expect(memory.store.lockKey(replay.key)).rejects.toThrow('transaction');
    await memory.store.tenant(ORG, () => memory.store.lockKey(replay.key));
  });
});
