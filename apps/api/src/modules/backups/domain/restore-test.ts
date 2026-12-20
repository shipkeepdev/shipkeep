import type { PlacementRejection } from '@shipkeep/domain';

import type { StepOutcome } from '../../deployments/domain/pipeline';
import type { ActionReason } from '../../fleet/domain/agent-action';

import type { DatabaseBackup } from './backup';
import { type BackupSchedule, nextDue } from './backup-schedule';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GiB = 2 ** 30;

/**
 * A restore test (ADR 0038, section 7): the good backup a schedule just made goes into a scratch
 * database on the server of the one it comes from, and its tables are counted. `skipped`: it did not
 * run, or not to the end, and says nothing of the backup.
 */
export const RESTORE_TEST_STATES = ['running', 'passed', 'failed', 'skipped'] as const;
export type RestoreTestState = (typeof RESTORE_TEST_STATES)[number];

/** Why one failed: as it is now, this backup would not come back, or not whole. */
const FAILED = {
  tables_differ: 'The restored data does not have as many tables, or keys, as the backup recorded.',
  not_counted: 'The restored database did not answer when what it holds was counted.',
  restore_failed: 'The engine refused what the backup holds.',
  restore_denied: "The backup holds what only the engine's administrator may create.",
  archive_missing: 'The archive is not in the bucket any more.',
  archive_replaced: "The archive in the bucket is not this backup's.",
  archive_damaged: 'The archive is cut short, or was changed.',
  storage_refused:
    'The storage refused to give the backup back: check the credentials and the permissions of the backup target.',
  storage_unreachable: 'The storage did not answer.',
  storage_untrusted: 'The certificate of the storage is not trusted.',
  storage_address_refused:
    'The storage is not at an address that may be reached. One on a private network needs a setting of the control plane and one of the server.',
} as const;
/** Why one did not run, or not to the end. */
const SKIPPED = {
  no_cpu: 'The server had no processor left for a second database beside what it runs.',
  no_memory: 'The server had no memory left for a second database beside what it runs.',
  no_disk: 'The server had no disk space left for the restored data beside what it holds.',
  server_unavailable: 'The server took nothing new when the test was due.',
  server_unreachable: 'The server stopped answering during the test.',
  server_removed: 'The server was removed during the test.',
  agent_outdated:
    "The server's agent is too old for restore tests. Upgrade it on the Servers page.",
  image_not_pulled: "The server did not pull the engine's image.",
  engine_not_started: 'The scratch database did not accept connections.',
  interrupted: "The server's agent stopped during the test.",
  out_of_memory:
    'The scratch database ran out of memory: a test gives it 1 GiB at most, or all that the database had where its data is in memory. The backup may well come back into a database with more.',
  not_run: 'The test could not be run on the server.',
} as const;
const TEXTS = { ...FAILED, ...SKIPPED };
export type RestoreTestReason = keyof typeof TEXTS;
export const RESTORE_TEST_REASONS = Object.keys(TEXTS) as RestoreTestReason[];
export function testReasonText(reason: RestoreTestReason): string {
  return TEXTS[reason];
}
/** What an ended test says, by why it ended so. */
function stateOf(reason: RestoreTestReason | null): Exclude<RestoreTestState, 'running'> {
  if (reason === null) return 'passed';
  return reason in FAILED ? 'failed' : 'skipped';
}

export interface RestoreTest {
  /** A backup is tested once at most. */
  readonly backupId: string;
  readonly organizationId: string;
  /** Null once the database is deleted. */
  readonly databaseId: string | null;
  readonly nodeId: string;
  /** What it makes on that server. */
  readonly container: string;
  readonly volume: string;
  /** The room it keeps there. */
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  readonly state: RestoreTestState;
  readonly reason: RestoreTestReason | null;
  /** The tables recorded with the backup, and those of the restored data; null when not counted. */
  readonly expectedTables: number | null;
  readonly foundTables: number | null;
  /** The action of its server that reads the archive, once it is asked. */
  readonly actionId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly endedAt: Date | null;
  /** Since when nothing of it is left on the server. */
  readonly clearedAt: Date | null;
}
/** A stored reason; null for none, and for one this release does not know. */
export function storedTestReason(code: string | null): RestoreTestReason | null {
  return RESTORE_TEST_REASONS.find((reason) => reason === code) ?? null;
}

/**
 * A week between two, less an hour: a backup may wait half an hour for its database, and that must
 * not push the next test to the eighth day, nor to the ninth.
 */
const EVERY_MS = 7 * 24 * HOUR - HOUR;
/** The last test of a database, and when the backup it was made with was asked. */
export type LastTest = Pick<RestoreTest, 'actionId' | 'endedAt'> & { readonly backupAt: Date };

/**
 * Whether a backup asked at `at` is tested. A test that asked for no archive cost nothing and taught
 * nothing: the next good backup is tested instead. Read in both directions, as `ranJustNow`.
 */
export function testDue(last: LastTest | null, at: Date): boolean {
  if (!last || (last.endedAt && !last.actionId)) return true;
  return Math.abs(+at - +last.backupAt) >= EVERY_MS;
}

/** A schedule as its restore tests follow it. */
type TestedSchedule = Pick<BackupSchedule, 'cron' | 'restoreTestsSince'>;

/** When the backup that is tested next is due; null when none is. */
export function nextTestDue(
  { cron, restoreTestsSince }: TestedSchedule,
  last: LastTest | null,
  now: Date,
): Date | null {
  if (!restoreTestsSince) return null;
  return nextDue(cron, last && !testDue(last, now) ? aWeekAfter(last.backupAt) : now);
}
const aWeekAfter = (from: Date) => new Date(+from + EVERY_MS);

/** What the tests of a database came to, beside the last one. */
export interface TestedSoFar {
  /** When the last one that passed ended. */
  readonly lastPassedAt: Date | null;
  /** The last one that said something of a backup said that it would not come back. */
  readonly failing: boolean;
}

/**
 * How a database's restore tests stand, for a page to show without a calculation. `failed`: the last
 * one that ran to its end failed. `late`: two were due since the last one that passed, or since they
 * were asked for, and none passed. `pending`: none passed lately, and the first ones are not late.
 */
export const RESTORE_TEST_LEVELS = ['off', 'pending', 'current', 'late', 'failed'] as const;
export type RestoreTestLevel = (typeof RESTORE_TEST_LEVELS)[number];

export function restoreTestLevel(
  schedule: TestedSchedule | null,
  { lastPassedAt, failing }: TestedSoFar,
  now: Date,
): RestoreTestLevel {
  if (!schedule?.restoreTestsSince) return 'off';
  if (failing) return 'failed';
  const { cron, restoreTestsSince } = schedule;
  /** Whether another one was due after `first`, a week later. */
  const twice = (first: Date) => nextDue(cron, aWeekAfter(first)) <= now;
  // One that ended tomorrow was dated by a clock since corrected: its age is not known.
  if (
    lastPassedAt &&
    +lastPassedAt <= +now + HOUR &&
    !twice(nextDue(cron, aWeekAfter(lastPassedAt)))
  )
    return 'current';
  return twice(nextDue(cron, restoreTestsSince)) ? 'late' : 'pending';
}

/**
 * The room of a scratch database, which serves nobody: never more than one processor and 1 GiB, so
 * that it takes little from what runs there, but for an engine that needs more to start; and the disk
 * that the data takes now, with 1 GiB for what the engine writes while it is filled, or what it needs to
 * restore. All the disk the database was given, before its server measured it.
 */
export function scratchSize(
  {
    cpuMillis,
    memoryBytes,
    diskBytes,
  }: Pick<DatabaseBackup, 'cpuMillis' | 'memoryBytes' | 'diskBytes'>,
  usedBytes: number | null,
  least: { readonly memoryBytes: number; readonly diskBytes: number },
): Pick<RestoreTest, 'cpuMillis' | 'memoryBytes' | 'diskBytes'> {
  return {
    cpuMillis: Math.min(cpuMillis, 1000),
    memoryBytes: Math.max(Math.min(memoryBytes, GiB), least.memoryBytes),
    diskBytes:
      usedBytes === null
        ? diskBytes
        : Math.max(Math.min(diskBytes, usedBytes + GiB), least.diskBytes),
  };
}

/** Why the server has no room, in this module's words. */
export function noRoom(rejection: PlacementRejection): RestoreTestReason {
  switch (rejection) {
    case 'cpu':
      return 'no_cpu';
    case 'memory':
      return 'no_memory';
    case 'disk':
    case 'volume_over_size':
      return 'no_disk';
    default:
      return 'server_unavailable';
  }
}

/** In the names of nothing else: `untrackedContainers` and `dockerVolumeName` have their own. */
export function scratchName(backupId: string): string {
  return `sk-test-${backupId.slice(-12)}`;
}

/** What a test asks of its server, in this order. */
export const TEST_STEPS = [
  // Removes a scratch volume that is not there yet: an agent that knows none refuses, and nothing
  // is made that it could not remove.
  'probe',
  'pull',
  'volume',
  'create',
  'start',
  'configure',
  'restore',
] as const;
export type TestStep = (typeof TEST_STEPS)[number];
/** Then what leaves nothing of it there, whatever the test came to. */
export const CLEARING_STEPS = ['stop', 'remove', 'erase'] as const;
export type ClearingStep = (typeof CLEARING_STEPS)[number];

/** The keys of a test's actions: one that ends wakes the test. */
export function testKey(backupId: string): string {
  return `rt:${backupId}:`;
}

/** How long an engine that starts has to accept connections, and between two questions. */
const READY_MS = 10 * MINUTE;
const AGAIN_MS = 15_000;
/** How long a server that went away may still come back before its test is given up. */
const SERVER_PATIENCE_MS = HOUR;

export interface TestContext {
  readonly test: Pick<RestoreTest, 'createdAt' | 'expectedTables'>;
  /** When its server was last heard of; undefined once it was removed. */
  readonly server: { readonly seenAt: Date | null } | undefined;
  /** What its steps answered, by key. */
  readonly steps: ReadonlyMap<string, StepOutcome>;
}
export type TestDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: TestStep; readonly key: string }
  | {
      readonly kind: 'end';
      readonly state: Exclude<RestoreTestState, 'running'>;
      readonly reason: RestoreTestReason | null;
      readonly foundTables: number | null;
      /** Something of it may be on the server. */
      readonly left: boolean;
    };

/** What a test does next, as a pure function of what was observed: it goes on after any restart. */
export function planTest({ test, server, steps }: TestContext, now: Date): TestDecision {
  const since = (from: Date | null | undefined) => now.getTime() - (from?.getTime() ?? 0);
  let left = false;
  const end = (reason: RestoreTestReason | null, foundTables: number | null = null) => ({
    kind: 'end' as const,
    state: stateOf(reason),
    reason,
    foundTables,
    left,
  });
  if (!server) return end('server_removed');
  let found: number | undefined;
  for (const step of TEST_STEPS) {
    const { key, outcome, next } = lastRound(steps, step);
    if (!outcome) return { kind: 'ask', step, key };
    left ||= step === 'volume';
    if (!ENDED.has(outcome.state)) {
      const heard = Math.min(since(server.seenAt), since(test.createdAt));
      return heard >= SERVER_PATIENCE_MS ? end('server_unreachable') : { kind: 'wait' };
    }
    if (outcome.state === 'succeeded') {
      found = outcome.tables;
      continue;
    }
    if (outcome.reason === 'database_not_ready' && since(steps.get('start')?.endedAt) < READY_MS)
      return since(outcome.endedAt) < AGAIN_MS
        ? { kind: 'wait' }
        : { kind: 'ask', step, key: next };
    return end(reasonOf(step, outcome));
  }
  const { expectedTables } = test;
  // Without a number to compare, the engine still took all of an archive that is the backup's.
  if (expectedTables === null) return end(null, found ?? null);
  if (found === undefined) return end('not_counted');
  return end(found === expectedTables ? null : 'tables_differ', found);
}

export type ClearingDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: ClearingStep; readonly key: string }
  /** Nothing of the test is left there. */
  | { readonly kind: 'cleared' }
  /** Its server is away, or refused it: asked again once it is back, or then. */
  | { readonly kind: 'later'; readonly seconds: number };

/** Between two tries on a server that refuses: from five minutes, doubling up to a day. */
const REFUSED_MS = { first: 5 * MINUTE, most: 24 * HOUR } as const;

/** Removes what a test made, as many times as it takes. */
export function planClearing(
  steps: ReadonlyMap<string, StepOutcome>,
  reachable: boolean,
  now: Date,
): ClearingDecision {
  for (const step of CLEARING_STEPS) {
    const { key, outcome, next, round } = lastRound(steps, step);
    if (outcome?.state === 'succeeded') continue;
    // A volume of that name which is no scratch volume is none of a test: it stays.
    if (step === 'erase' && outcome?.reason === 'scratch_refused') continue;
    if (outcome && !ENDED.has(outcome.state)) return { kind: 'wait' };
    if (!reachable) return { kind: 'later', seconds: HOUR / 1000 };
    if (!outcome) return { kind: 'ask', step, key };
    const pause = Math.min(REFUSED_MS.first * 2 ** Math.min(round - 1, 12), REFUSED_MS.most);
    const waited = now.getTime() - (outcome.endedAt?.getTime() ?? 0);
    if (waited < pause) return { kind: 'later', seconds: Math.ceil((pause - waited) / 1000) };
    return { kind: 'ask', step, key: next };
  }
  return { kind: 'cleared' };
}

const ENDED: ReadonlySet<StepOutcome['state']> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'compensated',
  'expired',
]);

/** The last round of a step, asked or not: `step`, then `step:r2`, `step:r3`… */
function lastRound(steps: ReadonlyMap<string, StepOutcome>, step: string) {
  const named = (round: number) => (round === 1 ? step : `${step}:r${String(round)}`);
  let round = 1;
  while (steps.has(named(round + 1))) round++;
  return { key: named(round), outcome: steps.get(named(round)), next: named(round + 1), round };
}

/** What the server's answer says of the test. */
function reasonOf(step: TestStep, { state, reason }: StepOutcome): RestoreTestReason {
  if (state === 'expired' || state === 'cancelled') return 'server_unreachable';
  if (step === 'probe') return reason && TOO_OLD.has(reason) ? 'agent_outdated' : 'not_run';
  if (reason === 'disk_full' || reason === 'restore_no_room') return 'no_disk';
  if (reason === 'out_of_memory') return 'out_of_memory';
  if (step === 'pull') return 'image_not_pulled';
  if (reason === 'database_not_ready') return 'engine_not_started';
  if (reason === 'copy_interrupted' || reason === 'deadline_exceeded') return 'interrupted';
  const known = step === 'restore' ? storedTestReason(reason ?? null) : null;
  return known && stateOf(known) === 'failed' ? known : 'not_run';
}
const TOO_OLD: ReadonlySet<ActionReason> = new Set(['invalid_input', 'unsupported_action']);

/** A restore test as its table stores it: its state, its reason and its sizes, as written. */
export type StoredRestoreTest = Omit<
  RestoreTest,
  'state' | 'reason' | 'memoryBytes' | 'diskBytes' | 'expectedTables' | 'foundTables'
> & {
  readonly state: string;
  readonly reason: string | null;
  readonly memoryBytes: bigint | number;
  readonly diskBytes: bigint | number;
  readonly expectedTables: bigint | number | null;
  readonly foundTables: bigint | number | null;
  readonly ordinal?: unknown;
};

/** A stored restore test. A state the schema would refuse reads as skipped. */
export function storedRestoreTest({ ordinal: _order, ...row }: StoredRestoreTest): RestoreTest {
  return {
    ...row,
    // The column's CHECK holds the same list.
    state: RESTORE_TEST_STATES.find((state) => state === row.state) ?? 'skipped',
    reason: storedTestReason(row.reason),
    memoryBytes: Number(row.memoryBytes),
    diskBytes: Number(row.diskBytes),
    expectedTables: row.expectedTables === null ? null : Number(row.expectedTables),
    foundTables: row.foundTables === null ? null : Number(row.foundTables),
  };
}

/** The last test of a database, from its stored row and the time its backup was asked. */
export function lastTest({
  backup,
  ...row
}: StoredRestoreTest & { readonly backup: { readonly createdAt: Date } }): RestoreTest & LastTest {
  return { ...storedRestoreTest(row), backupAt: backup.createdAt };
}
