import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { JobQueue } from '../../../platform/jobs/job-queue';
import type { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ServerImages } from '../application/server-images';

import { ServerImagesQueue } from './server-images-queue';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';

async function world(clean: () => Promise<boolean> = () => Promise.resolve(false)) {
  const sent: unknown[][] = [];
  const cleaned: string[] = [];
  const events = new DomainEventBus();
  const subject = new ServerImagesQueue(
    {
      createQueue: () => Promise.resolve(),
      send: (...args: unknown[]) => Promise.resolve(void sent.push(args)),
    } as unknown as JobQueue,
    { inTransaction: () => false } as unknown as PrismaUnitOfWork,
    events,
    {
      clean: (organizationId: string) => {
        cleaned.push(organizationId);
        return clean();
      },
    } as unknown as ServerImages,
  );
  await subject.onModuleInit();
  const publish = (type: string) =>
    events.publish([
      createEvent({
        type,
        organizationId: ORG,
        actor: SYSTEM_ACTOR,
        target: { type: 'organization', id: ORG },
        payload: {},
      }),
    ]);
  return { subject, sent, cleaned, publish };
}

describe('the queue of old images (#217)', () => {
  it('looks once for what a deletion or an update freed, and for nothing after another event', async () => {
    const w = await world();
    for (const type of ['deployment.advanced', 'fleet.action.succeeded', 'database.running'])
      await w.publish(type);
    expect(w.sent).toEqual([]);
    for (const type of ['application.deleted', 'database.deleted', 'database.updated'])
      await w.publish(type);
    expect(w.sent).toEqual(
      Array.from({ length: 3 }, () => [
        'server-images',
        { organizationId: ORG },
        { singletonKey: ORG },
      ]),
    );
  });

  it('comes back a few minutes later for what one run left', async () => {
    const w = await world(() => Promise.resolve(true));
    await w.subject.handle({ organizationId: ORG });
    expect(w.cleaned).toEqual([ORG]);
    expect(w.sent).toEqual([
      ['server-images', { organizationId: ORG }, { singletonKey: ORG, startAfter: 300 }],
    ]);
  });

  it('fails its job without the reason, which the job keeps', async () => {
    const w = await world(() =>
      Promise.reject(new Error('connect postgres://app:sk_test_fake@db.example.com failed')),
    );
    await expect(w.subject.handle({ organizationId: ORG })).rejects.toThrow(
      /^server images run failed$/,
    );
    expect(w.sent).toEqual([]);
  });

  it('ignores a job that names no organization', async () => {
    const w = await world();
    for (const data of [null, undefined, {}, { organizationId: 'x' }, 'text'])
      await w.subject.handle(data);
    expect(w.cleaned).toEqual([]);
  });
});
