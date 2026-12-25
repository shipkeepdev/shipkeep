import { ConflictError, createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryOperations } from '../../../testing/memory-operations';
import { CLAIM_MARGIN_MS, CLAIM_MS, type ExternalOperation } from '../domain/external-operation';

import {
  type ClaimFence,
  OperationAbandoned,
  type OperationHandler,
  OperationUnverifiable,
} from './ports';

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
    // The fields it reads, and nothing else.
    intent: (value) => {
      if (!value || typeof value !== 'object' || !('repository' in value)) return undefined;
      const { repository, candidates } = value as Intent;
      return { repository, candidates };
    },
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

  it('stores only the intent its handler reads (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    memory.operations.register('registry_tag_deletion', handler().subject);
    const id = await memory.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: { ...intent, token: 'sk_test_fake_never_stored' },
      },
      NOW,
    );
    expect(memory.rows.get(id)?.intent).toEqual(intent);
  });

  it('audits an operation once, whatever runs it again', async () => {
    const memory = memoryOperations();
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    for (let i = 0; i < 3; i++) await memory.operations.run(ORG, id, () => NOW);
    expect(h.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
    expect(memory.rows.get(id)?.state).toBe('completed');
  });

  it('applies an operation one attempt at a time: another meanwhile leaves it to the first (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const first = handler({ deleted: ['1'], kept: [], absent: [], failed: [] });
    memory.operations.register('registry_tag_deletion', first.subject);
    const id = await begin(memory.operations);
    let release: () => void = () => undefined;
    first.holdUntil(new Promise<void>((resolve) => (release = resolve)));
    // The first attempt applies and waits; recovery comes meanwhile and does not apply it.
    const slow = memory.operations.run(ORG, id, () => NOW);
    await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow(
      'external operation in progress',
    );
    release();
    expect((await slow).state).toBe('completed');
    expect(first.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
    // Recovery, looking again, finds it ended.
    expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('completed');
  });

  it("lets another attempt take over once a claim lapsed, and drops the lost attempt's late result", async () => {
    const memory = memoryOperations();
    const taker = handler({ deleted: [], kept: [], absent: ['1'], failed: [] });
    memory.operations.register('registry_tag_deletion', taker.subject);
    const id = await begin(memory.operations);
    let release: () => void = () => undefined;
    const lost = handler({ deleted: ['1'], kept: [], absent: [], failed: [] });
    lost.holdUntil(new Promise<void>((resolve) => (release = resolve)));
    const first = memory.operations.run(ORG, id, () => NOW, lost.subject);
    // Past the claim, the first attempt is taken for lost: recovery takes over and completes it.
    const later = new Date(NOW.getTime() + 31 * 60 * 1000);
    expect((await memory.operations.run(ORG, id, () => later)).state).toBe('completed');
    release();
    expect((await first).state).toBe('completed');
    expect(memory.events).toHaveLength(1);
    expect(memory.rows.get(id)?.result).toEqual({
      deleted: [],
      kept: [],
      absent: ['1'],
      failed: [],
    });
  });

  it('records nothing from an attempt whose claim lapsed, even when it answers first', async () => {
    const memory = memoryOperations();
    const taker = handler({ deleted: [], kept: [], absent: ['1'], failed: [] });
    memory.operations.register('registry_tag_deletion', taker.subject);
    const id = await begin(memory.operations);
    const lost = handler({ deleted: [], kept: [], absent: [], failed: ['1'] });
    let releaseLost: () => void = () => undefined;
    lost.holdUntil(new Promise<void>((resolve) => (releaseLost = resolve)));
    let releaseTaker: () => void = () => undefined;
    taker.holdUntil(new Promise<void>((resolve) => (releaseTaker = resolve)));
    const first = memory.operations.run(ORG, id, () => NOW, lost.subject);
    const later = new Date(NOW.getTime() + 31 * 60 * 1000);
    const second = memory.operations.run(ORG, id, () => later);
    // The lost attempt answers while the one that took over still works: it records nothing.
    releaseLost();
    await expect(first).rejects.toThrow('external operation in progress');
    expect(memory.rows.get(id)?.state).toBe('pending');
    releaseTaker();
    expect((await second).state).toBe('completed');
    expect(memory.rows.get(id)?.result).toEqual({
      deleted: [],
      kept: [],
      absent: ['1'],
      failed: [],
    });
    expect(memory.events).toHaveLength(1);
  });

  it('tells the handler to start nothing outside from a margin before its claim lapses (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const h = handler();
    let time = NOW;
    const seen: boolean[] = [];
    memory.operations.register('registry_tag_deletion', {
      ...h.subject,
      apply: (_operation, fence) => {
        seen.push(fence.inTime());
        time = new Date(NOW.getTime() + CLAIM_MS - CLAIM_MARGIN_MS - 1);
        seen.push(fence.inTime());
        time = new Date(NOW.getTime() + CLAIM_MS - CLAIM_MARGIN_MS);
        seen.push(fence.inTime());
        return Promise.resolve({ deleted: [], kept: [], absent: [], failed: [] });
      },
    });
    const id = await begin(memory.operations);
    await memory.operations.run(ORG, id, () => time);
    expect(seen).toEqual([true, true, false]);
  });

  it('aborts the fence at the same moment, so that a wait outside stops there (CodeRabbit on #690)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const memory = memoryOperations();
      const h = handler();
      let fence: ClaimFence | undefined;
      let release: () => void = () => undefined;
      memory.operations.register('registry_tag_deletion', {
        ...h.subject,
        apply: (operation, given) => {
          fence = given;
          return new Promise((resolve) => {
            release = () => {
              resolve(h.subject.apply(operation, given));
            };
          });
        },
      });
      const id = await begin(memory.operations);
      const running = memory.operations.run(ORG, id, () => NOW);
      await vi.advanceTimersByTimeAsync(CLAIM_MS - CLAIM_MARGIN_MS - 1);
      expect(fence?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fence?.signal.aborted).toBe(true);
      release();
      expect((await running).state).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('times the fence from when the claim is held, and closes it at once past its deadline (CodeRabbit on #690)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const memory = memoryOperations();
      const h = handler();
      const fences: ClaimFence[] = [];
      let release: () => void = () => undefined;
      memory.operations.register('registry_tag_deletion', {
        ...h.subject,
        apply: (operation, fence) => {
          fences.push(fence);
          return new Promise((resolve) => {
            release = () => {
              resolve(h.subject.apply(operation, fence));
            };
          });
        },
      });
      // Taking the claim takes five seconds: the clock reads later once it is held.
      const first = await begin(memory.operations);
      let reads = 0;
      const slow = () => (reads++ === 0 ? NOW : new Date(NOW.getTime() + 5000));
      const running = memory.operations.run(ORG, first, slow);
      await vi.advanceTimersByTimeAsync(CLAIM_MS - CLAIM_MARGIN_MS - 5000 - 1);
      expect(fences[0]?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fences[0]?.signal.aborted).toBe(true);
      release();
      await running;
      // Held only past its deadline: the fence is closed from the start.
      const second = await begin(memory.operations);
      reads = 0;
      const late = () =>
        reads++ === 0 ? NOW : new Date(NOW.getTime() + CLAIM_MS - CLAIM_MARGIN_MS);
      const stopped = memory.operations.run(ORG, second, late);
      await vi.advanceTimersByTimeAsync(0);
      expect(fences[1]?.signal.aborted).toBe(true);
      expect(fences[1]?.inTime()).toBe(false);
      release();
      await stopped;
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps pending, even past seven days, an operation whose attempt its fence stopped (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const h = handler();
    const eightDays = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
    let time = eightDays;
    // Its deletions take the whole claim: it stops at the fence, as a fenced handler does.
    memory.operations.register('registry_tag_deletion', {
      ...h.subject,
      apply: (_operation, fence) => {
        time = new Date(eightDays.getTime() + CLAIM_MS - CLAIM_MARGIN_MS);
        if (!fence.inTime()) return Promise.reject(new Error('stopped at the fence'));
        return Promise.resolve({ deleted: [], kept: [], absent: [], failed: [] });
      },
    });
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, () => time)).rejects.toThrow();
    expect(memory.rows.get(id)?.state).toBe('pending');
    expect(memory.events).toHaveLength(0);
  });

  it('stops an attempt whose job was cancelled, and keeps the operation pending (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const h = handler();
    const eightDays = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
    const job = new AbortController();
    const seen: [boolean, boolean][] = [];
    memory.operations.register('registry_tag_deletion', {
      ...h.subject,
      apply: (_operation, fence) => {
        job.abort();
        seen.push([fence.inTime(), fence.signal.aborted]);
        return Promise.reject(new Error('stopped'));
      },
    });
    const id = await begin(memory.operations);
    await expect(
      memory.operations.run(ORG, id, () => eightDays, undefined, job.signal),
    ).rejects.toThrow();
    expect(seen).toEqual([[false, true]]);
    expect(memory.rows.get(id)?.state).toBe('pending');
    expect(memory.events).toHaveLength(0);
    // A job cancelled before it starts claims nothing.
    const other = await begin(memory.operations);
    await expect(
      memory.operations.run(ORG, other, () => eightDays, undefined, job.signal),
    ).rejects.toThrow();
    expect(memory.rows.get(other)?.attempts).toBe(0);
  });

  it('starts no further operation once its sweep job is cancelled (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const h = handler();
    const job = new AbortController();
    memory.operations.register('registry_tag_deletion', {
      ...h.subject,
      apply: (operation, fence) => {
        job.abort();
        return h.subject.apply(operation, fence);
      },
    });
    const ids = [
      await begin(memory.operations),
      await begin(memory.operations),
      await begin(memory.operations),
    ];
    const hourLater = new Date(NOW.getTime() + 3600_000);
    expect(await memory.operations.sweep(ORG, () => hourLater, job.signal)).toEqual({
      taken: 1,
      left: 0,
    });
    expect(h.applied()).toBe(1);
    expect(ids.map((id) => memory.rows.get(id)?.attempts)).toEqual([1, 0, 0]);
    // Untouched, the others stay first in line for the next sweep.
    expect(ids.slice(1).map((id) => memory.rows.get(id)?.updatedAt)).toEqual([NOW, NOW]);
  });

  it('leaves no timer behind an attempt that ends before its deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', handler().subject);
      const id = await begin(memory.operations);
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('completed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('claims each operation a sweep takes when it takes it, not when the sweep began (CodeRabbit on #690)', async () => {
    const memory = memoryOperations();
    const h = handler();
    const start = new Date(NOW.getTime() + 3600_000);
    let time = start;
    // Each operation takes 40 minutes to apply.
    memory.operations.register('registry_tag_deletion', {
      ...h.subject,
      apply: (operation, fence) => {
        time = new Date(time.getTime() + 40 * 60_000);
        return h.subject.apply(operation, fence);
      },
    });
    const first = await begin(memory.operations);
    const second = await begin(memory.operations);
    expect(await memory.operations.sweep(ORG, () => time)).toEqual({ taken: 2, left: 0 });
    expect(memory.rows.get(first)?.claimedUntil).toEqual(new Date(start.getTime() + CLAIM_MS));
    expect(memory.rows.get(second)?.claimedUntil).toEqual(
      new Date(start.getTime() + 40 * 60_000 + CLAIM_MS),
    );
  });

  it('leaves an operation applied when its audit fails, and completes it on the next run', async () => {
    let down = true;
    const memory = memoryOperations({ failingAudit: () => down });
    const h = handler();
    memory.operations.register('registry_tag_deletion', h.subject);
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('audit store down');
    expect(memory.rows.get(id)?.state).toBe('applied');
    down = false;
    await memory.operations.run(ORG, id, () => NOW);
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
    const first = memory.operations.run(ORG, id, () => eightDays, late);
    // Past its claim, another takes over and records its result while the audit store is down:
    // the operation stays applied.
    down = true;
    const takeover = new Date(eightDays.getTime() + 31 * 60 * 1000);
    await expect(memory.operations.run(ORG, id, () => takeover)).rejects.toThrow(
      'audit store down',
    );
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
    await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('audit store down');
    // Its job gave up while the audit store was down; the store is back.
    down = false;
    // An operation touched a moment ago is left to the attempt at work on it.
    const soon = new Date(NOW.getTime() + 60_000);
    expect(await memory.operations.sweep(ORG, () => soon)).toEqual({ taken: 0, left: 0 });
    const hourLater = new Date(NOW.getTime() + 3600_000);
    expect(await memory.operations.sweep(ORG, () => hourLater)).toEqual({ taken: 1, left: 0 });
    expect(memory.rows.get(id)?.state).toBe('completed');
    expect(h.applied()).toBe(1);
    expect(memory.events).toHaveLength(1);
    expect(await memory.operations.sweep(ORG, () => hourLater)).toEqual({ taken: 0, left: 0 });
  });

  it('never lets a batch of lasting failures hold the other operations back (CodeRabbit on #690)', async () => {
    // The audit of the first 51 operations keeps failing; that of the last one works again.
    const failing = new Set<string>();
    let down = true;
    const memory = memoryOperations({
      failingAudit: (batch) => down || batch.some((event) => failing.has(event.target.id)),
    });
    memory.operations.register('registry_tag_deletion', handler().subject);
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      const at = new Date(NOW.getTime() + i);
      const id = await memory.operations.begin(
        { organizationId: ORG, kind: 'registry_tag_deletion', applicationId: null, intent },
        at,
      );
      await expect(memory.operations.run(ORG, id, () => at)).rejects.toThrow('audit store down');
      ids.push(id);
    }
    for (const id of ids.slice(0, 51)) failing.add(id);
    down = false;
    const hour = 3600_000;
    // The first sweep takes the 50 oldest, which fail; the next takes the others.
    expect(await memory.operations.sweep(ORG, () => new Date(NOW.getTime() + hour))).toEqual({
      taken: 50,
      left: 50,
    });
    expect(
      await memory.operations.sweep(ORG, () => new Date(NOW.getTime() + hour + 15 * 60_000)),
    ).toEqual({
      taken: 2,
      left: 1,
    });
    expect(memory.rows.get(ids[51] ?? '')?.state).toBe('completed');
  });

  it('counts what a sweep could not finish, for the next one', async () => {
    const memory = memoryOperations({ failingAudit: () => true });
    memory.operations.register('registry_tag_deletion', handler().subject);
    const id = await begin(memory.operations);
    await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('audit store down');
    const hourLater = new Date(NOW.getTime() + 3600_000);
    expect(await memory.operations.sweep(ORG, () => hourLater)).toEqual({ taken: 1, left: 1 });
    expect(memory.rows.get(id)?.state).toBe('applied');
  });

  it('deletes the operations that ended 30 days ago when it records a new one', async () => {
    const memory = memoryOperations();
    memory.operations.register('registry_tag_deletion', handler().subject);
    const old = await begin(memory.operations);
    await memory.operations.run(ORG, old, () => NOW);
    const later = new Date(NOW.getTime() + 31 * 24 * 3600 * 1000);
    await memory.operations.begin(
      { organizationId: ORG, kind: 'registry_tag_deletion', applicationId: null, intent },
      later,
    );
    expect(memory.rows.has(old)).toBe(false);
  });

  describe('an operation known not to have happened, and an attempt that lets go (#600)', () => {
    const refusal = new ConflictError('config_file_changed', 'The file changed.');
    const abandoning = (h: ReturnType<typeof handler>) => {
      const seen: number[] = [];
      const subject: OperationHandler<Intent, Result> = {
        ...h.subject,
        apply: (operation) => {
          seen.push(operation.attempts);
          return Promise.reject(new OperationAbandoned(refusal));
        },
        abandoned: (operation, error) => [
          createEvent({
            type: 'test.abandoned',
            organizationId: operation.organizationId,
            actor: SYSTEM_ACTOR,
            target: { type: 'operation', id: operation.id },
            payload: { code: error.code },
            occurredAt: NOW,
          }),
        ],
      };
      return { subject, seen };
    };

    it('ends it abandoned, audited once with its refusal, and answers with that refusal', async () => {
      const memory = memoryOperations();
      const { subject, seen } = abandoning(handler());
      memory.operations.register('registry_tag_deletion', subject);
      const id = await begin(memory.operations);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toBe(refusal);
      expect(memory.rows.get(id)?.state).toBe('abandoned');
      expect(memory.events.map((event) => [event.type, event.payload])).toEqual([
        ['test.abandoned', { code: 'config_file_changed' }],
      ]);
      // Ended: nothing applies it again, nothing audits it again.
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('abandoned');
      expect(seen).toEqual([1]);
      expect(memory.events).toHaveLength(1);
    });

    it('ends it unverified at once when nobody can tell any more, audited once', async () => {
      const memory = memoryOperations();
      const { subject } = abandoning(handler());
      memory.operations.register('registry_tag_deletion', {
        ...subject,
        apply: () => Promise.reject(new OperationUnverifiable()),
        unverified: ({ id }) => [
          createEvent({
            type: 'test.unverified',
            organizationId: ORG,
            actor: SYSTEM_ACTOR,
            target: { type: 'operation', id },
            payload: {},
            occurredAt: NOW,
          }),
        ],
      });
      const id = await begin(memory.operations);
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('unverified');
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('unverified');
      expect(memory.events).toHaveLength(1);
    });

    it('abandons nothing another attempt took over meanwhile', async () => {
      const memory = memoryOperations();
      const h = handler();
      const { subject } = abandoning(h);
      memory.operations.register('registry_tag_deletion', h.subject);
      const id = await begin(memory.operations);
      const lost: OperationHandler<Intent, Result> = {
        ...subject,
        apply: () => {
          // Past its claim, another attempt took the operation over.
          const row = memory.rows.get(id);
          if (row) memory.rows.set(id, { ...row, claimedUntil: new Date(NOW.getTime() + 1) });
          return Promise.reject(new OperationAbandoned(refusal));
        },
      };
      // Its refusal is stale: the operation is the other attempt's, still under way.
      await expect(memory.operations.run(ORG, id, () => NOW, lost)).rejects.toThrow(
        'external operation in progress',
      );
      expect(memory.rows.get(id)?.state).toBe('pending');
      expect(memory.events).toEqual([]);
    });

    it('follows what another attempt recorded meanwhile rather than its own stale refusal (CodeRabbit on #703)', async () => {
      const memory = memoryOperations();
      const h = handler();
      const { subject } = abandoning(h);
      memory.operations.register('registry_tag_deletion', h.subject);
      const id = await begin(memory.operations);
      const recorded = { deleted: ['1'], kept: [], absent: [], failed: [] };
      const lost: OperationHandler<Intent, Result> = {
        ...subject,
        apply: () => {
          // Another attempt took it over past the claim and recorded what it did.
          const row = memory.rows.get(id);
          if (row)
            memory.rows.set(id, {
              ...row,
              state: 'applied',
              result: recorded,
              claimedUntil: new Date(NOW.getTime() + 1),
            });
          return Promise.reject(new OperationAbandoned(refusal));
        },
      };
      const ended = await memory.operations.run(ORG, id, () => NOW, lost);
      expect(ended).toMatchObject({ state: 'completed', result: recorded });
      expect(memory.events.map((event) => event.type)).toEqual(['test.applied']);
    });

    it('hands the handler the operation as claimed: its attempts count this one', async () => {
      const memory = memoryOperations();
      const seen: number[] = [];
      const h = handler();
      memory.operations.register('registry_tag_deletion', {
        ...h.subject,
        releaseOnFailure: true,
        apply: (operation) => {
          seen.push(operation.attempts);
          return seen.length === 1
            ? Promise.reject(new Error('GitHub could not be reached'))
            : Promise.resolve({ deleted: ['1'], kept: [], absent: [], failed: [] });
        },
      });
      const id = await begin(memory.operations);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('GitHub');
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('completed');
      expect(seen).toEqual([1, 2]);
    });

    it('lets go of an opted-in claim whatever fails once it is taken, never of a recorded one (CodeRabbit on #703)', async () => {
      const failures = {
        // Reading the claimed operation again.
        reread: (memory: ReturnType<typeof memoryOperations>) => {
          const find = memory.store.find.bind(memory.store);
          let reads = 0;
          memory.store.find = (...args) =>
            ++reads === 2 ? Promise.reject(new Error('storage down')) : find(...args);
        },
        // Recording what the change did.
        result: (memory: ReturnType<typeof memoryOperations>) => {
          const applied = memory.store.applied.bind(memory.store);
          let calls = 0;
          memory.store.applied = (...args) =>
            ++calls === 1 ? Promise.reject(new Error('storage down')) : applied(...args);
        },
      };
      for (const [name, fail] of Object.entries(failures)) {
        const memory = memoryOperations();
        const h = handler();
        memory.operations.register('registry_tag_deletion', {
          ...h.subject,
          releaseOnFailure: true,
        });
        const id = await begin(memory.operations);
        fail(memory);
        await expect(
          memory.operations.run(ORG, id, () => NOW),
          name,
        ).rejects.toThrow('storage down');
        expect(memory.rows.get(id), name).toMatchObject({ state: 'pending', claimedUntil: null });
        expect((await memory.operations.run(ORG, id, () => NOW)).state, name).toBe('completed');
      }
      // The abandonment's own transaction failing: its audit store down.
      let down = true;
      const memory = memoryOperations({ failingAudit: () => down });
      const { subject } = abandoning(handler());
      memory.operations.register('registry_tag_deletion', { ...subject, releaseOnFailure: true });
      const id = await begin(memory.operations);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('audit store down');
      expect(memory.rows.get(id)).toMatchObject({ state: 'pending', claimedUntil: null });
      down = false;
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toBe(refusal);
      expect(memory.rows.get(id)?.state).toBe('abandoned');
      // Recorded, an operation keeps its claim when its audit fails: there is nothing to let go.
      const audited = memoryOperations({ failingAudit: () => true });
      audited.operations.register('registry_tag_deletion', {
        ...handler().subject,
        releaseOnFailure: true,
      });
      const kept = await begin(audited.operations);
      await expect(audited.operations.run(ORG, kept, () => NOW)).rejects.toThrow('audit store');
      expect(audited.rows.get(kept)?.state).toBe('applied');
      expect(audited.rows.get(kept)?.claimedUntil).not.toBeNull();
    });

    it('lets the next attempt take over at once when its kind refuses a change made twice', async () => {
      const memory = memoryOperations();
      let down = true;
      const h = handler();
      memory.operations.register('registry_tag_deletion', {
        ...h.subject,
        releaseOnFailure: true,
        apply: () =>
          down
            ? Promise.reject(new Error('GitHub could not be reached'))
            : Promise.resolve({ deleted: ['1'], kept: [], absent: [], failed: [] }),
      });
      const id = await begin(memory.operations);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('GitHub');
      expect(memory.rows.get(id)).toMatchObject({ state: 'pending', claimedUntil: null });
      down = false;
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('completed');
      // Any other kind keeps its claim until it lapses.
      const other = memoryOperations();
      other.operations.register('registry_tag_deletion', {
        ...h.subject,
        apply: () => Promise.reject(new Error('the registry could not be reached')),
      });
      const kept = await begin(other.operations);
      await expect(other.operations.run(ORG, kept, () => NOW)).rejects.toThrow('registry');
      await expect(other.operations.run(ORG, kept, () => NOW)).rejects.toThrow(
        'external operation in progress',
      );
    });
  });

  describe('what follows from the end of an operation (ADR 0039)', () => {
    const refusal = new ConflictError('config_file_changed', 'The file changed.');
    const outcomes: unknown[] = [];
    const following = (
      apply: OperationHandler<Intent, Result>['apply'],
      ended: OperationHandler<Intent, Result>['ended'] = (_operation, outcome) => {
        outcomes.push(outcome);
        return Promise.resolve();
      },
    ): OperationHandler<Intent, Result> => ({
      ...handler().subject,
      apply,
      abandoned: () => [],
      ended,
    });
    beforeEach(() => {
      outcomes.length = 0;
    });

    it('is done once, whatever the outcome', async () => {
      const result = { deleted: ['1'], kept: [], absent: [], failed: [] };
      const memory = memoryOperations();
      let answer: () => Promise<Result> = () => Promise.resolve(result);
      memory.operations.register(
        'registry_tag_deletion',
        following(() => answer()),
      );
      const written = await begin(memory.operations);
      for (let i = 0; i < 2; i++) await memory.operations.run(ORG, written, () => NOW);
      answer = () => Promise.reject(new OperationAbandoned(refusal));
      const refused = await begin(memory.operations);
      await expect(memory.operations.run(ORG, refused, () => NOW)).rejects.toBe(refusal);
      answer = () => Promise.reject(new Error('no answer'));
      const unknown = await begin(memory.operations);
      const late = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
      expect((await memory.operations.run(ORG, unknown, () => late)).state).toBe('unverified');
      expect(outcomes).toEqual([
        { state: 'completed', result },
        { state: 'abandoned', refusal },
        { state: 'unverified' },
      ]);
    });

    it('goes with the end: what fails leaves the operation as it was, and not audited', async () => {
      const memory = memoryOperations();
      let fails = true;
      memory.operations.register(
        'registry_tag_deletion',
        following(
          () => Promise.resolve({ deleted: ['1'], kept: [], absent: [], failed: [] }),
          () => (fails ? Promise.reject(new Error('store down')) : Promise.resolve()),
        ),
      );
      const id = await begin(memory.operations);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toThrow('store down');
      expect(memory.rows.get(id)?.state).toBe('applied');
      expect(memory.events).toHaveLength(0);
      fails = false;
      expect((await memory.operations.run(ORG, id, () => NOW)).state).toBe('completed');
      expect(memory.events).toHaveLength(1);
    });
  });

  describe('an idempotency key bound to the operation its request recorded (#600)', () => {
    const replay = { key: 'a'.repeat(64), request: 'b'.repeat(64) };
    const input = {
      organizationId: ORG,
      kind: 'registry_tag_deletion' as const,
      applicationId: null,
      intent,
    };

    it('records one operation per key: the same request finds it, another is refused', async () => {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', handler().subject);
      expect(await memory.operations.keyed(ORG, replay)).toBeUndefined();
      const first = await memory.operations.beginOnce(input, replay, NOW);
      expect(first.earlier).toBe(false);
      expect(await memory.operations.beginOnce(input, replay, NOW)).toEqual({
        id: first.id,
        earlier: true,
      });
      expect(await memory.operations.keyed(ORG, replay)).toBe(first.id);
      expect(memory.rows.size).toBe(1);
      // The key's digest and the request's are stored, with the intent its handler reads.
      expect(memory.rows.get(first.id)?.intent).toEqual({ ...intent, replay });
      expect((await memory.operations.find(ORG, first.id)).intent).toEqual(intent);
      const other = { ...replay, request: 'c'.repeat(64) };
      for (const attempt of [
        () => memory.operations.keyed(ORG, other),
        () => memory.operations.beginOnce(input, other, NOW),
      ])
        await expect(attempt()).rejects.toMatchObject({ code: 'idempotency_key_reused' });
      expect(memory.rows.size).toBe(1);
      // Another organization's key is its own.
      expect(await memory.operations.keyed('0190f5a8-7b1c-7e2d-8f3a-0000000000ff', replay)).toBe(
        undefined,
      );
    });

    it('prepares what an operation records with it once, for the request that records it', async () => {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', handler().subject);
      const prepare = vi.fn(() => Promise.resolve(input));
      const first = await memory.operations.once(ORG, replay, prepare, NOW);
      expect(first.earlier).toBe(false);
      expect(await memory.operations.once(ORG, replay, prepare, NOW)).toEqual({
        id: first.id,
        earlier: true,
      });
      expect(prepare).toHaveBeenCalledTimes(1);
      // What it could not prepare records nothing, and leaves the key free.
      const other = { key: 'd'.repeat(64), request: replay.request };
      await expect(
        memory.operations.once(ORG, other, () => Promise.reject(new Error('name taken')), NOW),
      ).rejects.toThrow('name taken');
      expect(memory.rows.size).toBe(1);
      expect(await memory.operations.keyed(ORG, other)).toBeUndefined();
    });

    it('frees a key whose operation ended abandoned or unverified: a retry is a new request', async () => {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', {
        ...handler().subject,
        apply: () =>
          Promise.reject(
            new OperationAbandoned(new ConflictError('config_file_changed', 'The file changed.')),
          ),
        abandoned: () => [],
      });
      const { id } = await memory.operations.beginOnce(input, replay, NOW);
      await expect(memory.operations.run(ORG, id, () => NOW)).rejects.toMatchObject({
        code: 'config_file_changed',
      });
      expect(await memory.operations.keyed(ORG, replay)).toBeUndefined();
      const again = await memory.operations.beginOnce(input, replay, NOW);
      expect(again.earlier).toBe(false);
      expect(again.id).not.toBe(id);
    });

    it('refuses a key or a request that is no digest', async () => {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', handler().subject);
      for (const bad of [
        { key: 'A'.repeat(64), request: replay.request },
        { key: replay.key, request: 'b'.repeat(63) },
        { key: `${'a'.repeat(63)}'`, request: replay.request },
        { key: replay.key } as never,
      ])
        await expect(memory.operations.beginOnce(input, bad, NOW)).rejects.toThrow(
          'invalid idempotency key',
        );
      expect(memory.rows.size).toBe(0);
    });
  });

  // CodeRabbit on #704: two requests whose operations made one change outside audit one write.
  describe("an operation whose result is an earlier one's change (#600)", () => {
    const repeating = (answer: Result) => {
      const h = handler(answer);
      const subject: OperationHandler<Intent, Result> = {
        ...h.subject,
        repeated: (operation, result, earlier) => [
          createEvent({
            type: 'test.repeated',
            organizationId: operation.organizationId,
            actor: SYSTEM_ACTOR,
            target: { type: 'operation', id: operation.id },
            payload: { earlier, deleted: result.deleted.join(',') },
            occurredAt: NOW,
          }),
        ],
      };
      return subject;
    };

    it('audits the write once: a later operation with the same result is audited as repeated', async () => {
      const memory = memoryOperations();
      const same = { deleted: ['1'], kept: [], absent: [], failed: [] };
      memory.operations.register('registry_tag_deletion', repeating(same));
      const first = await begin(memory.operations);
      const second = await begin(memory.operations);
      await memory.operations.run(ORG, first, () => NOW);
      await memory.operations.run(ORG, second, () => NOW);
      expect(memory.events.map((event) => [event.type, event.payload])).toEqual([
        ['test.applied', { deleted: '1' }],
        ['test.repeated', { earlier: first, deleted: '1' }],
      ]);
      expect([memory.rows.get(first)?.state, memory.rows.get(second)?.state]).toEqual([
        'completed',
        'completed',
      ]);
      // Another change outside is its own write.
      const third = await begin(memory.operations);
      await memory.operations.run(ORG, third, () => NOW, {
        ...repeating({ deleted: ['2'], kept: [], absent: [], failed: [] }),
      });
      expect(memory.events.at(-1)?.type).toBe('test.applied');
    });

    it('records what its kind reads of a result, nothing more, so one change compares as one', async () => {
      const memory = memoryOperations();
      memory.operations.register('registry_tag_deletion', {
        ...repeating({ deleted: ['1'], kept: [], absent: [], failed: [] }),
        result: (value) => {
          if (!value || typeof value !== 'object' || !('deleted' in value)) return undefined;
          const { deleted, kept, absent, failed } = value as Result;
          return { deleted, kept, absent, failed };
        },
        apply: () =>
          Promise.resolve({
            deleted: ['1'],
            kept: [],
            absent: [],
            failed: [],
            answeredAt: String(Math.random()),
          }),
      });
      const ids = [await begin(memory.operations), await begin(memory.operations)];
      for (const id of ids) await memory.operations.run(ORG, id, () => NOW);
      expect(memory.rows.get(ids[0] ?? '')?.result).toEqual({
        deleted: ['1'],
        kept: [],
        absent: [],
        failed: [],
      });
      expect(memory.events.map((event) => event.type)).toEqual(['test.applied', 'test.repeated']);
    });

    it('tells which completed first when two complete at once, and a kind without it never compares', async () => {
      const memory = memoryOperations();
      const same = { deleted: ['1'], kept: [], absent: [], failed: [] };
      memory.operations.register('registry_tag_deletion', repeating(same));
      const ids = [await begin(memory.operations), await begin(memory.operations)];
      await Promise.all(ids.map((id) => memory.operations.run(ORG, id, () => NOW)));
      expect(memory.events.map((event) => event.type).sort()).toEqual([
        'test.applied',
        'test.repeated',
      ]);
      // Image retention, say: each operation is its own, whatever its result.
      const plain = memoryOperations();
      plain.operations.register('registry_tag_deletion', handler(same).subject);
      for (const id of [await begin(plain.operations), await begin(plain.operations)])
        await plain.operations.run(ORG, id, () => NOW);
      expect(plain.events.map((event) => event.type)).toEqual(['test.applied', 'test.applied']);
    });
  });
});
