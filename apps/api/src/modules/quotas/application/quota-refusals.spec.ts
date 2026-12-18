import { Logger } from '@nestjs/common';

import { ORG, OTHER_ORG, quotaWorld, USER } from '../../../testing/memory-quotas';

import { QuotaRefusals } from './quota-refusals';

const at = (iso: string) => new Date(`2026-12-18T${iso}Z`);
const ACTOR = { kind: 'user' as const, id: USER, ip: '203.0.113.9' };

describe('QuotaRefusals', () => {
  it('audits the first refusal of a quota per organization and UTC hour, and no other', async () => {
    const world = quotaWorld();
    const refusals = new QuotaRefusals(world.windows, world.transaction, world.events);
    const servers = {
      quota: 'servers' as const,
      limit: 3,
      used: 3,
      subject: { organizationId: ORG },
    };
    expect(await refusals.record(servers, ACTOR, at('21:05:00.000'))).toBe(true);
    expect(await refusals.record(servers, ACTOR, at('21:59:59.999'))).toBe(false);
    // Another quota, another organization, another hour: each audited once.
    expect(
      await refusals.record({ ...servers, quota: 'deployments' }, ACTOR, at('21:10:00.000')),
    ).toBe(true);
    expect(
      await refusals.record(
        { ...servers, subject: { organizationId: OTHER_ORG } },
        ACTOR,
        at('21:10:00.000'),
      ),
    ).toBe(true);
    expect(await refusals.record(servers, ACTOR, at('22:00:00.000'))).toBe(true);
    expect(
      world.published.map((event) => [event.type, event.organizationId, event.payload]),
    ).toEqual([
      ['quota.exceeded', ORG, { quota: 'servers', limit: 3, used: 3 }],
      ['quota.exceeded', ORG, { quota: 'deployments', limit: 3, used: 3 }],
      ['quota.exceeded', OTHER_ORG, { quota: 'servers', limit: 3, used: 3 }],
      ['quota.exceeded', ORG, { quota: 'servers', limit: 3, used: 3 }],
    ]);
    expect(world.published[0]).toMatchObject({
      actor: ACTOR,
      target: { type: 'organization', id: ORG },
    });
    // Each in the organization's own scope.
    expect(world.scopes).toContain(`tenant:${ORG}`);
  });

  it("audits an account's refusal as one of its own events, without an organization", async () => {
    const world = quotaWorld();
    const refusals = new QuotaRefusals(world.windows, world.transaction, world.events);
    const refusal = {
      quota: 'organizations_per_network' as const,
      limit: 10,
      subject: { accountId: USER },
    };
    expect(await refusals.record(refusal, ACTOR, at('08:00:00.000'))).toBe(true);
    expect(await refusals.record(refusal, ACTOR, at('08:30:00.000'))).toBe(false);
    expect(world.published).toHaveLength(1);
    expect(world.published[0]).toMatchObject({
      type: 'quota.exceeded',
      target: { type: 'user', id: USER },
      payload: { quota: 'organizations_per_network', limit: 10 },
    });
    expect(world.published[0]?.organizationId).toBeUndefined();
    expect(world.published[0]?.payload).not.toHaveProperty('used');
    expect(world.scopes).toEqual(['none', 'none']);
  });

  it('never fails the refusal when the audit cannot be written, and logs no detail', async () => {
    const world = quotaWorld();
    const refusals = new QuotaRefusals(world.windows, world.transaction, world.events);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      world.setStoreDown(true);
      await expect(
        refusals.record(
          { quota: 'servers', limit: 1, used: 1, subject: { organizationId: ORG } },
          ACTOR,
        ),
      ).resolves.toBe(false);
      world.setStoreDown(false);
      world.setAuditDown(true);
      await expect(
        refusals.record(
          { quota: 'servers', limit: 1, used: 1, subject: { organizationId: ORG } },
          ACTOR,
        ),
      ).resolves.toBe(false);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
    } finally {
      warn.mockRestore();
    }
  });
});
