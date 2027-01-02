import { DomainError } from '@shipkeep/domain';

/**
 * The key-encryption key that this control plane holds is not the one of its database: nothing is
 * encrypted under it. Only the operator can change that, and the message says how.
 */
export class EncryptionKeyError extends DomainError {
  readonly kind = 'unavailable' as const;
  readonly code: 'encryption_key_replaced' | 'encryption_key_mismatch';

  private constructor(code: EncryptionKeyError['code'], message: string) {
    super(message);
    this.code = code;
  }

  /** A rotation ended since the control plane read its key. */
  static replaced(): EncryptionKeyError {
    return new EncryptionKeyError(
      'encryption_key_replaced',
      'The key-encryption key was replaced since the control plane started: restart it.',
    );
  }

  /** Another installation's key file, or one of before a rotation. */
  static mismatch(): EncryptionKeyError {
    return new EncryptionKeyError(
      'encryption_key_mismatch',
      'The key-encryption key of this server does not open the secrets of its database: put back the one they were encrypted under, then restart the control plane.',
    );
  }
}
