import { describe, expect, it } from 'vitest';

import { REFUSALS, refusal, refusalOf } from './refusal';

describe('refusals of Hetzner', () => {
  it.each([
    [401, 'unauthorized', 'key_unknown'],
    [403, 'forbidden', 'key_reads_only'],
    [403, 'token_readonly', 'key_reads_only'],
    [403, 'resource_limit_exceeded', 'limit_reached'],
    [403, 'maintenance', 'busy'],
    [409, 'uniqueness_error', 'name_taken'],
    [409, 'conflict', 'busy'],
    [412, 'resource_unavailable', 'sold_out'],
    [422, 'placement_error', 'sold_out'],
    [422, 'invalid_input', 'refused'],
    [423, 'locked', 'busy'],
    [423, 'protected', 'protected'],
    [429, 'rate_limit_exceeded', 'busy'],
    // Something on the way answered, not Hetzner.
    [403, undefined, 'refused'],
    [429, undefined, 'busy'],
    [404, undefined, 'refused'],
  ] as const)('reads %i %s as %s', (status, code, reason) => {
    expect(refusalOf(status, code)).toBe(reason);
  });

  it.each([
    [500, 'server_error'],
    [502, undefined],
    [504, 'timeout'],
    [422, 'service_error'],
    [408, undefined],
    [201, undefined],
  ] as const)('says nothing of %i %s: the request may have been carried out', (status, code) => {
    expect(refusalOf(status, code)).toBeUndefined();
  });

  it('has a sentence and a stable code for each', () => {
    for (const reason of Object.keys(REFUSALS) as (keyof typeof REFUSALS)[])
      expect(refusal(reason)).toMatchObject({
        code: `provider_${reason}`,
        message: REFUSALS[reason],
      });
  });
});
