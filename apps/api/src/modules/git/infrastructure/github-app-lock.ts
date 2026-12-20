import { createHash } from 'node:crypto';

/**
 * The lock of an organization's App (#844). A replacement takes it whole; what records something
 * the App sent or was asked takes it shared, then checks that the App is still the same.
 */
export function githubAppLockKey(organizationId: string): bigint {
  const hash = createHash('sha256').update(`shipkeep:github-app:${organizationId}`).digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
