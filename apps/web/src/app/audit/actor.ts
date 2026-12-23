import type { I18n } from '../ui/i18n';

import type { AuditEvent } from './audit-api';

/**
 * Who acted, in a few words. For an API token it is what used it, when the program said so: an
 * assistant through the MCP server, or the command line (ADR 0040, section 7).
 */
export function actorName(
  event: Pick<AuditEvent, 'actorKind' | 'actorId' | 'through'>,
  names: ReadonlyMap<string, string>,
  i18n: Pick<I18n, 't'>,
): string {
  switch (event.actorKind) {
    case 'system':
      return i18n.t('system');
    case 'operator':
      return i18n.t('operator');
    case 'node':
      return i18n.t('agent');
    case 'api_token':
      return i18n.t(TOKEN_USED_BY[event.through ?? 'unsaid']);
    default:
      return (event.actorId && names.get(event.actorId)) || i18n.t('user');
  }
}

/** Which API token, and whose: `Release job · Ada`. Null for another actor, or a token that is gone. */
export function tokenLabel(
  event: Pick<AuditEvent, 'token'>,
  names: ReadonlyMap<string, string>,
): string | null {
  const { token } = event;
  // A control plane of an earlier release names none.
  if (!token) return null;
  return [token.name, names.get(token.userId)].filter(Boolean).join(' · ');
}

const TOKEN_USED_BY = {
  mcp: 'assistant (MCP)',
  cli: 'command line',
  unsaid: 'API token',
} as const;
