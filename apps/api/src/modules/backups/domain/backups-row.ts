import type { DatabaseBackups } from '../../data/application/ports';

import { storedReason } from './backup-schedule';
import { BACKUP_RETENTIONS } from './backup-target';

export interface BackupsRow extends Pick<DatabaseBackups, 'lastSucceededAt' | 'underway'> {
  readonly id: string;
  readonly cron: string | null;
  readonly keep: number | null;
  readonly setAt: Date | null;
  readonly skippedAt: Date | null;
  readonly skipReason: string | null;
  readonly retention: string | null;
}
export function backupsOf({ lastSucceededAt, underway, ...row }: BackupsRow): DatabaseBackups {
  const { cron, keep, setAt, skippedAt } = row;
  if (cron === null || keep === null || setAt === null)
    return { lastSucceededAt, underway, schedule: null };
  const skipReason = storedReason(row.skipReason) ?? null;
  const retention = BACKUP_RETENTIONS.find((known) => known === row.retention) ?? null;
  return {
    lastSucceededAt,
    underway,
    schedule: { cron, keep, setAt, skippedAt, skipReason, retention },
  };
}
