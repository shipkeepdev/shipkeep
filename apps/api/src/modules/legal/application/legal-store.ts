import type { LegalSettings } from '@shipkeep/domain';

export const LEGAL_STORE = Symbol('LegalStore');
export const LEGAL_SETTINGS = Symbol('LegalSettings');

/** The documents this installation asks for. Read from its settings; tests may change them. */
export interface LegalSettingsSource {
  current(): LegalSettings;
}

/** One acceptance: the terms for an account (no organization), or the DPA for an organization. */
export interface LegalAcceptanceRecord {
  readonly id: string;
  readonly userId: string;
  readonly organizationId: string | null;
  readonly document: 'terms' | 'dpa';
  readonly version: string;
  readonly acceptedAt: Date;
}

/** Append-only (ADR 0037, section 9): nothing here changes or removes a row. */
export interface LegalStore {
  /** Runs in the organization's tenant context, joining the caller's when it is the same one. */
  tenant<T>(organizationId: string, operation: () => Promise<T>): Promise<T>;
  /** Whether the account accepted this version of the terms. Outside any organization. */
  accountAccepted(userId: string, version: string): Promise<boolean>;
  /** Whether the organization accepted this version of the DPA. In its tenant context. */
  organizationAccepted(organizationId: string, version: string): Promise<boolean>;
  /** Appends the row unless its version is already recorded for its subject; true when it was. */
  append(record: LegalAcceptanceRecord): Promise<boolean>;
}
