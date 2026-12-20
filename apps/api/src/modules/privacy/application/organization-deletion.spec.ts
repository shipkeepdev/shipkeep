import { type DomainEvent, NotFoundError, Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { TenantAccess } from '../../organizations/application/tenant-access';

import { OrganizationDeletion } from './organization-deletion';
import type { OrganizationDeletionState, OrganizationDeletionStore } from './ports';

const ORG = '01900000-0000-7000-8000-00000000000a';
const USER = '01900000-0000-7000-8000-00000000000c';
const NOW = new Date('2026-12-18T20:00:00Z');
/** The request's time as the database reads it, once the backup gate's lock is held. */
const REQUESTED = new Date('2026-12-18T20:00:01.500Z');
const context = { userId: USER, securityVersion: 2, ip: '203.0.113.9', userAgent: 'spec' };

function setup(
  options: { state?: OrganizationDeletionState | null; servers?: number; allowed?: boolean } = {},
) {
  const steps: string[] = [];
  const state =
    options.state === undefined
      ? { slug: 'acme', deletionRequestedAt: null, purgeAt: null, purgeStartedAt: null }
      : options.state;
  const store: OrganizationDeletionStore = {
    tenant: (id, work) => {
      steps.push(`tenant:${id}`);
      return work();
    },
    lock: () => {
      steps.push('lock');
      return Promise.resolve(state);
    },
    state: () => Promise.resolve(state),
    enrolledServers: () => Promise.resolve(options.servers ?? 0),
    cancelQueuedDeployments: () => {
      steps.push('cancel-queued');
      return Promise.resolve([
        { id: 'd1', applicationId: 'a1', projectId: 'p1', environmentId: 'e1', releaseId: 'r1' },
      ]);
    },
    requestTime: () => {
      steps.push('request-time');
      return Promise.resolve(REQUESTED);
    },
    markDeleting: (_id, purgeAt, requestedAt) => {
      steps.push(`deleting:${purgeAt.toISOString()}:${requestedAt.toISOString()}`);
      return Promise.resolve();
    },
    cancelDeletion: () => {
      steps.push('cancelled');
      return Promise.resolve();
    },
    markPurgeStarted: (_id, now) => {
      steps.push(`purge-started:${now.toISOString()}`);
      return Promise.resolve();
    },
  };
  const authority = {
    reauthenticated: <T>(
      _context: unknown,
      _password: Secret,
      _factor: unknown,
      operation: () => Promise<T>,
    ) => {
      steps.push('reauthenticated');
      return operation();
    },
    run: <T>(_context: unknown, operation: () => Promise<T>) => operation(),
  } as unknown as AccountMutationAuthority;
  const access = {
    require: (_user: string, permission: string) => {
      steps.push(`require:${permission}`);
      return options.allowed === false
        ? Promise.reject(new NotFoundError('resource'))
        : Promise.resolve();
    },
  } as unknown as TenantAccess;
  const confirmations = {
    consume: (_token: Secret, request: unknown) => {
      steps.push(`confirmation:${JSON.stringify(request)}`);
      return Promise.resolve('confirmation-id');
    },
  } as unknown as ConfirmationVerifier;
  const bus = new DomainEventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
    return Promise.resolve();
  });
  return {
    deletion: new OrganizationDeletion(store, authority, access, confirmations, bus),
    steps,
    events,
  };
}

const request = (deletion: OrganizationDeletion, given: typeof context = context) =>
  deletion.request(given, ORG, new Secret('password'), {}, new Secret('token'), NOW);

describe('OrganizationDeletion.request', () => {
  it('checks the owner, spends the confirmation, cancels what is queued, then schedules', async () => {
    const { deletion, steps, events } = setup();
    await expect(request(deletion)).resolves.toEqual({
      purgeAt: new Date('2026-12-25T20:00:01.500Z'),
    });
    expect(steps).toEqual([
      'reauthenticated',
      `tenant:${ORG}`,
      'require:organization.delete',
      'lock',
      `confirmation:${JSON.stringify({ organizationId: ORG, action: 'organization.delete', target: ORG })}`,
      'cancel-queued',
      'request-time',
      'deleting:2026-12-25T20:00:01.500Z:2026-12-18T20:00:01.500Z',
    ]);
    expect(events.map((event) => [event.type, event.organizationId, event.target.id])).toEqual([
      ['deployment.cancelled', ORG, 'd1'],
      ['organization.deletion_requested', ORG, ORG],
    ]);
    expect(events[1]?.payload).toEqual({
      confirmationId: 'confirmation-id',
      purgeAt: '2026-12-25T20:00:01.500Z',
    });
  });

  it('refuses while a server is enrolled, before anything changes', async () => {
    const { deletion, steps, events } = setup({ servers: 2 });
    await expect(request(deletion)).rejects.toMatchObject({
      code: 'organization_has_servers',
      details: { servers: 2 },
    });
    expect(steps).not.toContain('cancel-queued');
    expect(events).toEqual([]);
  });

  it('refuses a non-owner, an unknown organization, one being deleted and an API token', async () => {
    await expect(request(setup({ allowed: false }).deletion)).rejects.toMatchObject({
      kind: 'not_found',
    });
    await expect(request(setup({ state: null }).deletion)).rejects.toMatchObject({
      kind: 'not_found',
    });
    const deleting = {
      slug: 'acme',
      deletionRequestedAt: NOW,
      purgeAt: new Date('2026-12-25'),
      purgeStartedAt: null,
    };
    await expect(request(setup({ state: deleting }).deletion)).rejects.toMatchObject({
      code: 'organization_deleting',
    });
    const { deletion, steps } = setup();
    await expect(
      request(deletion, {
        ...context,
        apiCredential: { id: USER, value: new Secret('t') },
      } as typeof context),
    ).rejects.toMatchObject({ name: 'AuthenticationError' });
    expect(steps).toEqual([]);
  });
});

describe('OrganizationDeletion.cancel', () => {
  const cancel = (deletion: OrganizationDeletion) =>
    deletion.cancel(context, ORG, new Secret('password'), {}, () => NOW);

  it('cancels a deletion before its purge is due, audited', async () => {
    const purgeAt = new Date('2026-12-25T20:00:00Z');
    const { deletion, steps, events } = setup({
      state: { slug: 'acme', deletionRequestedAt: NOW, purgeAt, purgeStartedAt: null },
    });
    await cancel(deletion);
    expect(steps).toContain('cancelled');
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      ['organization.deletion_cancelled', { purgeAt: purgeAt.toISOString() }],
    ]);
  });

  it('refuses one not being deleted, and one whose purge is due', async () => {
    await expect(cancel(setup().deletion)).rejects.toMatchObject({
      code: 'organization_not_deleting',
    });
    const { deletion, steps } = setup({
      state: { slug: 'acme', deletionRequestedAt: NOW, purgeAt: NOW, purgeStartedAt: null },
    });
    await expect(cancel(deletion)).rejects.toMatchObject({ code: 'organization_purge_started' });
    expect(steps).not.toContain('cancelled');
  });

  // #864: the password or the lock may take until after the purge is due.
  it('reads the time once the organization is locked, and refuses one whose purge began', async () => {
    const purgeAt = new Date('2026-12-25T20:00:00Z');
    const state = { slug: 'acme', deletionRequestedAt: NOW, purgeAt, purgeStartedAt: null };
    const late = setup({ state });
    const clock = () => new Date(purgeAt.getTime() + (late.steps.includes('lock') ? 100 : -100));
    await expect(
      late.deletion.cancel(context, ORG, new Secret('password'), {}, clock),
    ).rejects.toMatchObject({ code: 'organization_purge_started' });
    // A clock set back does not give a purge that began back to its owners.
    const begun = setup({ state: { ...state, purgeStartedAt: purgeAt } });
    await expect(cancel(begun.deletion)).rejects.toMatchObject({
      code: 'organization_purge_started',
    });
    for (const { steps, events } of [late, begun]) {
      expect(steps).not.toContain('cancelled');
      expect(events).toEqual([]);
    }
  });
});

describe('OrganizationDeletion.startPurge', () => {
  const DUE = new Date('2026-12-25T20:00:00Z');
  const state = { slug: 'acme', deletionRequestedAt: NOW, purgeAt: DUE, purgeStartedAt: null };

  it('claims the deletion it was given once, under the lock, audited', async () => {
    const { deletion, steps, events } = setup({ state });
    await expect(deletion.startPurge(ORG, NOW, () => DUE)).resolves.toBe(true);
    expect(steps).toEqual([`tenant:${ORG}`, 'lock', `purge-started:${DUE.toISOString()}`]);
    expect(events.map((event) => [event.type, event.actor.kind])).toEqual([
      ['organization.purge_started', 'system'],
    ]);
    const again = setup({ state: { ...state, purgeStartedAt: DUE } });
    await expect(again.deletion.startPurge(ORG, NOW, () => DUE)).resolves.toBe(true);
    expect(again.steps).toEqual([`tenant:${ORG}`, 'lock']);
    expect(again.events).toEqual([]);
  });

  it('claims nothing that was cancelled, asked again, is not due, or is gone', async () => {
    const before = new Date(DUE.getTime() - 1);
    for (const [given, clock] of [
      [{ ...state, deletionRequestedAt: null, purgeAt: null }, DUE],
      [{ ...state, deletionRequestedAt: before }, DUE],
      [state, before],
      [null, DUE],
    ] as const) {
      const { deletion, steps, events } = setup({ state: given });
      await expect(deletion.startPurge(ORG, NOW, () => clock)).resolves.toBe(false);
      expect(steps).toEqual([`tenant:${ORG}`, 'lock']);
      expect(events).toEqual([]);
    }
  });
});

describe('OrganizationDeletion.requestAsOperator', () => {
  it('schedules the purge at once for --now, audited with the actor given', async () => {
    const { deletion, steps, events } = setup();
    const operator = { kind: 'system' as const };
    await expect(
      deletion.requestAsOperator(ORG, operator, { immediately: true }, NOW),
    ).resolves.toEqual({ purgeAt: REQUESTED });
    expect(steps.slice(-2)).toEqual([
      'request-time',
      `deleting:${REQUESTED.toISOString()}:${REQUESTED.toISOString()}`,
    ]);
    expect(events.at(-1)?.actor).toEqual(operator);
  });
});
