import type { OrganizationSuspension } from '@shipkeep/domain';

import type {
  QuotaDefaults,
  QuotaStore,
  QuotaTransaction,
  StoredUsage,
} from '../../quotas/application/ports';
import { UNLIMITED, type QuotaOverrides } from '../../quotas/domain/quota';

import { OperatorReports } from './operator-reports';
import type { OperatorReportStore, SystemEvent } from './ports';

const NOW = new Date('2026-12-18T20:00:00Z');
const none: OrganizationSuspension = { reason: null, withAccount: null };

/** The quotas' stored usage and overrides of each organization, and the scopes they are read in. */
function quotas(
  stored: Readonly<Record<string, StoredUsage>> = {},
  overrides: Readonly<Record<string, QuotaOverrides>> = {},
  defaults: QuotaDefaults = {
    organization: UNLIMITED,
    ownedOrganizations: null,
    organizationsPerNetworkPerDay: null,
  },
) {
  const scopes: string[] = [];
  const store = {
    usage: (id: string) => Promise.resolve(stored[id]),
    overrides: (id: string) => Promise.resolve(overrides[id] ?? {}),
  } as unknown as QuotaStore;
  const transaction = {
    runTenant: <T>(id: string, work: () => Promise<T>) => {
      scopes.push(id);
      return work();
    },
  } as unknown as QuotaTransaction;
  return { store, defaults, transaction, scopes };
}
const reports = (store: OperatorReportStore, quota = quotas()) =>
  new OperatorReports(store, quota.store, quota.defaults, quota.transaction);

describe("the operator's reports (ADR 0037, section 5)", () => {
  it('follows the organizations created since a time, the newest first (#975)', async () => {
    const day = (date: number) => new Date(Date.UTC(2026, 11, date));
    const read: string[] = [];
    const store = {
      organizations: () =>
        Promise.resolve(
          [1, 20, 24].map((date) => ({ id: `o${String(date)}`, slug: 's', createdAt: day(date) })),
        ),
      journey: (id: string) => {
        read.push(id);
        return Promise.resolve({ reached: {}, failedDeployments: 2 });
      },
    } as unknown as OperatorReportStore;
    const journeys = await reports(store).journeys(day(20));
    expect(journeys.map(({ id }) => id)).toEqual(['o24', 'o20']);
    expect(journeys[0]).toMatchObject({ slug: 's', createdAt: day(24), failedDeployments: 2 });
    // The log of an organization that is not asked for is not read.
    expect(read).toEqual(['o20', 'o24']);
    expect(await reports(store).journeys()).toHaveLength(3);
  });

  it('counts every organization in the same 24 hours, ending when the report started', async () => {
    const windows: [string, Date, Date][] = [];
    const store = {
      organizations: () =>
        Promise.resolve([
          { id: 'a', slug: 'a', suspension: none },
          { id: 'b', slug: 'b', suspension: none },
        ]),
      usage: (id: string, since: Date, until: Date) => {
        windows.push([id, since, until]);
        return Promise.resolve({ servers: 1, deployments: 2 });
      },
    } as unknown as OperatorReportStore;
    await reports(store).usage(undefined, NOW);
    const since = new Date('2026-12-17T20:00:00Z');
    expect(windows).toEqual([
      ['a', since, NOW],
      ['b', since, NOW],
    ]);
  });

  it('reports what the quotas stored, and the limits in force, read in each organization', async () => {
    const store = {
      organizations: () =>
        Promise.resolve([
          { id: 'logs', slug: 'logs', suspension: none },
          { id: 'images', slug: 'images', suspension: none },
          { id: 'new', slug: 'new', suspension: none },
        ]),
      usage: () => Promise.resolve({ servers: 1, deployments: 0 }),
    } as unknown as OperatorReportStore;
    const quota = quotas(
      {
        images: {
          registryBytes: 6 * 2 ** 30,
          registryMeasuredAt: new Date('2026-12-18T03:30:00Z'),
          // Yesterday's count: none today.
          logDay: '2026-12-17',
          logBytes: 900,
          logVolumeReachedAt: null,
        },
        logs: {
          registryBytes: 0,
          registryMeasuredAt: null,
          logDay: '2026-12-18',
          logBytes: 700,
          logVolumeReachedAt: null,
        },
      },
      { images: { registry: 10 * 2 ** 30 } },
      {
        organization: { ...UNLIMITED, servers: 3, registry: 5 * 2 ** 30 },
        ownedOrganizations: 3,
        organizationsPerNetworkPerDay: 10,
      },
    );
    const rows = await reports(store, quota).usage(undefined, NOW);
    expect(
      rows.map(({ slug, registryBytes, logBytesToday, quotas: limits }) => ({
        slug,
        registryBytes,
        logBytesToday,
        limits,
      })),
    ).toEqual([
      {
        slug: 'images',
        registryBytes: 6 * 2 ** 30,
        logBytesToday: 0,
        limits: `servers=3,registry=${String(10 * 2 ** 30)}*`,
      },
      {
        slug: 'logs',
        registryBytes: null,
        logBytesToday: 700,
        limits: `servers=3,registry=${String(5 * 2 ** 30)}`,
      },
      {
        slug: 'new',
        registryBytes: null,
        logBytesToday: 0,
        limits: `servers=3,registry=${String(5 * 2 ** 30)}`,
      },
    ]);
    // Each organization in its own scope.
    expect(quota.scopes).toEqual(['logs', 'images', 'new']);
  });

  it('reads the system audit in time order, page by page, from the last time and id', async () => {
    const event = (id: string, at: string): SystemEvent => ({
      id,
      createdAt: new Date(at),
      actorKind: 'operator',
      actorId: null,
      ip: null,
      action: 'identity.suspended',
      targetType: 'user',
      targetId: id,
      metadata: {},
    });
    const pages = [
      Array.from({ length: 500 }, (_, index) => event(`e${String(index)}`, '2026-12-18T10:00:00Z')),
      [event('later', '2026-12-18T11:00:00Z')],
    ];
    const cursors: unknown[] = [];
    const store = {
      systemEvents: (_since: Date | undefined, after: unknown) => {
        cursors.push(after);
        return Promise.resolve(pages.shift() ?? []);
      },
    } as unknown as OperatorReportStore;
    const read: string[] = [];
    for await (const found of reports(store).systemEvents()) read.push(found.id);
    expect(read).toHaveLength(501);
    expect(cursors).toEqual([
      undefined,
      { createdAt: new Date('2026-12-18T10:00:00Z'), id: 'e499' },
    ]);
  });
});
