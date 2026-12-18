import { ConflictError, DomainError } from './errors.js';

/**
 * The legal documents of an installation that offers its service to others (ADR 0037, section 9):
 * the terms of service, the privacy policy and the data processing agreement (DPA). Each is set by
 * an address and a version; an installation that sets neither asks for nothing.
 *
 * Who agrees to what: an account accepts the terms, for itself. An organization accepts the DPA,
 * through an owner. The privacy policy is information (GDPR, articles 13 and 14): it is shown and
 * linked, never "accepted".
 */
export const LEGAL_DOCUMENTS = ['terms', 'privacy', 'dpa'] as const;
export type LegalDocument = (typeof LEGAL_DOCUMENTS)[number];

/** 1 to 64 letters, digits, dots, dashes and underscores, starting and ending with a letter or digit. */
export const LEGAL_VERSION = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

export interface LegalDocumentVersion {
  readonly document: LegalDocument;
  /** Where this version can be read again, on the operator's site, outside the control plane. */
  readonly url: string;
  readonly version: string;
}

/** The documents this installation asks for; a missing one is asked of nobody. */
export interface LegalSettings {
  readonly terms?: LegalDocumentVersion;
  readonly privacy?: LegalDocumentVersion;
  readonly dpa?: LegalDocumentVersion;
}

export function isLegalDocument(value: unknown): value is LegalDocument {
  return typeof value === 'string' && (LEGAL_DOCUMENTS as readonly string[]).includes(value);
}

export function isLegalVersion(value: unknown): value is string {
  return typeof value === 'string' && LEGAL_VERSION.test(value);
}

type Pair = { readonly url?: string | undefined; readonly version?: string | undefined };

/** A document is asked for only when both its address and its version are set. */
export function legalSettings(input: {
  readonly terms?: Pair;
  readonly privacy?: Pair;
  readonly dpa?: Pair;
}): LegalSettings {
  const settings: { -readonly [K in LegalDocument]?: LegalDocumentVersion } = {};
  for (const document of LEGAL_DOCUMENTS) {
    const { url, version } = input[document] ?? {};
    if (url && version) settings[document] = { document, url, version };
  }
  return settings;
}

/** The version accepted is not, or no longer, the current one. Nothing was recorded. */
export function legalVersionChanged(
  document: LegalDocument,
  current: LegalDocumentVersion | undefined,
): ConflictError {
  return new ConflictError(
    'legal_version_changed',
    'This is not the current version of the document. Read the current one, then accept it.',
    { document, version: current?.version ?? null, url: current?.url ?? null },
  );
}

/**
 * The organization has not accepted the current DPA: it refuses new work, as a suspended one does,
 * until an owner accepts. Reading, exporting and deleting it stay open.
 */
export function dpaAcceptanceRequired(current: LegalDocumentVersion): ConflictError {
  return new ConflictError(
    'dpa_acceptance_required',
    'An owner of this organization must accept the current data processing agreement first.',
    { document: current.document, version: current.version, url: current.url },
  );
}

/**
 * What to record for a document whose `offered` version a person accepted: the current version,
 * or nothing when the installation does not ask for this document (then `offered` is ignored, so
 * that an installation without the setting behaves as before it). Any other version, or none,
 * while the document is asked for, is refused.
 */
export function acceptedVersion(
  current: LegalDocumentVersion | undefined,
  offered: string | undefined,
): LegalDocumentVersion | undefined {
  if (!current) return undefined;
  if (offered !== current.version) throw legalVersionChanged(current.document, current);
  return current;
}

/**
 * The account has not accepted the current version of a document it must accept: every request
 * answers this until it does, except reading its session, accepting, signing out, and exporting or
 * deleting the account (GDPR rights never wait for a new contract).
 */
export class LegalAcceptanceRequiredError extends DomainError {
  readonly kind = 'forbidden' as const;
  readonly code = 'legal_acceptance_required';

  constructor(documents: readonly LegalDocumentVersion[]) {
    super('Accept the current version of these documents before anything else.', {
      documents: documents.map(({ document, url, version }) => ({ document, url, version })),
    });
  }
}
