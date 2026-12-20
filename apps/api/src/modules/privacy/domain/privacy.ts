// Deletion and export of accounts and organizations (ADR 0037, section 8): the rules that do not
// depend on where the data lives.

/**
 * How long a deletion can still be cancelled. Longer than the interval between backups (nightly,
 * ADR 0026): a request made before the newest archive is in that archive, so a restore brings the
 * `deleting` state back and the purge runs again, instead of bringing erased data back.
 */
export const DELETION_GRACE_MS = 7 * 24 * 3600 * 1000;

/** One export an hour, per account and per organization. */
export const EXPORT_INTERVAL_MS = 3600 * 1000;

/** When a deletion asked at `now` is purged. */
export function purgeTime(now: Date): Date {
  return new Date(now.getTime() + DELETION_GRACE_MS);
}

/**
 * Seconds until the next export is allowed after one at `last`; 0 when it is allowed now. A last
 * export ahead of `now` (another instance's clock) counts from `now`, never longer than the
 * interval.
 */
export function exportRetryAfterSeconds(last: Date | null, now: Date): number {
  if (!last) return 0;
  const elapsed = Math.max(0, now.getTime() - last.getTime());
  return elapsed >= EXPORT_INTERVAL_MS ? 0 : Math.ceil((EXPORT_INTERVAL_MS - elapsed) / 1000);
}

/** What an export leaves out, with the reason given in it. */
export const EXPORT_EXCLUSIONS = {
  secrets:
    'Secret values, tokens, password hashes, second-factor seeds, private keys, registry ' +
    'passwords, and the credentials and keys of backup targets are never exported: secrets are ' +
    'write-only. Their names, hosts and versions are.',
  images:
    'Built images stay on the servers that run them and can be built again from their commits.',
  volumes:
    'The files of volumes stay on the servers that hold them, which belong to the organization: ' +
    'the export names each volume, its server and its name in Docker there.',
  logs: 'Application logs are read through their routes while they are kept (30 days).',
  metrics: 'Metrics are read through their routes while they are kept (30 days).',
  legalTexts:
    'The texts of the terms and of the DPA are not copied: the export names each version ' +
    'accepted, and each version stays published at its own address.',
} as const;

/** What one purge did, as the purge function answers. */
export type PurgeOutcome =
  | { readonly purged: true }
  | {
      readonly purged: false;
      /**
       * Why it waits: an organization it alone owns, or one being deleted that it alone owns; for
       * an organization, a server still enrolled, or a step outside PostgreSQL not completed; for
       * both, no backup that began after the request has succeeded yet.
       */
      readonly reason:
        | 'account_sole_owner'
        | 'organization_deleting'
        | 'organization_has_servers'
        | 'organization_external_pending'
        | 'awaiting_backup';
      readonly organizations: readonly string[];
    };

const WAIT_REASONS: ReadonlySet<string> = new Set([
  'account_sole_owner',
  'organization_deleting',
  'organization_has_servers',
  'organization_external_pending',
  'awaiting_backup',
]);

/** The purge function's answer, or undefined when it is not one it gives. */
export function purgeOutcome(value: unknown): PurgeOutcome | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record['purged'] === true) return { purged: true };
  const reason = record['reason'];
  const organizations = record['organizations'] ?? [];
  if (
    record['purged'] !== false ||
    typeof reason !== 'string' ||
    !WAIT_REASONS.has(reason) ||
    !Array.isArray(organizations) ||
    !organizations.every((id) => typeof id === 'string')
  )
    return undefined;
  return {
    purged: false,
    reason: reason as Exclude<PurgeOutcome, { purged: true }>['reason'],
    organizations,
  };
}
