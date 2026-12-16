/**
 * The advisory lock, per organization, that serializes what gives or releases private addresses
 * (ADR 0034) with what would change the names their containers use: an environment's name and its
 * project's slug make its DNS zone. Taken as `pg_advisory_xact_lock(PRIVATE_ADDRESSES_LOCK,
 * hashtext(organizationId))`.
 */
export const PRIVATE_ADDRESSES_LOCK = 7_315_333;
