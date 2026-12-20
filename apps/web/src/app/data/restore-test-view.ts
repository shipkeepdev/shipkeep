import { AMBER, BLUE, GREEN, RED, shortDate, type Status } from '../dashboard/format';
import { type Text } from '../delivery/deployment-view';

import { ago, DAY } from './backup-view';
import { type AnyBackup, type Database } from './database-api';

type Tests = Database['backup']['restoreTests'];
export type RestoreTest = NonNullable<Tests['last']>;

/** Why a test did not pass, or did not run, by the API's code (SPEC 10). */
export const TEST_REASONS: ReadonlyMap<string, string> = new Map([
  ['tables_differ', 'The restored data does not have as many tables as the backup recorded.'],
  ['not_counted', 'The restored database did not answer when its tables were counted.'],
  ['restore_failed', 'The engine refused what the backup holds.'],
  ['restore_denied', "The backup holds what only the engine's administrator may create."],
  ['archive_missing', 'The archive is not in the bucket any more.'],
  ['archive_replaced', "The archive in the bucket is not this backup's."],
  ['archive_damaged', 'The archive is cut short, or was changed.'],
  [
    'storage_refused',
    'The storage refused to give the backup back: check the credentials and the permissions of the backup storage.',
  ],
  ['storage_unreachable', 'The storage did not answer.'],
  ['storage_untrusted', 'The certificate of the storage is not trusted.'],
  [
    'storage_address_refused',
    'The storage is not at an address that may be reached. One on a private network needs a setting of the control plane and one of the server.',
  ],
  ['no_cpu', 'The server had no processor left for a second database beside what it runs.'],
  ['no_memory', 'The server had no memory left for a second database beside what it runs.'],
  ['no_disk', 'The server had no disk space left for the restored data beside what it holds.'],
  ['server_unavailable', 'The server took nothing new when the test was due.'],
  ['server_unreachable', 'The server stopped answering during the test.'],
  ['server_removed', 'The server was removed during the test.'],
  [
    'agent_outdated',
    'The agent of its server is too old for restore tests. Upgrade it on the Servers page.',
  ],
  ['image_not_pulled', "The server did not pull the engine's image."],
  ['engine_not_started', 'The scratch database did not accept connections.'],
  ['interrupted', 'The agent of its server stopped during the test.'],
  [
    'out_of_memory',
    'The scratch database ran out of memory: a test gives it 1 GiB at most. The backup may well come back into a database with more.',
  ],
  ['not_run', 'The test could not be run on the server.'],
]);

const NOT_COMPARED =
  'It came back. How many tables it should have was not recorded, so nothing was compared.';
/** What Redis holds is counted in keys, and its test has the memory that the database had. */
export const OF_REDIS: ReadonlyMap<string, string> = new Map([
  [
    'The restored data does not have as many tables as the backup recorded.',
    'The restored data does not have as many keys as the backup recorded.',
  ],
  [
    'The restored database did not answer when its tables were counted.',
    'The restored database did not answer when its keys were counted.',
  ],
  [
    NOT_COMPARED,
    'It came back. How many keys it should have was not recorded, so nothing was compared.',
  ],
  [
    'The scratch database ran out of memory: a test gives it 1 GiB at most. The backup may well come back into a database with more.',
    'The scratch database ran out of memory, with as much as the database had. The backup may well come back into one with more.',
  ],
]);
/** What MongoDB holds is counted in collections. */
export const OF_MONGODB: ReadonlyMap<string, string> = new Map([
  [
    'The restored data does not have as many tables as the backup recorded.',
    'The restored data does not have as many collections as the backup recorded.',
  ],
  [
    'The restored database did not answer when its tables were counted.',
    'The restored database did not answer when its collections were counted.',
  ],
  [
    NOT_COMPARED,
    'It came back. How many collections it should have was not recorded, so nothing was compared.',
  ],
]);
const WORDS: ReadonlyMap<string | null, ReadonlyMap<string, string>> = new Map([
  ['redis', OF_REDIS],
  ['mongodb', OF_MONGODB],
]);
const inItsWords = (text: string, engine: string | null): string =>
  WORDS.get(engine)?.get(text) ?? text;

export interface TestedState extends Status {
  /** Why it would not come back. */
  readonly why?: string;
  /** What the test does not prove. */
  readonly note?: string;
}
/** What the test of a backup adds to its line; null when it says nothing of the backup. */
export function testedState({
  state,
  restoreTest: test,
  engine,
}: Pick<AnyBackup, 'state' | 'restoreTest' | 'engine'>): TestedState | null {
  if (state !== 'succeeded' || !test) return null;
  switch (test.state) {
    case 'running':
      return { label: 'encrypted, being tested', color: BLUE };
    case 'passed':
      return {
        label: 'encrypted, verified',
        color: GREEN,
        ...(test.expectedTables === null ? { note: inItsWords(NOT_COMPARED, engine) } : {}),
      };
    case 'failed':
      return {
        label: 'would not come back',
        color: RED,
        why: inItsWords(
          TEST_REASONS.get(test.reason ?? '') ?? 'The test of this backup failed.',
          engine,
        ),
      };
    // The server had no room, or went away: no news of the backup.
    default:
      return null;
  }
}

export interface TestsView extends Text {
  /** The age that `{age}` stands for, which is a text of its own. */
  readonly age?: Text;
  readonly color?: string;
  /** Someone has to look at it. */
  readonly grave?: true;
  /** Why the last one failed. */
  readonly why?: string;
  /** Why the last one was not run. */
  readonly skipped?: string;
}
/** How the weekly restore tests of a database stand, as the control plane gives their level. */
export function testsView(tests: Tests, now = Date.now(), engine = ''): TestsView {
  const { last, lastPassedAt } = tests;
  const known = last?.reason ? TEST_REASONS.get(last.reason) : undefined;
  const reason = known && inItsWords(known, engine);
  // One that was skipped says nothing of a backup: its reason never stands for what failed before.
  const skipped =
    last?.state === 'skipped'
      ? { skipped: reason ?? 'The test could not be run on the server.' }
      : {};
  switch (tests.level) {
    case 'current':
      return {
        ...passed(lastPassedAt, now, skipped.skipped !== undefined),
        color: GREEN,
        ...skipped,
      };
    case 'late':
      return {
        t: 'every week, but no test has passed lately',
        color: AMBER,
        grave: true,
        ...skipped,
      };
    case 'failed':
      return {
        t: 'every week, and the last backup tested would not come back',
        color: RED,
        grave: true,
        ...(reason && last?.state === 'failed' ? { why: reason } : {}),
        ...skipped,
      };
    case 'pending':
      return { ...pending(tests.nextAt), ...skipped };
    default:
      return { t: 'off' };
  }
}
/** The last one that passed, which is not the last test when that one was not run. */
function passed(at: string | null, now: number, notTheLast: boolean): TestsView {
  if (at === null) return { t: 'every week' };
  if (!notTheLast) return { t: 'every week, the last test passed {age}', age: ago(at, now) };
  const n = Math.max(0, Math.floor((now - Date.parse(at)) / DAY));
  return { t: 'every week, the last one that passed is {n} d old', values: { n } };
}
const pending = (nextAt: string | null): Text =>
  nextAt === null
    ? { t: 'every week, no test has ended yet' }
    : {
        t: 'every week, the next test comes with the backup of {at}',
        values: { at: shortDate(nextAt) },
      };
