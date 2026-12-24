import { createHash } from 'node:crypto';

/**
 * The lock of an organization's Apps (#844). What connects, replaces or removes one takes it whole;
 * what records something an App sent or was asked takes it shared, then checks that the App is
 * still there.
 */
export function githubAppLockKey(organizationId: string): bigint {
  const hash = createHash('sha256').update(`shipkeep:github-app:${organizationId}`).digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
