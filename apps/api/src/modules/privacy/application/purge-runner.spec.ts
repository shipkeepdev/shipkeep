import type { ExternalOperations } from '../../operations/application/external-operations';
import type { PurgeOutcome } from '../domain/privacy';

import type { OrganizationDeletion } from './organization-deletion';
import type { PurgeStore } from './ports';
import { PurgeRunner } from './purge-runner';

const NOW = new Date('2026-12-25T20:00:00Z');
const REQUESTED = new Date('2026-12-18T20:00:00Z');

function runner(
  accounts: Record<string, PurgeOutcome | Error>,
  options: {
    organizations?: Record<string, PurgeOutcome | Error>;
    /** Steps whose run throws, by kind. */
    failing?: readonly string[];
    /** Steps whose operation ends unverified, by kind. */
    unverified?: readonly string[];
    /** Organizations whose deletion was cancelled after the run listed them. */
    cancelled?: readonly string[];
  } = {},
) {
  const asked: { now?: Date; limit?: number; purged: string[]; steps: string[] } = {
    purged: [],
    steps: [],
  };
  const organizations = options.organizations ?? {};
  const store: PurgeStore = {
    dueAccounts: (now, limit) => {
      asked.now = now;
      asked.limit = limit;
      return Promise.resolve(Object.keys(accounts));
    },
    purgeAccount: (id) => {
      asked.purged.push(id);
      const outcome = accounts[id];
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
    dueOrganizations: () =>
      Promise.resolve(
        Object.keys(organizations).map((id) => ({ id, deletionRequestedAt: REQUESTED })),
      ),
    purgeOrganization: (id) => {
      asked.purged.push(`organization:${id}`);
      const outcome = organizations[id];
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  const keys: string[] = [];
  const operations = {
    beginOnce: (
      input: { organizationId: string; kind: string; intent: unknown },
      replay: { key: string; request: string },
    ) => {
      asked.steps.push(`${input.organizationId}:${input.kind}:${JSON.stringify(input.intent)}`);
      keys.push(replay.key);
      return Promise.resolve({ id: input.kind, earlier: false });
    },
    run: (_organization: string, kind: string) =>
      options.failing?.includes(kind)
        ? Promise.reject(new Error('the deletion of the logs is still running'))
        : Promise.resolve({
            state: options.unverified?.includes(kind) ? 'unverified' : 'completed',
          }),
  } as unknown as ExternalOperations;
  const deletions = {
    startPurge: (id: string, requestedAt: Date) => {
      expect(requestedAt).toEqual(REQUESTED);
      return Promise.resolve(!options.cancelled?.includes(id));
    },
  } as unknown as OrganizationDeletion;
  return { purges: new PurgeRunner(store, deletions, operations), asked, keys };
}

const steps = (organization: string, upTo = 3) =>
  ['registry', 'metrics', 'logs']
    .slice(0, upTo)
    .map(
      (step) =>
        `${organization}:organization_${step}_purge:${JSON.stringify({ requestedAt: REQUESTED.toISOString() })}`,
    );

describe('PurgeRunner', () => {
  it('purges every due account, at the clock given, in a bounded batch', async () => {
    const { purges, asked } = runner({ a: { purged: true }, b: { purged: true } });
    await expect(purges.run(() => NOW)).resolves.toMatchObject({
      purged: 2,
      waiting: 0,
      failed: 0,
    });
    expect(asked).toMatchObject({ now: NOW, limit: 100, purged: ['a', 'b'] });
  });

  it('goes on past a purge that waits or fails, and counts each', async () => {
    const { purges, asked } = runner({
      a: new Error('connection to 10.0.0.1 refused, password=secret'),
      b: { purged: false, reason: 'account_sole_owner', organizations: ['o'] },
      c: { purged: true },
    });
    await expect(purges.run(() => NOW)).resolves.toMatchObject({
      purged: 1,
      waiting: 1,
      failed: 1,
    });
    expect(asked.purged).toEqual(['a', 'b', 'c']);
  });

  it('runs an organization’s three steps in order, then PostgreSQL, before the accounts', async () => {
    const { purges, asked, keys } = runner(
      { a: { purged: true } },
      { organizations: { o: { purged: true } } },
    );
    await expect(purges.run(() => NOW)).resolves.toEqual({
      purged: 1,
      waiting: 0,
      failed: 0,
      organizations: { purged: 1, waiting: 0, failed: 0 },
    });
    expect(asked.steps).toEqual(steps('o'));
    expect(asked.purged).toEqual(['organization:o', 'a']);
    // Each step of this deletion has a key of its own, the same at every run.
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => /^[0-9a-f]{64}$/.test(key))).toBe(true);
    const again = runner({}, { organizations: { o: { purged: true } } });
    await again.purges.run(() => NOW);
    expect(again.keys).toEqual(keys);
  });

  // #864: the images, the metrics and the logs of an organization its owner kept.
  it('touches nothing of an organization whose deletion was cancelled meanwhile', async () => {
    const { purges, asked } = runner(
      {},
      { organizations: { kept: { purged: true }, o: { purged: true } }, cancelled: ['kept'] },
    );
    await expect(purges.run(() => NOW)).resolves.toMatchObject({
      organizations: { purged: 1, waiting: 0, failed: 0 },
    });
    expect(asked.steps).toEqual(steps('o'));
    expect(asked.purged).toEqual(['organization:o']);
  });

  it('leaves PostgreSQL alone while a step outside it has not completed', async () => {
    const failing = runner(
      {},
      { organizations: { o: { purged: true } }, failing: ['organization_metrics_purge'] },
    );
    await expect(failing.purges.run(() => NOW)).resolves.toMatchObject({
      organizations: { purged: 0, waiting: 1, failed: 0 },
    });
    // The steps after it wait too.
    expect(failing.asked.steps).toEqual(steps('o', 2));
    expect(failing.asked.purged).toEqual([]);
    const unverified = runner(
      {},
      { organizations: { o: { purged: true } }, unverified: ['organization_registry_purge'] },
    );
    await expect(unverified.purges.run(() => NOW)).resolves.toMatchObject({
      organizations: { purged: 0, waiting: 1, failed: 0 },
    });
    expect(unverified.asked.purged).toEqual([]);
  });

  it('counts an organization whose servers keep its purge waiting, and one that fails', async () => {
    const { purges } = runner(
      {},
      {
        organizations: {
          o: { purged: false, reason: 'organization_has_servers', organizations: ['o'] },
          p: new Error('storage'),
        },
      },
    );
    await expect(purges.run(() => NOW)).resolves.toMatchObject({
      organizations: { purged: 0, waiting: 1, failed: 1 },
    });
  });
});
