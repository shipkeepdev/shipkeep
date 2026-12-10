import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import { changesTheSets } from './private-network-sets-queue';

const event = (type: string, payload: Record<string, unknown> = {}) =>
  createEvent({
    type,
    organizationId: '0192f0c0-0000-7000-8000-0000000000aa',
    actor: SYSTEM_ACTOR,
    target: { type: 'organization', id: '0192f0c0-0000-7000-8000-0000000000aa' },
    payload,
  });

describe('what queues a private network set run (ADR 0034)', () => {
  it('is a change of what the sets hold, and a server that reports a new version', () => {
    for (const type of [
      'container_address.assigned',
      'allocation.observed',
      'deployment.advanced',
      'fleet.node.removed',
      'fleet.node.private_network_reported',
      'private_network.version_ahead',
    ])
      expect(changesTheSets(event(type))).toBe(true);
  });

  it('is a set its server did not apply, and no other action', () => {
    for (const end of ['failed', 'cancelled', 'compensated', 'expired'])
      expect(
        changesTheSets(event(`fleet.action.${end}`, { kind: 'configurePrivateNetwork' })),
      ).toBe(true);
    expect(changesTheSets(event('fleet.action.failed', { kind: 'createContainer' }))).toBe(false);
    expect(
      changesTheSets(event('fleet.action.succeeded', { kind: 'configurePrivateNetwork' })),
    ).toBe(false);
  });

  it("is never the run's own audit, which would queue another run", () => {
    expect(changesTheSets(event('private_network.sets_sent'))).toBe(false);
    expect(changesTheSets(event('container_address.released'))).toBe(false);
  });
});
