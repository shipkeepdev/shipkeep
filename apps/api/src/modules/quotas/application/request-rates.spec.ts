import { ORG, OTHER_ORG, quotaWorld } from '../../../testing/memory-quotas';
import { UNLIMITED } from '../domain/quota';

import { QuotaLimits } from './quota-limits';
import { RequestRates } from './request-rates';

const MINUTE = Date.parse('2026-12-18T21:47:00.000Z');

function rates(apiRequests: number | null) {
  const world = quotaWorld({ organization: { ...UNLIMITED, api_requests: apiRequests } });
  const limits = new QuotaLimits(world.settings, world.store, world.transaction);
  return { world, limits, rates: new RequestRates(limits) };
}

describe('API requests per organization', () => {
  it('admits requests below the limit and refuses at it until the next minute', async () => {
    const { rates: r } = rates(3);
    for (let i = 0; i < 3; i++) expect(await r.admit(ORG, MINUTE + i)).toEqual({ allowed: true });
    expect(await r.admit(ORG, MINUTE + 15_000)).toEqual({
      allowed: false,
      limit: 3,
      retryAfterSeconds: 45,
    });
    // Another organization is not affected.
    expect(await r.admit(OTHER_ORG, MINUTE + 15_000)).toEqual({ allowed: true });
    expect(await r.admit(ORG, MINUTE + 60_000)).toEqual({ allowed: true });
    expect(r.used(ORG, MINUTE + 60_000)).toBe(1);
  });

  it('counts without a limit, for the usage, and never refuses', async () => {
    const { rates: r } = rates(null);
    for (let i = 0; i < 50; i++) expect((await r.admit(ORG, MINUTE)).allowed).toBe(true);
    expect(r.used(ORG, MINUTE)).toBe(50);
  });

  it('reads the limits at most once a minute per organization, and an override after it', async () => {
    const { world, rates: r } = rates(1000);
    for (let i = 0; i < 20; i++) await r.admit(ORG, MINUTE + i);
    expect(world.reads.overrides).toBe(1);
    world.overrides.set(ORG, { api_requests: 1 });
    expect((await r.admit(ORG, MINUTE + 61_000)).allowed).toBe(true);
    expect(world.reads.overrides).toBe(2);
    expect((await r.admit(ORG, MINUTE + 62_000)).allowed).toBe(false);
  });
});
