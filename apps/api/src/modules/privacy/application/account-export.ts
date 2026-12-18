import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { describeDevice } from '../../identity/domain/device';
import { EXPORT_EXCLUSIONS } from '../domain/privacy';

import { ACCOUNT_EXPORT_STORE, type AccountExportStore, type ExportedEvent } from './ports';

/** Rows read per page: each page is a short transaction of its own. */
const PAGE = 500;

/**
 * An account's own data as one JSON document (ADR 0037, section 8): the account, its sessions
 * (times, addresses, browser), its API tokens (names, scopes, times, never a secret), its
 * memberships, the versions of the terms it accepted, and its account events. Never a hash, a seed, a token or a key. Streamed in pieces,
 * each page read in a transaction of its own: none is held across the response. Call it only after
 * `AccountDeletion.authorizeExport` recorded the export.
 */
@Injectable()
export class AccountExport {
  constructor(@Inject(ACCOUNT_EXPORT_STORE) private readonly store: AccountExportStore) {}

  async *document(userId: string, now = new Date()): AsyncGenerator<string> {
    const profile = await this.store.profile(userId);
    if (!profile) throw new NotFoundError('resource');
    const head = {
      format: 'shipkeep.account-export',
      version: 1,
      exportedAt: now.toISOString(),
      notIncluded: EXPORT_EXCLUSIONS,
      account: {
        id: profile.id,
        email: profile.email,
        displayName: profile.displayName,
        status: profile.status,
        emailVerifiedAt: iso(profile.emailVerifiedAt),
        createdAt: profile.createdAt.toISOString(),
        secondFactor: {
          enabled: profile.secondFactor.enabled,
          enabledAt: iso(profile.secondFactor.enabledAt),
          recoveryCodesLeft: profile.recoveryCodesLeft,
        },
      },
      memberships: (await this.store.memberships(userId)).map((membership) => ({
        organizationId: membership.organizationId,
        organizationName: membership.organizationName,
        organizationSlug: membership.organizationSlug,
        role: membership.role,
        createdAt: membership.createdAt.toISOString(),
      })),
      legalAcceptances: (await this.store.legalAcceptances(userId)).map((acceptance) => ({
        document: acceptance.document,
        version: acceptance.version,
        acceptedAt: acceptance.acceptedAt.toISOString(),
      })),
    };
    // The head without its closing brace: the arrays follow as members of the same object.
    yield JSON.stringify(head).slice(0, -1);
    yield* this.array(
      'sessions',
      (after) => this.store.sessions(userId, after, PAGE),
      (session) => ({
        id: session.id,
        ip: session.ip,
        browser: describeDevice(session.userAgent),
        createdAt: session.createdAt.toISOString(),
        lastSeenAt: session.lastSeenAt.toISOString(),
        expiresAt: session.expiresAt.toISOString(),
        revokedAt: iso(session.revokedAt),
      }),
    );
    yield* this.array(
      'apiTokens',
      (after) => this.store.apiTokens(userId, after, PAGE),
      (token) => ({
        id: token.id,
        name: token.name,
        scopes: token.scopes,
        project: token.projectId
          ? { organizationId: token.organizationId, projectId: token.projectId }
          : null,
        createdAt: token.createdAt.toISOString(),
        expiresAt: token.expiresAt.toISOString(),
        revokedAt: iso(token.revokedAt),
        lastUsedAt: iso(token.lastUsedAt),
      }),
    );
    yield* this.array('events', (after) => this.store.events(userId, after, PAGE), eventLine);
    yield '}\n';
  }

  /** `,"name":[...]`, page after page, each element as JSON. */
  private async *array<T extends { readonly id: string }>(
    name: string,
    page: (after: string | undefined) => Promise<T[]>,
    shape: (item: T) => unknown,
  ): AsyncGenerator<string> {
    yield `,${JSON.stringify(name)}:[`;
    let after: string | undefined;
    let first = true;
    for (;;) {
      const items = await page(after);
      if (!items.length) break;
      yield items
        .map((item, index) => `${first && index === 0 ? '' : ','}${JSON.stringify(shape(item))}`)
        .join('');
      first = false;
      after = items.at(-1)?.id;
      if (items.length < PAGE) break;
    }
    yield ']';
  }
}

/** An audit event as an export shows it. */
export function eventLine(event: ExportedEvent): Record<string, unknown> {
  return {
    id: event.id,
    organizationId: event.organizationId,
    action: event.action,
    actor: { kind: event.actorKind, id: event.actorId, ip: event.ip },
    target: { type: event.targetType, id: event.targetId },
    metadata: event.metadata,
    createdAt: event.createdAt.toISOString(),
  };
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}
