import { SYSTEM_ACTOR } from '@shipkeep/domain';

import { ORG, OTHER_ORG, quotaWorld } from '../../../testing/memory-quotas';
import { UNLIMITED } from '../domain/quota';

import { OrganizationQuotas } from './organization-quotas';
import { QuotaLimits } from './quota-limits';

const NOW = new Date('2026-12-18T21:30:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const OPERATOR = { kind: 'system' as const };

function quotas(defaults: Partial<typeof UNLIMITED> = {}) {
  const world = quotaWorld({ organization: { ...UNLIMITED, ...defaults } });
  const limits = new QuotaLimits(world.settings, world.store, world.transaction);
  return {
    world,
    limits,
    quotas: new OrganizationQuotas(limits, world.store, world.transaction, world.events),
  };
}

describe('servers per organization', () => {
  it('admits a server below the limit and refuses one at or above it', async () => {
    const { world, quotas: q } = quotas({ servers: 3 });
    world.servers.set(ORG, 2);
    await expect(q.assertServer(ORG, false)).resolves.toBeUndefined();
    world.servers.set(ORG, 3);
    await expect(q.assertServer(ORG, false)).rejects.toMatchObject({
      code: 'quota_exceeded',
      kind: 'conflict',
      details: { quota: 'servers', limit: 3, used: 3 },
      refusal: { subject: { organizationId: ORG } },
    });
    // A limit lowered below the usage refuses new servers and removes none.
    world.servers.set(ORG, 5);
    await expect(q.assertServer(ORG, false)).rejects.toMatchObject({
      details: { quota: 'servers', used: 5 },
    });
    // Another organization is not affected.
    await expect(q.assertServer(OTHER_ORG, false)).resolves.toBeUndefined();
  });

  it('checks nothing without a limit, and an override applies where the installation sets none', async () => {
    const { world, quotas: q } = quotas();
    world.servers.set(ORG, 1_000);
    await expect(q.assertServer(ORG, true)).resolves.toBeUndefined();
    expect(world.locks).toEqual([]);
    world.overrides.set(ORG, { servers: 1_000 });
    await expect(q.assertServer(ORG, true)).rejects.toMatchObject({ code: 'quota_exceeded' });
  });

  it('serializes enrollments of one organization, and only them', async () => {
    const { world, quotas: q } = quotas({ servers: 3 });
    await q.assertServer(ORG, false);
    expect(world.locks).toEqual([]);
    await q.assertServer(ORG, true);
    expect(world.locks).toEqual([`${ORG}:servers`]);
  });
});

describe('deployments per organization', () => {
  it('counts the deployments of the last hour, at, below and above the limit', async () => {
    const { world, quotas: q } = quotas({ deployments: 2 });
    world.deployments.set(ORG, [minutesAgo(90), minutesAgo(30)]);
    await expect(q.assertDeployment(ORG, false, NOW)).resolves.toBeUndefined();
    world.deployments.set(ORG, [minutesAgo(59), minutesAgo(30)]);
    await expect(q.assertDeployment(ORG, false, NOW)).rejects.toMatchObject({
      details: { quota: 'deployments', limit: 2, used: 2 },
    });
    world.deployments.set(ORG, [minutesAgo(3), minutesAgo(2), minutesAgo(1)]);
    await expect(q.assertDeployment(ORG, false, NOW)).rejects.toMatchObject({
      details: { quota: 'deployments', used: 3 },
    });
    expect(world.locks).toContain(`${ORG}:deployments`);
  });

  it('tells why one more than others would be refused, and admits nothing', async () => {
    const { world, quotas: q } = quotas({ deployments: 3 });
    world.deployments.set(ORG, [minutesAgo(30)]);
    expect(await q.deploymentRefusal(ORG, 1, NOW)).toBeUndefined();
    expect(await q.deploymentRefusal(ORG, 2, NOW)).toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'deployments', limit: 3, used: 3 },
    });
    expect(world.locks).toEqual([]);
    expect(await quotas().quotas.deploymentRefusal(ORG, 1_000, NOW)).toBeUndefined();
  });

  it('refuses a build while the images fill the registry quota, and only a build', async () => {
    const { world, quotas: q } = quotas({ registry: 1000 });
    const usage = {
      registryBytes: 999,
      registryMeasuredAt: NOW,
      logDay: null,
      logBytes: 0,
      logVolumeReachedAt: null,
    };
    world.usage.set(ORG, usage);
    await expect(q.assertDeployment(ORG, true, NOW)).resolves.toBeUndefined();
    world.usage.set(ORG, { ...usage, registryBytes: 1000 });
    await expect(q.assertDeployment(ORG, true, NOW)).rejects.toMatchObject({
      details: { quota: 'registry', limit: 1000, used: 1000 },
    });
    // One build may have gone over by its own image: still refused, never removed.
    world.usage.set(ORG, { ...usage, registryBytes: 5000 });
    await expect(q.assertDeployment(ORG, true, NOW)).rejects.toMatchObject({
      details: { quota: 'registry', used: 5000 },
    });
    // An image application pushes nothing to the registry.
    await expect(q.assertDeployment(ORG, false, NOW)).resolves.toBeUndefined();
    // Never measured: nothing stored yet.
    await expect(q.assertDeployment(OTHER_ORG, true, NOW)).resolves.toBeUndefined();
  });
});

describe('pushes to the registry', () => {
  it('admits a push below the registry quota, refuses one at or above it, and any without one', async () => {
    const { world, quotas: q } = quotas({ registry: 1000 });
    const usage = (registryBytes: number) =>
      world.usage.set(ORG, {
        registryBytes,
        registryMeasuredAt: NOW,
        logDay: null,
        logBytes: 0,
        logVolumeReachedAt: null,
      });
    await expect(q.pushRefusal(ORG)).resolves.toBeUndefined();
    usage(999);
    await expect(q.pushRefusal(ORG)).resolves.toBeUndefined();
    usage(1000);
    await expect(q.pushRefusal(ORG)).resolves.toEqual({
      quota: 'registry',
      limit: 1000,
      used: 1000,
      subject: { organizationId: ORG },
    });
    usage(4000);
    await expect(q.pushRefusal(ORG)).resolves.toMatchObject({ used: 4000 });
    // Another organization, and one without a limit, push.
    await expect(q.pushRefusal(OTHER_ORG)).resolves.toBeUndefined();
    world.overrides.set(ORG, {});
    const unlimited = quotas();
    unlimited.world.usage.set(ORG, {
      registryBytes: 1e12,
      registryMeasuredAt: NOW,
      logDay: null,
      logBytes: 0,
      logVolumeReachedAt: null,
    });
    await expect(unlimited.quotas.pushRefusal(ORG)).resolves.toBeUndefined();
  });
});

describe('quota overrides', () => {
  it('set one quota of one organization, audited, and give the default back', async () => {
    const { world, limits, quotas: q } = quotas({ servers: 3 });
    expect((await limits.cached(ORG, NOW.getTime())).servers).toBe(3);
    await expect(q.setOverride(ORG, 'servers', 10, OPERATOR, NOW)).resolves.toEqual({
      override: 10,
      previous: null,
      limit: 10,
    });
    // The cache is not trusted after a change.
    expect((await limits.cached(ORG, NOW.getTime())).servers).toBe(10);
    expect((await limits.cached(OTHER_ORG, NOW.getTime())).servers).toBe(3);
    await expect(q.setOverride(ORG, 'servers', 'default', OPERATOR, NOW)).resolves.toEqual({
      override: null,
      previous: 10,
      limit: 3,
    });
    expect(world.published.map((event) => [event.type, event.payload])).toEqual([
      ['organization.quota_changed', { quota: 'servers', override: 10, previous: null }],
      ['organization.quota_changed', { quota: 'servers', override: null, previous: 10 }],
    ]);
    expect(world.published[0]).toMatchObject({
      organizationId: ORG,
      actor: OPERATOR,
      target: { type: 'organization', id: ORG },
    });
  });

  it('refuse an invalid value, an unknown organization, and change nothing when the audit fails', async () => {
    const { world, quotas: q } = quotas();
    for (const value of [-1, 1.5, '12', null, Number.NaN])
      await expect(q.setOverride(ORG, 'servers', value, SYSTEM_ACTOR)).rejects.toMatchObject({
        code: 'quota_invalid',
      });
    await expect(
      q.setOverride('018f0000-0000-7000-8000-0000000000ff', 'servers', 1, SYSTEM_ACTOR),
    ).rejects.toMatchObject({ code: 'organization_not_found' });
    world.setAuditDown(true);
    await expect(q.setOverride(ORG, 'servers', 1, SYSTEM_ACTOR)).rejects.toThrow('audit down');
    expect(world.published).toEqual([]);
  });
});
