import { Secret } from '@shipkeep/domain';
import { generateHybridIdentity, identityToRecipient } from 'age-encryption';

import type { BackupKeyGenerator } from '../application/ports';

/**
 * A new key pair for a backup target: age's hybrid one, ML-KEM-768 with X25519 (`age1pq1…`,
 * `AGE-SECRET-KEY-PQ-1…`). Backups are kept for years and a target never changes its key, so what
 * is copied from a bucket today must stay closed to a quantum computer later (ADR 0038, section 6).
 * The instance backup has keys of its own (ADR 0026).
 */
export const generateBackupKeys: BackupKeyGenerator = async () => {
  const identity = await generateHybridIdentity();
  return { identity: new Secret(identity), recipient: await identityToRecipient(identity) };
};
