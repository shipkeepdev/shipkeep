import type { Secret, SuspensionReason } from '@shipkeep/domain';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  /** Shown instead of the address; never used to sign in (issue #251). */
  readonly displayName?: string | null;
  readonly passwordHash: Secret;
  /** `deleting`: its deletion was asked; it is purged at `purgeAt` (ADR 0037, section 8). */
  readonly status: 'pending' | 'active' | 'suspended' | 'disabled' | 'deleting';
  /** The operator's reason while the account is suspended (ADR 0037, section 7). */
  readonly suspensionReason?: SuspensionReason | null;
  readonly emailVerifiedAt: Date | null;
  readonly purgeAt?: Date | null;
  readonly securityVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface IdentityTokenRecord {
  readonly id: string;
  readonly userId: string;
  readonly purpose: 'verify' | 'reset';
  readonly tokenHash: string;
  readonly securityVersion: number;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly csrfHash: string;
  readonly securityVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly ip: string;
  readonly userAgent: string;
}
