import { describe, expect, it, vi } from 'vitest';

import type { JobQueue } from '../../../platform/jobs/job-queue';
import type { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ExternalOperations } from '../application/external-operations';
import { CLAIM_MS } from '../domain/external-operation';

import {
  EXTERNAL_OPERATIONS_QUEUE,
  EXTERNAL_OPERATIONS_SWEEP_CRON,
  EXTERNAL_OPERATIONS_SWEEP_QUEUE,
  ExternalOperationsWorker,
  PgBossOperationRecovery,
} from './operation-recovery';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OPERATION = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';

describe('external operation recovery (ADR 0036)', () => {
  it('queues one job per operation, after the attempt that records it has had its chance', async () => {
    const send = vi.fn(() => Promise.resolve('job'));
    const recovery = new PgBossOperationRecovery(
      { send } as unknown as JobQueue,
      { inTransaction: () => false } as unknown as PrismaUnitOfWork,
    );
    await recovery.schedule(ORG, OPERATION);
    expect(send).toHaveBeenCalledWith(
      EXTERNAL_OPERATIONS_QUEUE,
      { organizationId: ORG, operationId: OPERATION },
      { singletonKey: OPERATION, startAfter: 120 },
    );
  });

  it('gives a recovery job as long as a claim, so that the fence stops its attempt first (CodeRabbit on #690)', async () => {
    const queues = new Map<string, { expireInSeconds?: number }>();
    const createQueue = vi.fn((name: string, options: { expireInSeconds?: number }) => {
      queues.set(name, options);
      return Promise.resolve();
    });
    await new PgBossOperationRecovery(
      { createQueue } as unknown as JobQueue,
      { inTransaction: () => false } as unknown as PrismaUnitOfWork,
    ).onModuleInit();
    expect(queues.get(EXTERNAL_OPERATIONS_QUEUE)?.expireInSeconds).toBe(CLAIM_MS / 1000);
  });

  it('keeps one sweep schedule per organization, in pg-boss for good (CodeRabbit on #690)', async () => {
    const schedule = vi.fn(() => Promise.resolve());
    const recovery = new PgBossOperationRecovery(
      { schedule } as unknown as JobQueue,
      { inTransaction: () => false } as unknown as PrismaUnitOfWork,
    );
    await recovery.watch(ORG);
    expect(schedule).toHaveBeenCalledWith(
      EXTERNAL_OPERATIONS_SWEEP_QUEUE,
      EXTERNAL_OPERATIONS_SWEEP_CRON,
      { organizationId: ORG },
      { key: ORG },
    );
  });

  it('sweeps each organization a schedule names, and skips malformed jobs', async () => {
    const handlers = new Map<string, (jobs: { data: unknown }[]) => Promise<void>>();
    const jobs = {
      work: (
        queue: string,
        _options: unknown,
        work: (jobs: { data: unknown }[]) => Promise<void>,
      ) => {
        handlers.set(queue, work);
        return Promise.resolve('worker');
      },
    } as unknown as JobQueue;
    const sweep = vi.fn(() => Promise.resolve({ taken: 1, left: 0 }));
    await new ExternalOperationsWorker(jobs, { sweep } as unknown as ExternalOperations).start();
    const handler = handlers.get(EXTERNAL_OPERATIONS_SWEEP_QUEUE);
    if (!handler) throw new Error('no sweep worker');
    const signal = new AbortController().signal;
    await handler([
      { data: { organizationId: ORG }, signal },
      { data: { organizationId: 'nope' } },
      { data: null },
    ] as { data: unknown }[]);
    expect(sweep).toHaveBeenCalledTimes(1);
    // With its job's signal: a sweep pg-boss cancelled starts nothing more (CodeRabbit on #690).
    expect(sweep).toHaveBeenCalledWith(ORG, undefined, signal);
  });

  it('runs each queued operation in its organization, skips malformed jobs, and lets pg-boss retry a failure', async () => {
    let handler: ((jobs: { data: unknown }[]) => Promise<void>) | undefined;
    const jobs = {
      work: (queue: string, _options: unknown, work: typeof handler) => {
        if (queue === EXTERNAL_OPERATIONS_QUEUE) handler = work;
        return Promise.resolve('worker');
      },
    } as unknown as JobQueue;
    const run = vi.fn((organizationId: string) =>
      organizationId === ORG ? Promise.resolve({}) : Promise.reject(new Error('registry down')),
    );
    await new ExternalOperationsWorker(jobs, { run } as unknown as ExternalOperations).start();
    if (!handler) throw new Error('no worker');
    const signal = new AbortController().signal;
    await handler([
      { data: { organizationId: ORG, operationId: OPERATION }, signal },
      { data: { organizationId: 'not-an-id', operationId: OPERATION } },
      { data: null },
    ] as { data: unknown }[]);
    expect(run).toHaveBeenCalledTimes(1);
    // With its job's signal: an attempt pg-boss cancelled stops (CodeRabbit on #690).
    expect(run).toHaveBeenCalledWith(ORG, OPERATION, undefined, undefined, signal);
    const other = '0190f5a8-7b1c-7e2d-8f3a-0000000000ac';
    await expect(
      handler([{ data: { organizationId: other, operationId: OPERATION } }]),
    ).rejects.toThrow('external operation not finished');
  });

  it("fails a job with a fixed error, never the outside world's text (CodeRabbit on #690)", async () => {
    const handlers = new Map<string, (jobs: { data: unknown }[]) => Promise<void>>();
    const jobs = {
      work: (
        queue: string,
        _options: unknown,
        work: (jobs: { data: unknown }[]) => Promise<void>,
      ) => {
        handlers.set(queue, work);
        return Promise.resolve('worker');
      },
    } as unknown as JobQueue;
    // A registry that answers a malformed body: the parser's error quotes it.
    const marker = 'skfake42';
    const parse = () => Promise.resolve().then((): unknown => JSON.parse(marker));
    await expect(parse()).rejects.toThrow(marker);
    await new ExternalOperationsWorker(jobs, {
      run: parse,
      sweep: parse,
    } as unknown as ExternalOperations).start();
    for (const [queue, data] of [
      [EXTERNAL_OPERATIONS_QUEUE, { organizationId: ORG, operationId: OPERATION }],
      [EXTERNAL_OPERATIONS_SWEEP_QUEUE, { organizationId: ORG }],
    ] as const) {
      const failure: unknown = await handlers
        .get(queue)?.([{ data }])
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      // What pg-boss keeps of a failed job: the error, serialized.
      expect(failure).toBeInstanceOf(Error);
      const kept = JSON.stringify(failure, Object.getOwnPropertyNames(failure));
      expect(kept).not.toContain(marker);
      expect((failure as Error).cause).toBeUndefined();
    }
  });
});
