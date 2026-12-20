import { type BackupSchedule, storedReason } from './backup-schedule';
import { BACKUP_RETENTIONS, type BackupRetention } from './backup-target';

/** What the backups of a database or of a volume come to (ADR 0038, section 6). */
export interface BackupStanding {
  /** When its last backup that succeeded ended; null when none ever did. */
  readonly lastSucceededAt: Date | null;
  /** Its server may be copying it. */
  readonly underway: boolean;
  readonly schedule:
    | (Pick<BackupSchedule, 'cron' | 'keep' | 'setAt' | 'skippedAt' | 'skipReason'> & {
        /** Of the default target: who removes the old ones. Null without one. */
        readonly retention: BackupRetention | null;
      })
    | null;
}

/** The columns it is read from. */
export interface BackupsRow extends Pick<BackupStanding, 'lastSucceededAt' | 'underway'> {
  readonly id: string;
  readonly cron: string | null;
  readonly keep: number | null;
  readonly setAt: Date | null;
  readonly skippedAt: Date | null;
  readonly skipReason: string | null;
  readonly retention: string | null;
}
export function backupsOf({ lastSucceededAt, underway, ...row }: BackupsRow): BackupStanding {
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
