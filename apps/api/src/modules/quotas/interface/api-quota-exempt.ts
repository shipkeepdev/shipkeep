import { type CustomDecorator, SetMetadata } from '@nestjs/common';

export const API_QUOTA_EXEMPT = 'shipkeep:quotas:api-exempt';

/**
 * A route the API requests quota of its organization never counts nor refuses (ADR 0037): a
 * rollback, and the reads it needs to find its target. A rollback is how a team repairs, so no
 * quota stands in its way. The per-network and per-credential limits of SPEC 8.1 still apply.
 */
export function ApiQuotaExempt(): CustomDecorator {
  return SetMetadata(API_QUOTA_EXEMPT, true);
}
