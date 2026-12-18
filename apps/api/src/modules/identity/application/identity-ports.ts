import type { Secret, SuspensionReason } from '@shipkeep/domain';

export const PASSWORD_HASHER = Symbol('PasswordHasher');
export interface PasswordHashing {
  hash(password: Secret): Promise<Secret>;
  verify(encoded: Secret | undefined, password: Secret): Promise<boolean>;
}

export const IDENTITY_SECRETS = Symbol('IdentitySecrets');
export interface IdentitySecrets {
  issue(): Secret;
  matches(
    purpose: 'session' | 'csrf' | 'verify' | 'reset' | 'api' | 'recovery',
    value: Secret,
    expectedHash: string,
  ): boolean;
  hash(
    purpose: 'session' | 'csrf' | 'verify' | 'reset' | 'api' | 'recovery',
    value: Secret,
  ): string;
}

export const IDENTITY_MAILER = Symbol('IdentityMailer');
export interface IdentityMailer {
  /**
   * False when the installation sends no email (ADR 0020): accounts are then created on the
   * server, and nothing that needs a message can be asked for.
   */
  readonly enabled: boolean;
  /** Enqueues encrypted delivery in the current command transaction; never contacts SMTP here. */
  send(input: {
    email: string;
    purpose: 'verify' | 'reset';
    token: Secret;
    expiresAt: Date;
  }): Promise<void>;
}

/**
 * What the operator's suspensions tell the people they concern (ADR 0037, section 7): the reason
 * code and slugs, never anything the operator typed.
 */
export type OperatorNotice =
  | {
      readonly kind: 'account_suspended';
      readonly reason: SuspensionReason;
      /** The slugs of the organizations suspended with it. */
      readonly organizations: readonly string[];
    }
  | { readonly kind: 'account_unsuspended' }
  | {
      readonly kind: 'organization_suspended';
      readonly reason: SuspensionReason;
      readonly organization: string;
    }
  | { readonly kind: 'organization_unsuspended'; readonly organization: string };

export const OPERATOR_NOTICES = Symbol('OperatorNotices');
export interface OperatorNotices {
  /** False when the installation sends no email (ADR 0020): nothing is then sent. */
  readonly enabled: boolean;
  /** Enqueues encrypted delivery in the current command transaction; never contacts SMTP here. */
  notify(email: string, notice: OperatorNotice): Promise<void>;
}
