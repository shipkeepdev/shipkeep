import { describe, expect, it, vi } from 'vitest';

import type { JobQueue } from '../../../platform/jobs/job-queue';
import type { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ExternalOperations } from '../application/external-operations';

import {
  EXTERNAL_OPERATIONS_QUEUE,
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

  it('runs each queued operation in its organization, skips malformed jobs, and lets pg-boss retry a failure', async () => {
    let handler: ((jobs: { data: unknown }[]) => Promise<void>) | undefined;
    const jobs = {
      work: (_queue: string, _options: unknown, work: typeof handler) => {
        handler = work;
        return Promise.resolve('worker');
      },
    } as unknown as JobQueue;
    const run = vi.fn((organizationId: string) =>
      organizationId === ORG ? Promise.resolve({}) : Promise.reject(new Error('registry down')),
    );
    await new ExternalOperationsWorker(jobs, { run } as unknown as ExternalOperations).start();
    if (!handler) throw new Error('no worker');
    await handler([
      { data: { organizationId: ORG, operationId: OPERATION } },
      { data: { organizationId: 'not-an-id', operationId: OPERATION } },
      { data: null },
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(ORG, OPERATION);
    const other = '0190f5a8-7b1c-7e2d-8f3a-0000000000ac';
    await expect(
      handler([{ data: { organizationId: other, operationId: OPERATION } }]),
    ).rejects.toThrow('registry down');
  });
});
