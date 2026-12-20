import { isSuspensionReason, type OrganizationSuspension } from '@shipkeep/domain';

/** The suspension a row holds. A reason the schema would refuse never reads as no suspension. */
export function organizationSuspension(row: {
  readonly suspensionReason: string | null;
  readonly suspendedWith: { readonly id: string; readonly suspensionReason: string | null } | null;
}): OrganizationSuspension {
  const own = row.suspensionReason;
  const account = row.suspendedWith;
  return {
    reason: own === null ? null : isSuspensionReason(own) ? own : 'security',
    // Suspended with the account while that account is suspended, and no longer.
    withAccount:
      account && isSuspensionReason(account.suspensionReason)
        ? { id: account.id, reason: account.suspensionReason }
        : null,
  };
}
