import { type CustomDecorator, SetMetadata } from '@nestjs/common';

export const LEGAL_ACCOUNT_EXEMPT = 'shipkeep:legal:account-exempt';
export const LEGAL_DPA_EXEMPT = 'shipkeep:legal:dpa-exempt';

/**
 * A route an account reaches before it accepted the current terms (ADR 0037, section 9): reading
 * its session and accepting. Signing out needs no mark (it authenticates inside its handler), and
 * exporting or deleting the account wear this one: GDPR rights never wait for a new contract.
 */
export function LegalAcceptanceExempt(): CustomDecorator {
  return SetMetadata(LEGAL_ACCOUNT_EXEMPT, true);
}

/**
 * A change an organization may still make before an owner accepted the current DPA: accepting it,
 * and leaving (removing a server and the confirmation that needs, exporting and deleting the
 * organization). Every other change of an organization is new work, refused until then.
 */
export function DpaAcceptanceExempt(): CustomDecorator {
  return SetMetadata(LEGAL_DPA_EXEMPT, true);
}
