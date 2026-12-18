import { ORG, OTHER_ORG, quotaWorld, USER } from '../../../testing/memory-quotas';

import { OwnershipLimits } from './ownership-limits';

const NOW = new Date('2026-12-18T21:00:00.000Z');
const THIRD = '018f0000-0000-7000-8000-0000000000a3';
const OPERATOR = { kind: 'system' as const };

function limits(owned: number | null, perNetwork: number | null = null) {
  const world = quotaWorld({
    ownedOrganizations: owned,
    organizationsPerNetworkPerDay: perNetwork,
  });
  return {
    world,
    limits: new OwnershipLimits(
      world.settings,
      world.accounts,
      world.windows,
      world.transaction,
      world.events,
    ),
  };
}

describe('organizations an account owns', () => {
  it('lets an account own one more below its limit, and refuses at and above it', async () => {
    const { world, limits: l } = limits(3);
    world.owned.set(USER, [ORG, OTHER_ORG]);
    (await l.check(USER)).assert();
    world.owned.set(USER, [ORG, OTHER_ORG, THIRD]);
    const atLimit = await l.check(USER);
    expect(() => {
      atLimit.assert();
    }).toThrow(
      expect.objectContaining({
        code: 'quota_exceeded',
        details: { quota: 'organizations_owned', limit: 3, used: 3 },
        refusal: expect.objectContaining({ subject: { accountId: USER } }) as unknown,
      }),
    );
    // The organization it may already own is left out: making an owner an owner again passes.
    (await l.check(USER, THIRD)).assert();
    // Counted in the account's own discovery scope.
    expect(world.scopes).toContain(`account:${USER}`);
  });

  it("follows the account's own limit, raised or lowered, and checks nothing unlimited", async () => {
    const { world, limits: l } = limits(null);
    world.owned.set(USER, [ORG, OTHER_ORG, THIRD]);
    (await l.check(USER)).assert();
    expect(world.scopes).toEqual([]);
    await l.setOverride(USER, 3, OPERATOR, NOW);
    await expect(
      l.check(USER).then((check) => {
        check.assert();
      }),
    ).rejects.toMatchObject({
      code: 'quota_exceeded',
    });
    await l.setOverride(USER, 10, OPERATOR, NOW);
    await expect(
      l.check(USER).then((check) => {
        check.assert();
      }),
    ).resolves.toBeUndefined();
    expect(await l.allowance(USER)).toEqual({ owned: 3, limit: 10, remaining: 7 });
    await l.setOverride(USER, 'default', OPERATOR, NOW);
    expect(await l.allowance(USER)).toEqual({ owned: 3, limit: null, remaining: null });
    expect(world.published.map((event) => [event.type, event.payload])).toEqual([
      ['identity.organization_limit_changed', { override: 3, previous: null }],
      ['identity.organization_limit_changed', { override: 10, previous: 3 }],
      ['identity.organization_limit_changed', { override: null, previous: 10 }],
    ]);
    expect(world.published[0]).toMatchObject({
      actor: OPERATOR,
      target: { type: 'user', id: USER },
    });
    expect(world.published[0]?.organizationId).toBeUndefined();
  });

  it('refuses an invalid override and an id that is no account', async () => {
    const { limits: l } = limits(3);
    for (const value of [-1, 2.5, '4', null])
      await expect(l.setOverride(USER, value, OPERATOR)).rejects.toMatchObject({
        code: 'quota_invalid',
      });
    await expect(l.setOverride('../etc', 1, OPERATOR)).rejects.toMatchObject({
      code: 'account_not_found',
    });
  });
});

describe('new organizations per client network', () => {
  it('stops creations from one network at the daily limit, and not another network', async () => {
    const { limits: l } = limits(null, 2);
    await l.countCreation(USER, '203.0.113.7', NOW);
    await l.countCreation(USER, '203.0.113.7', NOW);
    await expect(
      l.countCreation(USER, '203.0.113.7', new Date(NOW.getTime() + 3_600_000)),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 23 * 3600,
      details: { quota: 'organizations_per_network', limit: 2 },
      refusal: { subject: { accountId: USER } },
    });
    await expect(l.countCreation(USER, '203.0.113.8', NOW)).resolves.toBeUndefined();
    // A day after the network's first creation, it may create again.
    await expect(
      l.countCreation(USER, '203.0.113.7', new Date(NOW.getTime() + 24 * 3_600_000)),
    ).resolves.toBeUndefined();
  });

  it('counts an IPv6 /64 as one network, IPv4-mapped addresses as IPv4', async () => {
    const { limits: l } = limits(null, 1);
    await l.countCreation(USER, '2001:db8:1:2::1', NOW);
    await expect(l.countCreation(USER, '2001:db8:1:2:ffff::9', NOW)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await expect(l.countCreation(USER, '2001:db8:1:3::1', NOW)).resolves.toBeUndefined();
    await l.countCreation(USER, '198.51.100.4', NOW);
    await expect(l.countCreation(USER, '::ffff:198.51.100.4', NOW)).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });

  it('counts nothing without a limit', async () => {
    const { world, limits: l } = limits(null, null);
    for (let i = 0; i < 20; i++) await l.countCreation(USER, '203.0.113.7', NOW);
    expect(world.scopes).toEqual([]);
  });
});
