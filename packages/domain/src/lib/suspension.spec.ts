import { ConflictError, InvalidInputError } from './errors.js';
import { OPERATOR_ACTOR, SYSTEM_ACTOR } from './events.js';
import {
  accountStatusAfterSuspension,
  isOrganizationSuspended,
  isSuspensionReason,
  organizationSuspendedError,
  organizationSuspensionAfterSuspension,
  organizationSuspensionAfterUnsuspension,
  organizationSuspensionReason,
  parseSuspensionReason,
  SUSPENSION_REASONS,
  accountStatusAfterUnsuspension,
} from './suspension.js';

const ACCOUNT = '0190f5a8-7b1c-7e2d-8f3a-000000000001';

describe('the operator', () => {
  it('acts as an actor of its own, distinct from what Shipkeep does by itself', () => {
    expect(OPERATOR_ACTOR).toEqual({ kind: 'operator' });
    expect(OPERATOR_ACTOR.kind).not.toBe(SYSTEM_ACTOR.kind);
  });
});

describe('suspension reasons (ADR 0037, section 5)', () => {
  it('are a closed list of codes', () => {
    expect(SUSPENSION_REASONS).toEqual(['abuse', 'terms', 'legal', 'request', 'security']);
    for (const reason of SUSPENSION_REASONS) {
      expect(isSuspensionReason(reason)).toBe(true);
      expect(parseSuspensionReason(reason)).toBe(reason);
    }
  });

  it.each([
    '',
    'Abuse',
    ' abuse',
    'abuse ',
    'abuse\n',
    'spam',
    'abuse; drop table users',
    'x'.repeat(10_000),
    'toString',
    '__proto__',
  ])('refuses %j without repeating it', (value) => {
    expect(isSuspensionReason(value)).toBe(false);
    let refusal: unknown;
    try {
      parseSuspensionReason(value);
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(InvalidInputError);
    expect((refusal as InvalidInputError).code).toBe('unknown_suspension_reason');
    // The same words whatever was given: nothing of it is repeated.
    expect((refusal as Error).message).toBe(
      'The reason is one of: abuse, terms, legal, request, security.',
    );
  });

  it.each([undefined, null, 1, {}, ['abuse']])('refuses a value that is no text: %j', (value) => {
    expect(isSuspensionReason(value)).toBe(false);
  });
});

describe('an account suspended and unsuspended', () => {
  it('becomes suspended from active or pending', () => {
    expect(accountStatusAfterSuspension('active')).toBe('suspended');
    expect(accountStatusAfterSuspension('pending')).toBe('suspended');
  });

  it('is refused while its deletion was asked: the purge takes it (ADR 0037, section 8)', () => {
    expect(() => accountStatusAfterSuspension('deleting')).toThrow(
      expect.objectContaining({ code: 'account_deleting' }),
    );
    expect(() => accountStatusAfterUnsuspension('deleting', true)).toThrow(
      expect.objectContaining({ code: 'account_not_suspended' }),
    );
  });

  it('is refused when already suspended, or disabled', () => {
    expect(() => accountStatusAfterSuspension('suspended')).toThrow(
      expect.objectContaining({ code: 'account_already_suspended' }),
    );
    expect(() => accountStatusAfterSuspension('disabled')).toThrow(
      expect.objectContaining({ code: 'account_disabled' }),
    );
  });

  it('comes back active, or pending when its address was never confirmed', () => {
    expect(accountStatusAfterUnsuspension('suspended', true)).toBe('active');
    expect(accountStatusAfterUnsuspension('suspended', false)).toBe('pending');
  });

  it.each(['active', 'pending', 'disabled'] as const)('cannot be unsuspended when %s', (status) => {
    expect(() => accountStatusAfterUnsuspension(status, true)).toThrow(
      expect.objectContaining({ code: 'account_not_suspended' }),
    );
  });
});

describe("an organization's suspension", () => {
  const none = { reason: null, withAccount: null };
  const own = { reason: 'terms' as const, withAccount: null };
  const withAccount = { reason: null, withAccount: { id: ACCOUNT, reason: 'abuse' as const } };
  const both = { reason: 'legal' as const, withAccount: { id: ACCOUNT, reason: 'abuse' as const } };

  it('holds while it is suspended on its own or with the account that alone owns it', () => {
    expect(isOrganizationSuspended(none)).toBe(false);
    expect(isOrganizationSuspended(own)).toBe(true);
    expect(isOrganizationSuspended(withAccount)).toBe(true);
    expect(isOrganizationSuspended(both)).toBe(true);
  });

  it("gives its own reason first, then its owner's", () => {
    expect(organizationSuspensionReason(none)).toBeNull();
    expect(organizationSuspensionReason(own)).toBe('terms');
    expect(organizationSuspensionReason(withAccount)).toBe('abuse');
    expect(organizationSuspensionReason(both)).toBe('legal');
  });

  it('starts on its own, beside one that came with its owner, but never twice', () => {
    expect(organizationSuspensionAfterSuspension(none, 'terms')).toEqual(own);
    expect(organizationSuspensionAfterSuspension(withAccount, 'legal')).toEqual(both);
    for (const current of [own, both])
      expect(() => organizationSuspensionAfterSuspension(current, 'abuse')).toThrow(
        expect.objectContaining({ code: 'organization_already_suspended' }),
      );
  });

  it("ends on its own only when it was suspended on its own; its owner's still holds", () => {
    expect(organizationSuspensionAfterUnsuspension(own)).toEqual(none);
    expect(organizationSuspensionAfterUnsuspension(both)).toEqual(withAccount);
    expect(() => organizationSuspensionAfterUnsuspension(none)).toThrow(
      expect.objectContaining({ code: 'organization_not_suspended' }),
    );
    // Lifting it would let the organization's project tokens act for the suspended account.
    const refusal = (() => {
      try {
        return organizationSuspensionAfterUnsuspension(withAccount);
      } catch (error: unknown) {
        return error;
      }
    })();
    expect(refusal).toBeInstanceOf(ConflictError);
    expect(refusal).toMatchObject({ code: 'organization_suspended_with_account' });
  });

  it('is refused with a stable code and its reason, never more', () => {
    const error = organizationSuspendedError('security');
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.code).toBe('organization_suspended');
    expect(error.details).toEqual({ reason: 'security' });
  });
});
