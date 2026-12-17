import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import { memoryOperations } from '../../../testing/memory-operations';
import type { ExternalOperation } from '../domain/external-operation';

import type { OperationHandler } from './ports';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const REPOSITORY = `${ORG}/0190f5a8-7b1c-7e2d-8f3a-0000000000ab`;
const NOW = new Date('2026-12-17T12:00:00Z');

type Intent = { repository: string; candidates: string[] };
type Result = { deleted: string[]; kept: string[]; absent: string[]; failed: string[] };

/** A handler that counts its applications, whose answer a test may hold until it releases it. */
function handler(answer: Result = { deleted: ['1'], kept: [], absent: [], failed: [] }) {
  let applied = 0;
  let hold: Promise<void> | undefined;
  const subject: OperationHandler<Intent, Result> = {
    intent: (value) =>
      value && typeof value === 'object' && 'repository' in value ? (value as Intent) : undefined,
    result: (value) =>
      value && typeof value === 'object' && 'deleted' in value ? (value as Result) : undefined,
    apply: async () => {
      applied++;
      if (hold) await hold;
      return answer;
    },
    completed: (operation: ExternalOperation<Intent, Result>, result) => [
      createEvent({
        type: 'test.applied',
        organizationId: operation.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'operation', id: operation.id },
        payload: { deleted: result.deleted.join(',') },
        occurredAt: NOW,
      }),
    ],
    unverified: () => [],
  };
  return {
    subject,
    applied: () => applied,
    holdUntil: (released: Promise<void>) => {
      hold = released;
    },
  };
}

const intent: Intent = { repository: REPOSITORY, candidates: ['1'] };
const begin = (operations: ReturnType<typeof memoryOperations>['operations']) =>
  operations.begin(
    { organizationId: ORG, kind: 'registry_tag_deletion', applicationId: null, intent },
    NOW,
  );

describe('external operations', () => {
  it('records the operation and its recovery before anything else, and refuses a bad intent', async () => {
    const memory = memoryOperations();
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    expect(memory.rows.get(id)?.state).toBe('pending');
    expect(memory.scheduled).toEqual([id]);
    expect(memory.watched).toEqual([ORG]);
    expect(h.applied()).toBe(0);
    await expect(
      memory.operations.begin(
        {
          organizationId: ORG,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: { nope: 1 },
        },
        NOW,
      ),
    ).rejects.toThrow('invalid operation intent');
    expect(() => {
      memory.operations.register('registry_tag_deletion', h.subject);
    }).toThrow();
  });

  it('audits an operation once, whatever runs it again', async () => {
    const memory = memoryOperations();
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    for (let i = 0; i < 3; i++) await memory.operations.run(ORG, id, NOW);
    expect(h.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
    expect(memory.rows.get(id)?.state).toBe('completed');
  });

  it('keeps the first result of two attempts at once, and audits it once (ADR 0036)', async () => {
    const memory = memoryOperations();
    const first = handler({ deleted: ['1'], kept: [], absent: [], failed: [] });
    memory.operations.register('registry_tag_deletion', first.subject);
    const id = await begin(memory.operations);
    let release: () => void = () => undefined;
    first.holdUntil(new Promise<void>((resolve) => (release = resolve)));
    // The first attempt applies and waits; the second, recovery, applies too and records first.
    const slow = memory.operations.run(ORG, id, NOW);
    const fast = memory.operations.run(ORG, id, NOW);
    release();
    await Promise.all([slow, fast]);
    expect(memory.rows.get(id)?.state).toBe('completed');
    expect(memory.events).toHaveLength(1);
  });

  it('leaves an operation applied when its audit fails, and completes it on the next run', async () => {
    let down = true;
    const memory = memoryOperations({ failingAudit: () => down });
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, NOW)).rejects.toThrow('audit store down');
    expect(memory.rows.get(id)?.state).toBe('applied');
    down = false;
    await memory.operations.run(ORG, id, NOW);
    expect(h.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
  });

  it('never ends unverified an operation another attempt recorded: the late attempt completes it (CodeRabbit on #690)', async () => {
    let down = false;
    const memory = memoryOperations({ failingAudit: () => down });
    const ok = handler();
    memory.operations.register('registry_tag_deletion', ok.subject);
    const id = await begin(memory.operations);
    let fail: (error: Error) => void = () => undefined;
    const late: OperationHandler<Intent, Result> = {
      ...ok.subject,
      apply: () =>
        new Promise<Result>((_, reject) => {
          fail = reject;
        }),
      unverified: (operation) => [
        createEvent({
          type: 'test.unverified',
          organizationId: operation.organizationId,
          actor: SYSTEM_ACTOR,
          target: { type: 'operation', id: operation.id },
          payload: {},
          occurredAt: NOW,
        }),
      ],
    };
    const eightDays = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
    // Eight days on, one attempt waits for an answer from the registry.
    const first = memory.operations.run(ORG, id, eightDays, late);
    // Another records its result while the audit store is down: the operation stays applied.
    down = true;
    await expect(memory.operations.run(ORG, id, eightDays)).rejects.toThrow('audit store down');
    expect(memory.rows.get(id)?.state).toBe('applied');
    // The audit store is back, and the first attempt's answer is an error, past seven days.
    down = false;
    fail(new Error('registry down'));
    expect((await first).state).toBe('completed');
    expect(memory.events.map((event) => event.type)).toEqual(['test.applied']);
  });

  it("takes up in its organization's sweep an operation whose recovery job ran out (CodeRabbit on #690)", async () => {
    let down = true;
    const memory = memoryOperations({ failingAudit: () => down });
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, NOW)).rejects.toThrow('audit store down');
    // Its job gave up while the audit store was down; the store is back.
    down = false;
    // An operation touched a moment ago is left to the attempt at work on it.
    const soon = new Date(NOW.getTime() + 60_000);
    expect(await memory.operations.sweep(ORG, soon)).toEqual({ taken: 0, left: 0 });
    const hourLater = new Date(NOW.getTime() + 3600_000);
    expect(await memory.operations.sweep(ORG, hourLater)).toEqual({ taken: 1, left: 0 });
    expect(memory.rows.get(id)?.state).toBe('completed');
    expect(h.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
    expect(await memory.operations.sweep(ORG, hourLater)).toEqual({ taken: 0, left: 0 });
  });

  it('counts what a sweep could not finish, for the next one', async () => {
    const memory = memoryOperations({ failingAudit: () => true });
    memory.operations.register('registry_tag_deletion', handler().subject);
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, NOW)).rejects.toThrow('audit store down');
    const hourLater = new Date(NOW.getTime() + 3600_000);
    expect(await memory.operations.sweep(ORG, hourLater)).toEqual({ taken: 1, left: 1 });
    expect(memory.rows.get(id)?.state).toBe('applied');
  });

  it('deletes the operations that ended 30 days ago when it records a new one', async () => {
    const memory = memoryOperations();
    memory.operations.register('registry_tag_deletion', handler().subject);
    const old = await begin(memory.operations);
    await memory.operations.run(ORG, old, NOW);
    const later = new Date(NOW.getTime() + 31 * 24 * 3600 * 1000);
    await memory.operations.begin(
      { organizationId: ORG, kind: 'registry_tag_deletion', applicationId: null, intent },
      later,
    );
    expect(memory.rows.has(old)).toBe(false);
  });
});
