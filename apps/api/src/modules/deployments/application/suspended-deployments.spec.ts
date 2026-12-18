import {
  createEvent,
  type DomainEvent,
  OPERATOR_ACTOR,
  organizationSuspendedError,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ApplicationStore } from '../../apps/application/ports';
import type { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import type { DeploymentRecord } from '../domain/release';

import type { DeploymentStore, DeploymentWaker, PipelineStore } from './ports';
import { SuspendedDeployments } from './suspended-deployments';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-000000000001';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-000000000002';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000a1';
const NOW = new Date('2026-12-18T20:00:00Z');

const deployment = (id: string, state: DeploymentRecord['state']): DeploymentRecord => ({
  id,
  organizationId: ORG,
  applicationId: APP,
  releaseId: '0190f5a8-7b1c-7e2d-8f3a-0000000000c1',
  state,
  plan: { build: false, release: false },
  trigger: 'manual',
  actorId: null,
  startedAt: NOW,
  finishedAt: null,
  error: null,
});

function world(options: { suspended?: boolean; moved?: string } = {}) {
  const queued = [
    deployment('0190f5a8-7b1c-7e2d-8f3a-0000000000d1', 'queued'),
    deployment('0190f5a8-7b1c-7e2d-8f3a-0000000000d2', 'queued'),
  ];
  const transitions: { id: string; state: string; error: string | null; expected: string }[] = [];
  const deployments = {
    queuedIn: (organizationId: string) => Promise.resolve(organizationId === ORG ? queued : []),
    transition: (next: DeploymentRecord, expected: string) => {
      if (next.id === options.moved) return Promise.resolve(false);
      transitions.push({ id: next.id, state: next.state, error: next.error, expected });
      return Promise.resolve(true);
    },
  } as unknown as DeploymentStore;
  const pipeline = {
    application: (id: string) =>
      Promise.resolve(
        id === APP
          ? { id: APP, organizationId: ORG, projectId: 'p', environmentId: 'e', name: 'web' }
          : undefined,
      ),
  } as unknown as PipelineStore;
  const released: string[] = [];
  const applications = {
    releaseUnservedDomains: (application: { id: string }) => {
      released.push(application.id);
      return Promise.resolve(['shop.example.com']);
    },
  } as unknown as ApplicationStore;
  const woken: string[] = [];
  const waker: DeploymentWaker = {
    wake: (_organizationId, deploymentId) => {
      woken.push(deploymentId);
      return Promise.resolve();
    },
  };
  const locks: string[] = [];
  const suspensions = {
    assertNotSuspended: (organizationId: string, lock: boolean) => {
      if (lock) locks.push(organizationId);
      return options.suspended
        ? Promise.reject(organizationSuspendedError('abuse'))
        : Promise.resolve();
    },
  } as unknown as OrganizationSuspensions;
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  const subject = new SuspendedDeployments(
    bus,
    deployments,
    pipeline,
    applications,
    waker,
    suspensions,
  );
  subject.onModuleInit();
  return { bus, subject, transitions, released, woken, published, locks, queued };
}

const suspended = (organizationId = ORG) =>
  createEvent({
    type: 'organization.suspended',
    organizationId,
    actor: OPERATOR_ACTOR,
    target: { type: 'organization', id: organizationId },
    payload: { reason: 'abuse', account: null },
    occurredAt: NOW,
  });

describe('deployments of a suspended organization (ADR 0037, section 7)', () => {
  it('cancels its queued deployments when it is suspended, by the same actor', async () => {
    const { bus, transitions, released, woken, published, queued } = world();
    await bus.publish([suspended()]);
    expect(transitions).toEqual(
      queued.map((entry) => ({
        id: entry.id,
        state: 'cancelled',
        error: 'Cancelled: the organization is suspended.',
        expected: 'queued',
      })),
    );
    const cancelled = published.filter((event) => event.type === 'deployment.cancelled');
    expect(cancelled.map((event) => [event.target.id, event.actor.kind])).toEqual(
      queued.map((entry) => [entry.id, 'operator']),
    );
    expect(cancelled[0]).toMatchObject({
      organizationId: ORG,
      payload: { applicationId: APP, from: 'queued', routing: 'untouched' },
    });
    // What nothing serves any more is free, and each run cleans up after itself.
    expect(released).toEqual([APP, APP]);
    expect(published.filter((event) => event.type === 'domain.released')).toHaveLength(2);
    expect(woken).toEqual(queued.map((entry) => entry.id));
  });

  it('leaves a deployment that moved on meanwhile: one under way finishes', async () => {
    const { bus, transitions, woken, queued } = world({
      moved: '0190f5a8-7b1c-7e2d-8f3a-0000000000d1',
    });
    await bus.publish([suspended()]);
    expect(transitions.map((entry) => entry.id)).toEqual([queued[1]?.id]);
    expect(woken).toEqual([queued[1]?.id]);
  });

  it('cancels nothing elsewhere, and nothing for other events', async () => {
    const { bus, transitions } = world();
    await bus.publish([
      suspended(OTHER),
      createEvent({
        type: 'organization.unsuspended',
        organizationId: ORG,
        actor: OPERATOR_ACTOR,
        target: { type: 'organization', id: ORG },
        payload: {},
      }),
    ]);
    expect(transitions).toEqual([]);
  });

  it('refuses a deployment queued while it is suspended, under its lock', async () => {
    const queuedEvent = createEvent({
      type: 'deployment.queued',
      organizationId: ORG,
      actor: SYSTEM_ACTOR,
      target: { type: 'deployment', id: '0190f5a8-7b1c-7e2d-8f3a-0000000000d9' },
      payload: {},
    });
    const open = world();
    await open.bus.publish([queuedEvent]);
    expect(open.locks).toEqual([ORG]);
    const closed = world({ suspended: true });
    await expect(closed.bus.publish([queuedEvent])).rejects.toMatchObject({
      code: 'organization_suspended',
    });
  });
});
