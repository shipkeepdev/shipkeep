import { ConflictError, InvalidInputError } from './errors.js';

/**
 * Why the operator suspends an account or an organization (ADR 0037, section 5). A closed list:
 * owners see the code, and nothing the operator types reaches them unchecked.
 */
export const SUSPENSION_REASONS = ['abuse', 'terms', 'legal', 'request', 'security'] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

const reasons: ReadonlySet<string> = new Set(SUSPENSION_REASONS);

export function isSuspensionReason(value: unknown): value is SuspensionReason {
  return typeof value === 'string' && reasons.has(value);
}

/** The reason, or a refusal that lists the codes and never repeats what was given. */
export function parseSuspensionReason(value: string): SuspensionReason {
  if (isSuspensionReason(value)) return value;
  throw new InvalidInputError(
    'unknown_suspension_reason',
    `The reason is one of: ${SUSPENSION_REASONS.join(', ')}.`,
  );
}

/** The statuses of an account (SPEC 4). `deleting`: its deletion was asked (ADR 0037, section 8). */
export type AccountStatus = 'pending' | 'active' | 'suspended' | 'disabled' | 'deleting';

/**
 * The status of an account the operator suspends. An account that never confirmed its address
 * can be suspended too: it then cannot confirm it until the suspension ends.
 */
export function accountStatusAfterSuspension(status: AccountStatus): 'suspended' {
  if (status === 'suspended')
    throw new ConflictError('account_already_suspended', 'This account is already suspended.');
  if (status === 'disabled')
    throw new ConflictError('account_disabled', 'This account is disabled.');
  // Its purge takes it anyway, and a suspension would lose the date of that purge.
  if (status === 'deleting')
    throw new ConflictError('account_deleting', 'This account is being deleted.');
  return 'suspended';
}

/**
 * The status of an account whose suspension ends: what it was, read from whether its address is
 * confirmed. Its security version does not change, so its sessions and API tokens work again.
 */
export function accountStatusAfterUnsuspension(
  status: AccountStatus,
  verified: boolean,
): 'active' | 'pending' {
  if (status !== 'suspended')
    throw new ConflictError('account_not_suspended', 'This account is not suspended.');
  return verified ? 'active' : 'pending';
}

/**
 * Why an organization is suspended: on its own, by the operator, and with the account that alone
 * owned it when that account was suspended. Each ends on its own; the organization is suspended
 * while either holds.
 */
export interface OrganizationSuspension {
  readonly reason: SuspensionReason | null;
  readonly withAccount: { readonly id: string; readonly reason: SuspensionReason } | null;
}

export function isOrganizationSuspended(suspension: OrganizationSuspension): boolean {
  return suspension.reason !== null || suspension.withAccount !== null;
}

/** The reason owners see: the organization's own, else its owner's. */
export function organizationSuspensionReason(
  suspension: OrganizationSuspension,
): SuspensionReason | null {
  return suspension.reason ?? suspension.withAccount?.reason ?? null;
}

/**
 * The suspension once the operator suspends the organization on its own. One that came with its
 * owner's account stays beside it: each ends on its own.
 */
export function organizationSuspensionAfterSuspension(
  suspension: OrganizationSuspension,
  reason: SuspensionReason,
): OrganizationSuspension {
  if (suspension.reason !== null)
    throw new ConflictError(
      'organization_already_suspended',
      'This organization is already suspended.',
    );
  return { reason, withAccount: suspension.withAccount };
}

/**
 * The suspension left once the operator lifts the organization's own. One that came with its
 * owner's account ends with that account only: lifting it alone would let the organization's
 * project tokens act for a suspended account.
 */
export function organizationSuspensionAfterUnsuspension(
  suspension: OrganizationSuspension,
): OrganizationSuspension {
  if (suspension.reason === null) {
    if (suspension.withAccount)
      throw new ConflictError(
        'organization_suspended_with_account',
        'This organization is suspended with the account that alone owns it: unsuspend that account.',
      );
    throw new ConflictError('organization_not_suspended', 'This organization is not suspended.');
  }
  return { reason: null, withAccount: suspension.withAccount };
}

/** The answer to a change a suspended organization may not make (ADR 0037, section 7). */
export function organizationSuspendedError(reason: SuspensionReason): ConflictError {
  return new ConflictError(
    'organization_suspended',
    'This organization is suspended: it can be read, exported and deleted, and nothing else.',
    { reason },
  );
}
