import { ConflictError, DomainError, InvalidInputError } from '@shipkeep/domain';
import { CronExpressionParser } from 'cron-parser';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How many successful backups of a schedule are kept; as `volumes[].backup.keep` in shipkeep.yml. */
export const SCHEDULE_KEEP = { min: 1, max: 365, default: 14 } as const;
/** Two backups of one database or volume are at least this far apart: each one reads all of it. */
export const MIN_INTERVAL_MS = 15 * MINUTE;
/** How many minutes a run waits for what its database or application is at: a restart, a release. */
export const SCHEDULE_PATIENCE = 30;
/** A schedule whose next time is further away than this would pass for a backup that never runs. */
const MAX_WAIT_MS = 366 * DAY;
const MAX_LENGTH = 128;

const VALUE = '(?:[0-9]{1,2}|[A-Z]{3})';
const ITEM = `(?:\\*|${VALUE}(?:-${VALUE})?)(?:/[0-9]{1,2})?`;
/** The five usual fields, and none of the extensions parsers add: seconds, `L`, `#`, `H`, `@daily`. */
const CRON = new RegExp(`^${ITEM}(?:,${ITEM})*(?: ${ITEM}(?:,${ITEM})*){4}$`);

/** When a database or a volume is backed up, in UTC, and how many of those backups are kept. */
export interface BackupSchedule {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  /** One of the two. A volume's schedule comes from its application's configuration. */
  readonly databaseId: string | null;
  readonly volumeId: string | null;
  readonly cron: string;
  readonly keep: number;
  /** What uses the volume is frozen while it is read. */
  readonly pause: boolean;
  /**
   * Since when one of its good backups goes into a scratch database every week, to see that it comes
   * back. Null while none does, and always for a volume.
   */
  readonly restoreTestsSince: Date | null;
  /** When its last due time was dealt with, by a backup or by skipping it. */
  readonly lastRunAt: Date | null;
  /** Why its last run was skipped; both null once one is not. */
  readonly skippedAt: Date | null;
  readonly skipReason: SkipReason | null;
  readonly createdAt: Date;
  readonly setAt: Date;
}

/** The next time a schedule is due, strictly after `from`, in UTC whatever this machine's zone. */
export function nextDue(cron: string, from: Date): Date {
  return CronExpressionParser.parse(cron, { tz: 'UTC', currentDate: from }).next().toDate();
}

/** A schedule as it is stored: five fields that come round, neither too often nor almost never. */
export function backupCron(input: string, now: Date): string {
  const invalid = (message: string) => new InvalidInputError('invalid_backup_schedule', message);
  const cron = input.trim().replace(/ +/g, ' ').toUpperCase();
  const malformed = invalid(
    'Give the time as five fields in UTC: minute, hour, day of the month, month and day of the week, such as 0 3 * * * for every day at 03:00.',
  );
  if (cron.length > MAX_LENGTH || !CRON.test(cron)) throw malformed;
  let times: readonly number[];
  try {
    times = sample(cron, now);
  } catch {
    // A value out of its range, or a day that no month has.
    throw malformed;
  }
  const [first = Infinity] = times;
  if (first - +now > MAX_WAIT_MS)
    throw invalid('This schedule is not due within a year: choose one that comes round sooner.');
  if (times.some((time, index) => time - (times[index - 1] ?? 0) < MIN_INTERVAL_MS))
    throw invalid('A backup is made at most every 15 minutes: leave more time between two.');
  return cron;
}

/**
 * The times it is due in the day that follows the first one, which show how close two can be. No
 * further: a schedule for rare days costs a search of years for each.
 */
function sample(cron: string, now: Date): number[] {
  const due = CronExpressionParser.parse(cron, { tz: 'UTC', currentDate: now });
  const times = [due.next().getTime()];
  const [first = 0] = times;
  if (first - +now > MAX_WAIT_MS) return times;
  for (let time = due.next().getTime(); time - first <= DAY; time = due.next().getTime()) {
    times.push(time);
    if (time - (times.at(-2) ?? 0) < MIN_INTERVAL_MS) break;
  }
  return times;
}

export function backupKeep(keep: number | undefined): number {
  const value = keep ?? SCHEDULE_KEEP.default;
  if (!Number.isInteger(value) || value < SCHEDULE_KEEP.min || value > SCHEDULE_KEEP.max)
    throw new InvalidInputError(
      'invalid_backup_keep',
      `The number of backups to keep goes from ${String(SCHEDULE_KEEP.min)} to ${String(SCHEDULE_KEEP.max)}.`,
    );
  return value;
}

/**
 * Two times a schedule is due are never this close, so a run that comes sooner after the last one
 * is the same one again: what was missed while the control plane was away, and what is due now.
 * Read in both directions: a clock set back leaves the last run in the future, and a schedule must
 * not wait for that time to come round.
 */
export function ranJustNow({ lastRunAt }: Pick<BackupSchedule, 'lastRunAt'>, now: Date): boolean {
  return lastRunAt !== null && Math.abs(+now - +lastRunAt) < (MIN_INTERVAL_MS * 2) / 3;
}

/**
 * A schedule decides which backups are kept, so changing or removing it takes the permission that
 * removes one. Otherwise whoever may deploy, or holds such a token, could empty a database and then
 * have retention remove its good backups. Setting the first one takes away nothing.
 */
export class BackupScheduleProtectedError extends DomainError {
  readonly kind = 'forbidden' as const;
  readonly code = 'backup_schedule_protected';

  constructor() {
    super(
      'This database already has a backup schedule, which decides the backups that are kept. Only an administrator of the environment, of its project or of the organization can change or remove it.',
    );
  }
}

/** Why a run of a schedule makes no backup, by the code a person would be refused with. */
const SKIPPED = {
  backup_running: 'The previous backup was still under way.',
  database_not_running: 'The database was not running.',
  database_restoring: 'A restore in place of the database was under way.',
  database_server_removed: 'The server that holds the data of this database was removed.',
  volume_not_ready: 'The volume was not on its server yet, or was being deleted.',
  volume_server_removed: 'The server that holds this volume was removed.',
  application_deploying: 'A deployment of the application was under way.',
  backup_target_missing: 'The organization has no backup target.',
} as const;
export type SkipReason = keyof typeof SKIPPED;
export const SKIP_REASONS = Object.keys(SKIPPED) as SkipReason[];
export function skipText(reason: SkipReason): string {
  return SKIPPED[reason];
}
/** The refusal as a reason, or undefined for anything else, which is no reason to skip. */
export function skipReason(error: unknown): SkipReason | undefined {
  return error instanceof ConflictError ? storedReason(error.code) : undefined;
}
export function storedReason(code: string | null): SkipReason | undefined {
  return SKIP_REASONS.find((reason) => reason === code);
}

/**
 * Whether the configuration of a volume may change its schedule in place. One that keeps fewer
 * backups, or makes them at other times, would have the good ones of before removed sooner, and
 * whoever may deploy writes the configuration. The schedule is then replaced by a new one, which
 * counts its own backups alone: those of before stay until someone who may delete the volume
 * removes them.
 */
export function keepsSchedule(
  current: Pick<BackupSchedule, 'cron' | 'keep'>,
  next: Pick<BackupSchedule, 'cron' | 'keep'>,
): boolean {
  return next.cron === current.cron && next.keep >= current.keep;
}

/**
 * How a database's backups stand, for a page to show without a calculation: `late` once two due
 * times passed since the last good one, or since the schedule was set when there is none.
 */
export const BACKUP_LEVELS = ['never', 'current', 'late', 'unscheduled'] as const;
export type BackupLevel = (typeof BACKUP_LEVELS)[number];

export function backupLevel(
  lastSucceededAt: Date | null,
  schedule: Pick<BackupSchedule, 'cron' | 'setAt'> | null,
  now: Date,
): BackupLevel {
  if (!schedule) return lastSucceededAt ? 'unscheduled' : 'never';
  const since = lastSucceededAt ?? schedule.setAt;
  // One that ended tomorrow was dated by a clock since corrected: its age is not known.
  if (+since > +now + MIN_INTERVAL_MS) return 'late';
  const second = nextDue(schedule.cron, nextDue(schedule.cron, since));
  if (second <= now) return 'late';
  return lastSucceededAt ? 'current' : 'never';
}
