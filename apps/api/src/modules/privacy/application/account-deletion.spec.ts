import { type DomainEvent, Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';

import { AccountDeletion, ExportTooSoon } from './account-deletion';
import type { AccountDeletionStore, OwnedOrganization } from './ports';

const NOW = new Date('2026-12-18T20:00:00Z');
/**
 * The request's time as the database reads it, once the backup gate's lock is held (ADR 0037,
 * section 8): later than the command's clock, and the one every time of the request derives from.
 */
const REQUESTED = new Date('2026-12-18T20:00:01.500Z');
const user = '019d0000-0000-7000-8000-00000000000c';
const context = { userId: user, securityVersion: 3, ip: '203.0.113.9', userAgent: 'spec' };
const organization = (id: string): OwnedOrganization => ({ id, name: `Org ${id}`, slug: id });

function setup(
  options: {
    owned?: Record<string, { otherOwner: boolean; deleting: boolean }>;
    lastExport?: Date | null;
    claim?: boolean;
    status?: string | null;
  } = {},
) {
  const steps: string[] = [];
  const owned = options.owned ?? {};
  const store: AccountDeletionStore = {
    transaction: (work) => work(),
    lockAccount: () => Promise.resolve(options.status === undefined ? 'active' : options.status),
    account: (id, work) => {
      steps.push(`account:${id}`);
      return work();
    },
    tenant: (id, work) => {
      steps.push(`tenant:${id}`);
      return work();
    },
    ownedOrganizations: () => Promise.resolve(Object.keys(owned).map(organization)),
    ownership: (id) => {
      steps.push(`ownership:${id}`);
      return Promise.resolve(owned[id] ?? { otherOwner: false, deleting: false });
    },
    requestTime: () => {
      steps.push('request-time');
      return Promise.resolve(REQUESTED);
    },
    markDeleting: (id, purgeAt, requestedAt) => {
      steps.push(`deleting:${id}:${purgeAt.toISOString()}:${requestedAt.toISOString()}`);
      return Promise.resolve();
    },
    claimExport: () => {
      steps.push('claim');
      return Promise.resolve(options.claim ?? true);
    },
    lastExport: () => Promise.resolve(options.lastExport ?? null),
    activeEmail: () => Promise.resolve('owner@example.com'),
  };
  const authority = {
    reauthenticated: async <T>(
      _context: unknown,
      _password: Secret,
      _factor: unknown,
      operation: () => Promise<T>,
    ) => {
      steps.push('reauthenticated');
      return operation();
    },
  } as unknown as AccountMutationAuthority;
  const confirmations = {
    consume: (_token: Secret, request: unknown, requester: string) => {
      steps.push(`confirmation:${JSON.stringify(request)}:${requester}`);
      return Promise.resolve('confirmation-id');
    },
  } as unknown as ConfirmationVerifier;
  const bus = new DomainEventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
    return Promise.resolve();
  });
  const deletion = new AccountDeletion(store, authority, confirmations, bus);
  return { deletion, steps, events };
}

const request = (deletion: AccountDeletion, given = context) =>
  deletion.request(given, new Secret('password'), {}, new Secret('token'), NOW);

describe('AccountDeletion.request', () => {
  it('spends the confirmation, checks ownership, then marks the account deleting', async () => {
    const { deletion, steps, events } = setup({
      owned: { a: { otherOwner: true, deleting: false }, b: { otherOwner: false, deleting: true } },
    });
    // Seven days from the request's time as the database read it, after the backup gate's lock.
    await expect(request(deletion)).resolves.toEqual({
      purgeAt: new Date('2026-12-25T20:00:01.500Z'),
    });
    expect(steps).toEqual([
      'reauthenticated',
      `account:${user}`,
      `confirmation:${JSON.stringify({ organizationId: user, action: 'account.delete', target: user })}:${user}`,
      `account:${user}`,
      'tenant:a',
      'ownership:a',
      'tenant:b',
      'ownership:b',
      'request-time',
      `deleting:${user}:2026-12-25T20:00:01.500Z:2026-12-18T20:00:01.500Z`,
    ]);
    expect(events.map((event) => [event.type, event.organizationId, event.payload])).toEqual([
      ['identity.deletion_requested', undefined, { purgeAt: '2026-12-25T20:00:01.500Z' }],
    ]);
    expect(events[0]?.actor).toEqual({ kind: 'user', id: user, ip: '203.0.113.9' });
  });

  it('refuses a sole owner, naming every organization it alone owns, and changes nothing', async () => {
    const { deletion, steps, events } = setup({
      owned: {
        a: { otherOwner: false, deleting: false },
        b: { otherOwner: true, deleting: false },
        c: { otherOwner: false, deleting: false },
        d: { otherOwner: false, deleting: true },
      },
    });
    await expect(request(deletion)).rejects.toMatchObject({
      code: 'account_sole_owner',
      details: { organizations: [organization('a'), organization('c')] },
    });
    expect(steps.some((step) => step.startsWith('deleting'))).toBe(false);
    expect(events).toEqual([]);
  });

  it('refuses an API token before anything else', async () => {
    const { deletion, steps } = setup();
    await expect(
      request(deletion, {
        ...context,
        apiCredential: { id: user, value: new Secret('t') },
      } as never),
    ).rejects.toMatchObject({ name: 'AuthenticationError' });
    expect(steps).toEqual([]);
  });
});

describe('AccountDeletion.authorizeExport', () => {
  const authorize = (deletion: AccountDeletion) =>
    deletion.authorizeExport(context, new Secret('password'), {}, NOW);

  it('records the export and audits it', async () => {
    const { deletion, steps, events } = setup({
      lastExport: new Date(NOW.getTime() - 3_600_000),
    });
    await authorize(deletion);
    expect(steps).toEqual([`account:${user}`, 'reauthenticated', 'claim']);
    expect(events.map((event) => [event.type, event.target])).toEqual([
      ['identity.exported', { type: 'user', id: user }],
    ]);
  });

  it('refuses within the hour before the password is checked', async () => {
    const { deletion, steps, events } = setup({ lastExport: new Date(NOW.getTime() - 60_000) });
    const refusal = await authorize(deletion).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ExportTooSoon);
    expect((refusal as ExportTooSoon).retryAfterSeconds).toBe(3540);
    expect(steps).toEqual([`account:${user}`]);
    expect(events).toEqual([]);
  });

  it('refuses an export another one won meanwhile, without auditing it', async () => {
    const { deletion, events } = setup({ claim: false });
    await expect(authorize(deletion)).rejects.toMatchObject({ code: 'export_too_soon' });
    expect(events).toEqual([]);
  });
});

describe('AccountDeletion.requestAsOperator', () => {
  const operator = { kind: 'system' as const };

  it('schedules an active account at the next backup with --now, audited with the actor', async () => {
    const { deletion, steps, events } = setup();
    // Due at the request's own time, which is when the backup gate counts it from.
    await expect(
      deletion.requestAsOperator(user, operator, { immediately: true }, NOW),
    ).resolves.toEqual({ purgeAt: REQUESTED });
    expect(steps.slice(-2)).toEqual([
      'request-time',
      `deleting:${user}:${REQUESTED.toISOString()}:${REQUESTED.toISOString()}`,
    ]);
    expect(events.map((event) => [event.type, event.actor])).toEqual([
      ['identity.deletion_requested', operator],
    ]);
  });

  it('refuses an unknown, an inactive and a sole owner account', async () => {
    await expect(
      setup({ status: null }).deletion.requestAsOperator(user, operator, { immediately: false }),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      setup({ status: 'suspended' }).deletion.requestAsOperator(user, operator, {
        immediately: false,
      }),
    ).rejects.toMatchObject({ code: 'account_not_active' });
    await expect(
      setup({ owned: { a: { otherOwner: false, deleting: false } } }).deletion.requestAsOperator(
        user,
        operator,
        { immediately: false },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'account_sole_owner' });
  });
});
