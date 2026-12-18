import { Inject, Injectable } from '@nestjs/common';
import { legalVersionChanged } from '@shipkeep/domain';

import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { AuthenticationError } from '../domain/identity-policy';

import { IDENTITY_STORE, type IdentityStore } from './identity-store';
import type { SecurityContext } from './mfa-commands';

/**
 * An account accepts the current terms (ADR 0037, section 9): after a new version, or at the
 * first sign-in of an account created on the server (ADR 0020). A person does it, from a browser
 * session; until then the account's other requests answer `403 legal_acceptance_required`.
 */
@Injectable()
export class TermsAcceptanceCommands {
  constructor(
    @Inject(IDENTITY_STORE) private readonly users: IdentityStore,
    private readonly legal: LegalAcceptances,
  ) {}

  /** Records the current version once, audited as `identity.legal_accepted`; again, nothing. */
  async accept(context: SecurityContext, version: string, now = new Date()): Promise<void> {
    // Checked before the lock: only the current version, and only when terms are set. Without
    // them there is nothing to accept, and no version is the current one.
    const terms = this.legal.terms(version);
    if (!terms) throw legalVersionChanged('terms', undefined);
    await this.users.withUserLock(context.userId, async (user) => {
      if (user.status !== 'active' || user.securityVersion !== context.securityVersion)
        throw new AuthenticationError();
      await this.legal.recordTerms(
        user.id,
        terms,
        { kind: 'user', id: user.id, ip: context.ip },
        now,
      );
    });
  }
}
