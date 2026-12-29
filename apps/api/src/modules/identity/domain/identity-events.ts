import { type Actor, createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

export function identityEvent(
  action: string,
  userId: string,
  actor: Actor,
  occurredAt: Date,
): DomainEvent {
  return createEvent({
    type: `identity.${action}`,
    actor,
    target: { type: 'user', id: userId },
    payload: {},
    occurredAt,
  });
}

/**
 * Old records Shipkeep deleted on its own, across accounts (ADR 0037, section 3): how many, and
 * never whose, nor an address, a browser or a hash.
 */
export function identityRecordsDeleted(
  records: 'ended_sessions' | 'expired_links',
  count: number,
  occurredAt: Date,
): DomainEvent {
  return createEvent({
    type: `identity.${records}_deleted`,
    actor: SYSTEM_ACTOR,
    target: { type: 'control_plane', id: 'self' },
    payload: { count },
    occurredAt,
  });
}
