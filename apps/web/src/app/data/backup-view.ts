import { AMBER, BLUE, GREEN, GREY, RED, type Status } from '../dashboard/format';
import { type Text } from '../delivery/deployment-view';

import { type Backup, type Database } from './database-api';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** The days the bars show, today included. */
const DAYS = 14;
/** The least a good backup shows of its bar, in %: a small one is not an absent one. */
const LEAST = 6;

/** How long ago something happened, in the one unit a person reads. */
export function ago(at: string, now = Date.now()): Text {
  const elapsed = Math.max(0, now - Date.parse(at));
  if (elapsed < MINUTE) return { t: 'just now' };
  if (elapsed < HOUR) return { t: '{n} min ago', values: { n: Math.floor(elapsed / MINUTE) } };
  if (elapsed < 2 * DAY) return { t: '{n} h ago', values: { n: Math.floor(elapsed / HOUR) } };
  return { t: '{n} d ago', values: { n: Math.floor(elapsed / DAY) } };
}

/** The color of each level the control plane gives (ADR 0038, section 6); the others have none. */
export const LEVELS: ReadonlyMap<string, string> = new Map([
  ['current', GREEN],
  ['late', RED],
]);

/** The age of a database's last good backup, in the color of its level. */
export function lastBackup(
  { level, lastSucceededAt }: { readonly level: string; readonly lastSucceededAt: string | null },
  now = Date.now(),
): Text & { readonly color?: string; readonly dim?: boolean } {
  if (lastSucceededAt === null) {
    const color = level === 'late' ? RED : undefined;
    return { t: 'not backed up', ...(color ? { color } : { dim: true }) };
  }
  const color = LEVELS.get(level);
  return { ...ago(lastSucceededAt, now), ...(color ? { color } : {}) };
}

/** Why a backup failed, by the API's code (SPEC 10). */
export const FAILURES: ReadonlyMap<string, string> = new Map([
  ['dump_failed', 'The copy of the database failed. Its logs may say why.'],
  [
    'dump_view_broken',
    "A view refers to something that no longer exists, so nothing was copied. In the database, SHOW TABLE STATUS WHERE Engine IS NULL AND Comment <> 'VIEW' names it: repair it or delete it, then back it up again.",
  ],
  [
    'dump_collection_renamed',
    'A collection was renamed during the backup, as an aggregation that ends with $out does, and the backup could not go on.',
  ],
  [
    'dump_outlived_changes',
    'The backup lasted longer than the database keeps its latest changes, so it could not end at one instant. Back it up when less is written to it, or use a database with a larger disk.',
  ],
  ['database_not_ready', 'The database did not accept connections.'],
  ['database_missing', 'The database does not exist in its container.'],
  ['database_stopped', 'The database no longer runs: start it, then back it up.'],
  ['copy_running', 'Its server still runs another backup or a restore of it.'],
  ['copy_interrupted', 'The agent of its server stopped during the backup.'],
  [
    'storage_refused',
    'The storage refused the backup: check the credentials and the permissions of the backup storage.',
  ],
  ['storage_full', 'There is no space left in the bucket.'],
  ['storage_unreachable', 'The storage did not answer.'],
  ['storage_untrusted', 'The certificate of the storage is not trusted.'],
  [
    'storage_address_refused',
    'The storage is not at an address that may be reached. One on a private network needs a setting of the control plane and one of the server.',
  ],
  ['transfer_unsigned', 'The server could not ask the control plane where to write the backup.'],
  ['transfer_refused', 'The server refused the addresses it was given to write the backup.'],
  ['archive_too_large', 'The backup is larger than the 625 GiB that one upload holds.'],
  ['archive_mismatch', 'The bucket does not hold what the server sent.'],
  ['target_removed', 'The backup storage was removed.'],
  ['server_unreachable', 'The server stopped answering.'],
  [
    'agent_outdated',
    'The agent of its server is too old for this backup. Upgrade it on the Servers page, then try again.',
  ],
  [
    'volume_missing',
    'The server no longer has this volume: its disk was replaced, or the volume was removed there.',
  ],
  ['volume_removed', 'The volume was deleted, or its server was removed.'],
  [
    'volume_changed',
    'Files were removed or cut short while they were read. Pause the app during the backup, or back it up when it is quieter.',
  ],
  [
    'volume_unsupported',
    'The volume holds something that no backup keeps, such as a device: remove it, then try again.',
  ],
  ['pause_failed', 'The server could not pause the app.'],
  [
    'pause_too_long',
    'The volume takes longer to read than the 15 minutes an app may stay paused: back it up without the pause.',
  ],
  ['application_deploying', 'A deployment of the app was under way.'],
  ['backup_failed', 'The backup failed.'],
]);

/** Why a due time of the schedule made no backup, by the API's code. */
export const SKIPPED: ReadonlyMap<string, string> = new Map([
  ['backup_running', 'The previous backup was still under way.'],
  ['database_not_running', 'The database was not running.'],
  ['database_server_removed', 'The server that holds the data of this database was removed.'],
  ['backup_target_missing', 'The organization has no backup storage.'],
  ['database_restoring', 'A restore of this database was under way.'],
  ['volume_not_ready', 'The volume was not on its server yet, or was being deleted.'],
  ['volume_server_removed', 'The server that holds this volume was removed.'],
  ['application_deploying', 'A deployment of the app was under way.'],
]);

export interface BackupStateView extends Status {
  readonly underway: boolean;
  /** It can still be given up. */
  readonly cancel: boolean;
  /** Why its last attempt failed, as source text; null once that no longer matters. */
  readonly why: string | null;
}

const STATES: ReadonlyMap<string, Omit<BackupStateView, 'why'>> = new Map([
  ['starting', { label: 'starting', color: BLUE, underway: true, cancel: true }],
  ['copying', { label: 'copying', color: BLUE, underway: true, cancel: true }],
  ['completing', { label: 'finishing', color: BLUE, underway: true, cancel: false }],
  ['waiting', { label: 'tries again', color: AMBER, underway: true, cancel: true }],
  ['cancelling', { label: 'being cancelled', color: GREY, underway: true, cancel: false }],
  ['succeeded', { label: 'stored, encrypted', color: GREEN, underway: false, cancel: false }],
  ['failed', { label: 'failed', color: RED, underway: false, cancel: false }],
  ['cancelled', { label: 'given up', color: GREY, underway: false, cancel: false }],
]);

export function backupState({
  state,
  failure,
}: {
  readonly state: string;
  readonly failure: { readonly reason: string } | null;
}): BackupStateView {
  const known = STATES.get(state) ?? { label: state, color: GREY, underway: false, cancel: false };
  const why =
    failure && state !== 'succeeded' && state !== 'cancelled'
      ? (FAILURES.get(failure.reason) ?? FAILURES.get('backup_failed') ?? null)
      : null;
  return { ...known, why };
}

export interface DayBar {
  /** The day of the month, in the viewer's time zone. */
  readonly day: number;
  /** `last` is the day of the last good backup; `failed` a day with failures alone. */
  readonly kind: 'good' | 'last' | 'failed' | 'none';
  /** In % of the largest. */
  readonly height: number;
  readonly sizeBytes: number | null;
}

/** One bar a day for the last 14, as high as the largest good backup of that day. */
export function backupBars(
  backups: readonly Pick<Backup, 'state' | 'createdAt' | 'sizeBytes'>[],
  now = Date.now(),
): readonly DayBar[] {
  const dayOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const today = dayOf(new Date(now));
  const days = Array.from({ length: DAYS }, (_, index) => {
    const day = new Date(today);
    // By the calendar, not by 24 hours: a day of a clock change has 23 or 25.
    day.setDate(today.getDate() - (DAYS - 1 - index));
    const of = backups.filter(({ createdAt }) => +dayOf(new Date(createdAt)) === +day);
    const good = of.filter(({ state }) => state === 'succeeded');
    return {
      day: day.getDate(),
      failed: of.some(({ state }) => state === 'failed'),
      sizeBytes: good.length ? Math.max(...good.map(({ sizeBytes }) => sizeBytes ?? 0)) : null,
    };
  });
  const largest = Math.max(1, ...days.map(({ sizeBytes }) => sizeBytes ?? 0));
  const last = days.map(({ sizeBytes }) => sizeBytes !== null).lastIndexOf(true);
  return days.map(({ day, failed, sizeBytes }, index) => ({
    day,
    sizeBytes,
    kind: sizeBytes !== null ? (index === last ? 'last' : 'good') : failed ? 'failed' : 'none',
    height: sizeBytes === null ? 0 : Math.max(LEAST, Math.round((sizeBytes / largest) * 100)),
  }));
}

/** When a database is backed up, as a person chooses it. Every time is in UTC. */
export type Plan =
  | { readonly every: 'hour' | 'day'; readonly time: string }
  | { readonly every: 'week'; readonly day: number; readonly time: string }
  | { readonly every: 'other'; readonly cron: string };

/** Source texts by day of the week, Sunday first, as cron counts them. */
export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;
const two = (n: number): string => String(n).padStart(2, '0');

export function cronOf(plan: Plan): string {
  if (plan.every === 'other') return plan.cron.trim();
  const [hour, minute] = plan.time.split(':').map(Number);
  const time = `${String(minute)} ${plan.every === 'hour' ? '*' : String(hour)}`;
  return `${time} * * ${plan.every === 'week' ? String(plan.day) : '*'}`;
}

/** A schedule as the form shows it; one the form has no choice for stays as it is written. */
export function planOf(cron: string): Plan {
  const other: Plan = { every: 'other', cron };
  const found = /^(\d{1,2}) (\d{1,2}|\*) \* \* (\*|\d|[A-Z]{3})$/.exec(cron);
  if (!found) return other;
  const [, minutes = '', hours = '', on = ''] = found;
  const [minute, hour] = [Number(minutes), hours === '*' ? 0 : Number(hours)];
  if (minute > 59 || hour > 23) return other;
  const time = `${two(hour)}:${two(minute)}`;
  if (on === '*') return { every: hours === '*' ? 'hour' : 'day', time };
  if (hours === '*') return other;
  const day = /\d/.test(on)
    ? Number(on) % 7
    : WEEKDAYS.findIndex((name) => name.slice(0, 3).toUpperCase() === on);
  return day < 0 || Number(on) > 7 ? other : { every: 'week', day, time };
}

/** A schedule in words, with UTC named. */
export function planText(cron: string): Text {
  const plan = planOf(cron);
  switch (plan.every) {
    case 'hour':
      return {
        t: 'every hour, {minute} minutes past',
        values: { minute: Number(plan.time.slice(3)) },
      };
    case 'day':
      return { t: 'every day at {time} UTC', values: { time: plan.time } };
    case 'week':
      return {
        t: `every ${WEEKDAYS[plan.day] ?? ''} at {time} UTC`,
        values: { time: plan.time },
      };
    case 'other':
      return { t: '{cron} (UTC)', values: { cron } };
  }
}

/** Whether a backup is the only good one of a list: what deleting it would leave without any. */
export const isLastGood = (
  backup: Pick<Backup, 'id' | 'state'>,
  backups: readonly Pick<Backup, 'id' | 'state'>[],
): boolean =>
  backup.state === 'succeeded' &&
  !backups.some(({ id, state }) => state === 'succeeded' && id !== backup.id);

/** How the backups of several databases and volumes stand together, for the Overview. */
export function backupSummary(
  backups: readonly Pick<Database['backup'], 'level' | 'lastSucceededAt' | 'schedule'>[],
): {
  readonly good: number;
  readonly late: number;
  /** Nothing will back these up. */
  readonly unplanned: number;
  /** Their first backup is planned and has not come yet. */
  readonly awaited: number;
  readonly latest: string | null;
} {
  const of = (level: string) => backups.filter((backup) => backup.level === level).length;
  const latest = backups.reduce<string | null>(
    (known, { lastSucceededAt: at }) =>
      at !== null && (known === null || Date.parse(at) > Date.parse(known)) ? at : known,
    null,
  );
  return {
    good: of('current'),
    late: of('late'),
    unplanned: backups.filter(({ schedule }) => schedule === null).length,
    awaited: backups.filter(({ level, schedule }) => level === 'never' && schedule !== null).length,
    latest,
  };
}

/** The most one answer lists (SPEC 10): past it, the number is not the whole of them. */
const LISTED = 100;

/** How many good backups stay in the bucket once what they copy is gone; null without any. */
export function keptText(backups: readonly Pick<Backup, 'state' | 'destination'>[]): Text | null {
  const good = backups.filter(({ state }) => state === 'succeeded');
  if (!good.length) return null;
  const values = { n: good.length, bucket: good[0].destination.bucket };
  if (backups.length >= LISTED)
    return { t: 'At least {n} good backups stay in the bucket {bucket}.', values };
  return good.length === 1
    ? { t: '{n} good backup stays in the bucket {bucket}.', values }
    : { t: '{n} good backups stay in the bucket {bucket}.', values };
}

/** Where backups go: the bucket with the folder they share, and the host of the storage. */
export function placeOf({
  endpoint,
  bucket,
  objectKey,
}: Pick<Backup['destination'], 'endpoint' | 'bucket' | 'objectKey'>): {
  readonly bucket: string;
  readonly host: string;
} {
  // `<prefix>databases/<database>/<backup>` (SPEC 10): what comes before is the storage's prefix.
  const prefix = objectKey.split('/').slice(0, -3);
  return {
    bucket: `s3://${[bucket, ...prefix].join('/')}`,
    host: endpoint.replace(/^https:\/\//, ''),
  };
}
