import { Inject, Injectable } from '@nestjs/common';
import {
  acceptedVersion,
  type Actor,
  createEvent,
  dpaAcceptanceRequired,
  LegalAcceptanceRequiredError,
  type LegalDocumentVersion,
  type LegalSettings,
} from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import {
  LEGAL_SETTINGS,
  LEGAL_STORE,
  type LegalSettingsSource,
  type LegalStore,
} from './legal-store';

/**
 * Terms, privacy policy and DPA (ADR 0037, section 9, #711). With no document set, nothing is
 * asked and nothing is read: a self-hosted installation behaves as it always did.
 *
 * - An account accepts the terms, at sign-up or, after a new version, before anything else.
 * - An organization accepts the DPA through an owner: at its creation, and after a new version
 *   before any new work.
 * - The privacy policy is information. It is shown and linked, never accepted.
 *
 * Acceptances are appended, once per version, and each one is audited.
 */
@Injectable()
export class LegalAcceptances {
  constructor(
    @Inject(LEGAL_SETTINGS) private readonly settings: LegalSettingsSource,
    @Inject(LEGAL_STORE) private readonly store: LegalStore,
    private readonly events: DomainEventBus,
  ) {}

  /** The documents this installation asks for, with their addresses and current versions. */
  documents(): LegalSettings {
    return this.settings.current();
  }

  /** What the account must accept before any other request; empty when nothing. */
  async pending(userId: string): Promise<readonly LegalDocumentVersion[]> {
    const terms = this.documents().terms;
    if (!terms) return [];
    return (await this.store.accountAccepted(userId, terms.version)) ? [] : [terms];
  }

  /** Refuses with `403 legal_acceptance_required` while the account has something to accept. */
  async requireAccount(userId: string): Promise<void> {
    const pending = await this.pending(userId);
    if (pending.length > 0) throw new LegalAcceptanceRequiredError(pending);
  }

  /** The terms to record for the version a person accepted. Checked before anything is written. */
  terms(offered: string | undefined): LegalDocumentVersion | undefined {
    return acceptedVersion(this.documents().terms, offered);
  }

  /** The DPA to record for the version an owner accepted. Checked before anything is written. */
  dpa(offered: string | undefined): LegalDocumentVersion | undefined {
    return acceptedVersion(this.documents().dpa, offered);
  }

  /**
   * Records the account's acceptance of the terms, in the caller's transaction, outside any
   * organization. Audited as `identity.legal_accepted`; a version already recorded changes
   * nothing and audits nothing.
   */
  async recordTerms(
    userId: string,
    accepted: LegalDocumentVersion,
    actor: Actor,
    now: Date,
  ): Promise<boolean> {
    if (accepted.document !== 'terms') throw new Error('Only the terms bind an account.');
    if (
      !(await this.store.append({
        id: uuidv7(),
        userId,
        organizationId: null,
        document: 'terms',
        version: accepted.version,
        acceptedAt: now,
      }))
    )
      return false;
    await this.events.publish([
      createEvent({
        type: 'identity.legal_accepted',
        actor,
        target: { type: 'user', id: userId },
        payload: { document: 'terms', version: accepted.version, url: accepted.url },
        occurredAt: now,
      }),
    ]);
    return true;
  }

  /**
   * Records the organization's acceptance of the DPA by one of its owners, in the caller's
   * transaction, in the organization's tenant context. Audited as `organization.dpa_accepted`;
   * a version the organization already accepted changes nothing and audits nothing.
   */
  async recordDpa(
    organizationId: string,
    userId: string,
    accepted: LegalDocumentVersion,
    actor: Actor,
    now: Date,
  ): Promise<boolean> {
    if (accepted.document !== 'dpa') throw new Error('Only the DPA binds an organization.');
    if (
      !(await this.store.append({
        id: uuidv7(),
        userId,
        organizationId,
        document: 'dpa',
        version: accepted.version,
        acceptedAt: now,
      }))
    )
      return false;
    await this.events.publish([
      createEvent({
        type: 'organization.dpa_accepted',
        occurredAt: now,
        organizationId,
        actor,
        target: { type: 'organization', id: organizationId },
        payload: { document: 'dpa', version: accepted.version, url: accepted.url },
      }),
    ]);
    return true;
  }

  /** Whether the organization accepted the current DPA; true when the installation asks none. */
  async organizationAccepted(organizationId: string): Promise<boolean> {
    const dpa = this.documents().dpa;
    if (!dpa) return true;
    return this.store.tenant(organizationId, () =>
      this.store.organizationAccepted(organizationId, dpa.version),
    );
  }

  /** Refuses new work with `409 dpa_acceptance_required` until an owner accepts the current DPA. */
  async requireOrganization(organizationId: string): Promise<void> {
    const dpa = this.documents().dpa;
    if (dpa && !(await this.organizationAccepted(organizationId))) throw dpaAcceptanceRequired(dpa);
  }
}
