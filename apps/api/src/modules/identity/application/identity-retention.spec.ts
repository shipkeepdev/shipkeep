import type { DomainEvent } from '@shipkeep/domain';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';

import { IdentityRetention, type IdentityRetentionStore } from './identity-retention';

const DAY = 24 * 3600 * 1000;

describe('identity retention', () => {
  const now = new Date('2027-03-01T03:17:00.000Z');
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  let published: DomainEvent[];

  const retention = (store: Partial<IdentityRetentionStore>) =>
    new IdentityRetention(
      {
        transaction: (operation) => operation(),
        deleteEndedSessions: () => Promise.resolve(0),
        deleteExpiredLinks: () => Promise.resolve(0),
        unconfirmedAccounts: () => Promise.resolve([]),
        deleteUnconfirmedAccount: () => Promise.resolve(true),
        ...store,
      },
      {
        publish: (events: DomainEvent[]) => {
          published.push(...events);
          return Promise.resolve();
        },
      } as unknown as DomainEventBus,
    );

  beforeEach(() => {
    published = [];
  });

  it('keeps ended sessions 90 days, expired links 30 and unconfirmed sign-ups 30', async () => {
    const asked: Record<string, Date[]> = {};
    await retention({
      deleteEndedSessions: (ended, lastSeen) => {
        asked['sessions'] = [ended, lastSeen];
        return Promise.resolve(0);
      },
      deleteExpiredLinks: (expired) => {
        asked['links'] = [expired];
        return Promise.resolve(0);
      },
      unconfirmedAccounts: (created) => {
        asked['accounts'] = [created];
        return Promise.resolve([]);
      },
    }).run(now);
    expect(asked).toEqual({
      // Idle sessions end after twelve hours without activity.
      sessions: [ago(90), ago(90.5)],
      links: [ago(30)],
      accounts: [ago(30)],
    });
  });

  it('deletes in batches until nothing old is left', async () => {
    const left = [1000, 1000, 3];
    const result = await retention({
      deleteEndedSessions: () => Promise.resolve(left.shift() ?? 0),
    }).run(now);
    expect(result).toEqual({ sessions: 2003, links: 0, accounts: 0, failed: 0 });
    expect(left).toEqual([]);
  });

  it('audits each batch with its count alone, and nothing when nothing was old', async () => {
    const left = [1000, 3];
    await retention({
      deleteEndedSessions: () => Promise.resolve(left.shift() ?? 0),
      deleteExpiredLinks: () => Promise.resolve(2),
    }).run(now);
    const system = { actor: { kind: 'system' }, target: { type: 'control_plane', id: 'self' } };
    expect(published).toEqual([
      expect.objectContaining({
        type: 'identity.ended_sessions_deleted',
        payload: { count: 1000 },
        ...system,
      }),
      expect.objectContaining({
        type: 'identity.ended_sessions_deleted',
        payload: { count: 3 },
        ...system,
      }),
      expect.objectContaining({
        type: 'identity.expired_links_deleted',
        payload: { count: 2 },
        ...system,
      }),
    ]);

    published = [];
    await retention({}).run(now);
    expect(published).toEqual([]);
  });

  it('keeps the audit of the batches done when a later one fails', async () => {
    let batch = 0;
    await expect(
      retention({
        deleteEndedSessions: () =>
          ++batch === 1 ? Promise.resolve(1000) : Promise.reject(new Error('database gone')),
      }).run(now),
    ).rejects.toThrow('database gone');
    expect(published.map((event) => event.payload)).toEqual([{ count: 1000 }]);
  });

  it('audits each account deleted with its former id alone', async () => {
    const result = await retention({
      unconfirmedAccounts: () => Promise.resolve(['one', 'confirmed-meanwhile']),
      deleteUnconfirmedAccount: (id) => Promise.resolve(id === 'one'),
    }).run(now);
    expect(result.accounts).toBe(1);
    expect(published).toMatchObject([
      {
        type: 'identity.sign_up_expired',
        actor: { kind: 'system' },
        target: { type: 'user', id: 'one' },
        payload: {},
      },
    ]);
  });

  it('goes on after an account that cannot be deleted', async () => {
    const result = await retention({
      unconfirmedAccounts: () => Promise.resolve(['refused', 'two']),
      deleteUnconfirmedAccount: (id) =>
        id === 'refused' ? Promise.reject(new Error('driver detail')) : Promise.resolve(true),
    }).run(now);
    expect(result).toMatchObject({ accounts: 1, failed: 1 });
    expect(published.map((event) => event.target.id)).toEqual(['two']);
  });

  it('reads on past a full page, even one whose accounts all failed', async () => {
    const all = Array.from({ length: 2001 }, (_, index) => String(index).padStart(4, '0'));
    const asked: (string | null)[] = [];
    const result = await retention({
      unconfirmedAccounts: (_before, _now, after, limit) => {
        asked.push(after);
        return Promise.resolve(all.filter((id) => after === null || id > after).slice(0, limit));
      },
      deleteUnconfirmedAccount: (id) =>
        id < '1000' ? Promise.reject(new Error('driver detail')) : Promise.resolve(true),
    }).run(now);
    expect(asked).toEqual([null, '0999', '1999']);
    expect(result).toMatchObject({ accounts: 1001, failed: 1000 });
  });
});
