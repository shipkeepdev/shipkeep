import { DOCUMENT } from '@angular/common';
import { inject, Injectable, signal } from '@angular/core';
import { isLegalDocument, isLegalVersion, type LegalDocument } from '@shipkeep/domain';

/** A legal document's current version, and where it can be read (ADR 0037, section 9). */
export interface LegalDocumentLink {
  readonly document: LegalDocument;
  readonly url: string;
  readonly version: string;
}

/** The documents the installation set, from `GET /auth/options`; null for each it does not. */
export interface LegalDocumentLinks {
  readonly terms: LegalDocumentLink | null;
  readonly privacy: LegalDocumentLink | null;
  readonly dpa: LegalDocumentLink | null;
}

export const NO_LEGAL_DOCUMENTS: LegalDocumentLinks = { terms: null, privacy: null, dpa: null };

/**
 * One document as the API names it, or null. The page links its address, so only an `https:`
 * address passes (`http:` on a development origin), never `javascript:` or a relative one.
 */
export function legalDocumentLink(value: unknown, secure = true): LegalDocumentLink | null {
  if (typeof value !== 'object' || value === null) return null;
  const { document, url, version } = value as Record<string, unknown>;
  if (!isLegalDocument(document) || !isLegalVersion(version) || typeof url !== 'string')
    return null;
  if (url.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && (secure || parsed.protocol !== 'http:')) ||
    parsed.username ||
    parsed.password
  )
    return null;
  return { document, url: parsed.href, version };
}

/** The documents of `GET /auth/options`, each kept only when it is well formed and in its place. */
export function legalDocumentLinks(value: unknown, secure = true): LegalDocumentLinks {
  if (typeof value !== 'object' || value === null) return NO_LEGAL_DOCUMENTS;
  const fields = value as Record<string, unknown>;
  const pick = (name: LegalDocument) => {
    const link = legalDocumentLink(fields[name], secure);
    return link?.document === name ? link : null;
  };
  return { terms: pick('terms'), privacy: pick('privacy'), dpa: pick('dpa') };
}

/** The documents an account must accept, from its session or a refusal; at most the three. */
export function pendingLegalDocuments(value: unknown, secure = true): readonly LegalDocumentLink[] {
  if (!Array.isArray(value)) return [];
  const links = value
    .slice(0, 3)
    .map((entry) => legalDocumentLink(entry, secure))
    .filter((link): link is LegalDocumentLink => link?.document === 'terms');
  return links.filter(
    (link, index) => links.findIndex((other) => other.document === link.document) === index,
  );
}

/**
 * What the signed-in account must accept before anything else (ADR 0037, section 9). Its session
 * says so when the page loads, and any request refused with `403 legal_acceptance_required` says
 * so when a new version comes while the page is open: the page then shows the acceptance screen
 * instead of the one it was on. A request refused with `409 dpa_acceptance_required` counts in
 * `dpaRefused`, so that the organization's page can say why and offer its owners the new DPA.
 */
@Injectable({ providedIn: 'root' })
export class LegalGate {
  private readonly documents = signal<readonly LegalDocumentLink[]>([]);
  /** The documents to accept; empty when nothing waits. */
  readonly pending = this.documents.asReadonly();
  /** How many requests an organization refused because its DPA waits for an owner. */
  readonly dpaRefused = signal(0);
  /** On an `http:` page, as in development, `http:` addresses of the documents pass too. */
  readonly #secure = inject(DOCUMENT).location.protocol !== 'http:';
  #generation = 0;

  /**
   * Taken by a client before it sends a request, and given back with its answer: a refusal of a
   * request sent before the terms were accepted, or before another sign-in, raises nothing.
   */
  generation(): number {
    return this.#generation;
  }

  set(value: unknown): void {
    this.documents.set(pendingLegalDocuments(value, this.#secure));
  }

  clear(): void {
    this.#generation++;
    this.documents.set([]);
  }

  /**
   * Notes the refusals that concern the legal documents, of a request sent at `sentAt` (its
   * `generation()`); the answer itself is unchanged.
   */
  async observe(response: Response, sentAt: number): Promise<Response> {
    if (response.status !== 403 && response.status !== 409) return response;
    const problem = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: unknown; details?: { documents?: unknown } } | null;
    if (
      response.status === 403 &&
      problem?.code === 'legal_acceptance_required' &&
      sentAt === this.#generation
    )
      this.set(problem.details?.documents);
    if (response.status === 409 && problem?.code === 'dpa_acceptance_required')
      this.dpaRefused.update((count) => count + 1);
    return response;
  }
}
