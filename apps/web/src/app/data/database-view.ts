import { BLUE, GREEN, GREY, percent, RED, type Status } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { size } from '../delivery/volume-view';
import { type BrandName } from '../shell/brands';
import { type I18n } from '../ui/i18n';

import { type RefusalReason } from '../identity/identity-api';

import { type Database, type DatabaseAction } from './database-api';

const MIB = 2 ** 20;

export interface DatabaseStateView extends Status {
  /** An operation is under way: the page reads again soon, and nothing else can be asked. */
  readonly underway: boolean;
  readonly actions: readonly DatabaseAction[];
  /** Asked to run, and its container stopped by itself. */
  readonly down?: true;
}
const settled = (
  label: string,
  color: string,
  ...actions: readonly DatabaseAction[]
): DatabaseStateView => ({
  label,
  color,
  pulse: color === GREEN ? 'beats' : 'flat',
  underway: false,
  actions,
});
const underway = (label: string): DatabaseStateView => ({
  label,
  color: BLUE,
  pulse: 'faint',
  underway: true,
  actions: [],
});

/** What each state shows and allows, as the control plane accepts it. A new state is a new row. */
const STATES: ReadonlyMap<string, DatabaseStateView> = new Map([
  ['creating', underway('creating')],
  ['starting', underway('starting')],
  ['restarting', underway('restarting')],
  ['stopping', underway('stopping')],
  ['updating', underway('updating')],
  ['resizing', underway('changing its size')],
  ['rotating', underway('changing its password')],
  ['deleting', underway('deleting')],
  ['restoring', underway('being restored')],
  ['switching', underway('switching to the restored data')],
  [
    'running',
    settled('live', GREEN, 'restart', 'stop', 'update', 'resize', 'rotate', 'delete', 'backup'),
  ],
  ['stopped', settled('stopped', GREY, 'start', 'resize', 'delete')],
  ['failed', settled('failed', RED, 'start', 'stop', 'resize', 'delete')],
]);

/** The page of a database. */
export const databaseLink = (
  { organizationId, projectId, environmentId }: EnvironmentRef,
  databaseId: string,
): string[] => [
  '/orgs',
  organizationId,
  'projects',
  projectId,
  'environments',
  environmentId,
  'databases',
  databaseId,
];

/** A state this version does not know shows its name, and nothing to press. */
export function databaseState({
  state,
  container,
  updatedAt,
  restore,
}: {
  readonly state: string;
  readonly restore?: Pick<NonNullable<Database['restore']>, 'inPlace' | 'state'> | null;
  readonly container: { readonly state: string | null; readonly observedAt: string | null };
  readonly updatedAt: string;
}): DatabaseStateView {
  const known = STATES.get(state);
  if (!known) return { ...settled(state, GREY), pulse: undefined };
  // It goes on, and nothing else may be asked until the restored data took over.
  if (restore?.inPlace && (restore.state === 'restoring' || restore.state === 'switching'))
    return { ...known, underway: true, actions: [] };
  // What its server reported since the last operation ended says more than the operation did.
  const since = container.observedAt !== null && container.observedAt >= updatedAt;
  return state === 'running' && since && container.state !== 'running'
    ? { ...known, label: 'not running', color: RED, pulse: 'flat', down: true }
    : known;
}

/**
 * How the engines of the control plane's catalogue look, and what applications connect with
 * (SPEC 5.4). What is offered comes from the control plane itself (`DatabaseApi.engines`).
 */
const ENGINES: ReadonlyMap<
  string,
  {
    readonly name: string;
    readonly logo: BrandName;
    readonly scheme: string;
    /** The database in that address: the one it holds for applications, or its number. */
    readonly database: string;
    /** What that address ends with, for drivers that must be told more. */
    readonly options?: string;
    /** It does not say which password opened a connection: no ordinary change ends one. */
    readonly keepsConnections?: true;
    /** It changes no password while a backup reads it. */
    readonly waitsForBackups?: true;
    /** It makes the room of its latest changes once, from the disk it is created with. */
    readonly keepsFirstDisk?: true;
    /** Its backups come back in the version that made them alone. */
    readonly restoresSameMajor?: true;
    /** What its license asks, where that is not an open source one. */
    readonly license?: string;
    /** A name someone could give one. */
    readonly example: string;
    /** The variable applications usually read its address from, where it is not DATABASE_URL. */
    readonly variable?: string;
  }
> = new Map([
  [
    'postgresql',
    {
      name: 'PostgreSQL',
      logo: 'postgresql',
      scheme: 'postgresql',
      database: 'app',
      example: 'pg-factures',
    },
  ],
  [
    'mysql',
    {
      name: 'MySQL',
      logo: 'mysql',
      scheme: 'mysql',
      database: 'app',
      keepsConnections: true,
      example: 'mysql-boutique',
    },
  ],
  [
    'mariadb',
    {
      name: 'MariaDB',
      logo: 'mariadb',
      scheme: 'mysql',
      database: 'app',
      keepsConnections: true,
      example: 'maria-vitrine',
    },
  ],
  [
    'redis',
    {
      name: 'Redis',
      logo: 'redis',
      scheme: 'redis',
      database: '0',
      keepsConnections: true,
      example: 'redis-sessions',
      variable: 'REDIS_URL',
    },
  ],
  [
    'mongodb',
    {
      name: 'MongoDB',
      logo: 'mongodb',
      scheme: 'mongodb',
      database: 'app',
      options: '?directConnection=true',
      waitsForBackups: true,
      keepsFirstDisk: true,
      restoresSameMajor: true,
      license:
        'The license of MongoDB (SSPL) is not an open source one. It asks nothing of apps that keep their data there, but does of whoever offers MongoDB itself to others as a service.',
      example: 'mongo-catalogue',
      variable: 'MONGODB_URI',
    },
  ],
]);
export const keepsConnections = (engine: string): boolean =>
  ENGINES.get(engine)?.keepsConnections === true;
export const waitsForBackups = (engine: string): boolean =>
  ENGINES.get(engine)?.waitsForBackups === true;
export const keepsFirstDisk = (engine: string): boolean =>
  ENGINES.get(engine)?.keepsFirstDisk === true;
export const restoresSameMajor = (engine: string): boolean =>
  ENGINES.get(engine)?.restoresSameMajor === true;
export const licenseNote = (engine: string): string | null => ENGINES.get(engine)?.license ?? null;
export const engineLogo = (engine: string): BrandName | null => ENGINES.get(engine)?.logo ?? null;
export const exampleName = (engine: string): string => ENGINES.get(engine)?.example ?? 'main-db';
/** The login and the database the engine holds for applications. */
export const LOGIN = 'app';
export const engineDatabase = (engine: string): string => ENGINES.get(engine)?.database ?? 'app';

export function engineOf({ engine, major }: { readonly engine: string; readonly major: string }): {
  readonly title: string;
  readonly logo: BrandName | null;
} {
  const known = ENGINES.get(engine);
  return { title: `${known?.name ?? engine} ${major}`, logo: known?.logo ?? null };
}

/** "1 core", "1.5 cores", as each language writes the number. */
export function coresText(i18n: I18n, cpuMillis: number): string {
  const n = (cpuMillis / 1000).toLocaleString(i18n.language() === 'fr' ? 'fr-FR' : 'en-US', {
    maximumFractionDigits: 3,
  });
  return i18n.t(cpuMillis <= 1000 ? '{n} core' : '{n} cores', { n });
}

/** The address applications use, its password hidden: no route gives it. */
export function connectionUrl({
  engine,
  address,
  port,
}: Pick<Database, 'engine' | 'address' | 'port'>): string {
  const { scheme = engine, options = '' } = ENGINES.get(engine) ?? {};
  return `${scheme}://${LOGIN}:•••@${address}:${String(port)}/${engineDatabase(engine)}${options}`;
}

/** What an application adds to its shipkeep.yml to receive the connection string. */
export const configLines = ({ engine, name }: Pick<Database, 'engine' | 'name'>): string =>
  `databases:\n  - ref: ${name}\n    env: ${ENGINES.get(engine)?.variable ?? 'DATABASE_URL'}\n`;

export interface LinkedApplication {
  readonly id: string;
  readonly name: string;
  /** The variables it receives the connection string in. */
  readonly variables: readonly string[];
}
/** The applications whose saved configuration refers to the database. */
export function linkedApplications(
  database: string,
  applications: readonly {
    readonly id: string;
    readonly name: string;
    readonly config: Readonly<Record<string, unknown>>;
  }[],
): LinkedApplication[] {
  return applications.flatMap(({ id, name, config }) => {
    const references = Array.isArray(config['databases'])
      ? (config['databases'] as readonly { readonly ref?: unknown; readonly env?: unknown }[])
      : [];
    const variables = references.flatMap(({ ref, env }) =>
      ref === database && typeof env === 'string' ? [env] : [],
    );
    return variables.length ? [{ id, name, variables }] : [];
  });
}

/** What a database asks of its server, as the control plane says which one went wrong. */
const STEPS = [
  "The environment's network was not made on the server",
  "The server did not pull the engine's image",
  "The database's volume was not made on the server",
  'The container was not stopped',
  'The previous container was not removed',
  'The container was not created',
  'The container was not started',
  "The database's login was not set",
  'The backup was not restored',
  // What its deletion asks.
  'Its container was not stopped',
  'Its container was not removed',
  'Its volume was not deleted',
];
const WHOLE =
  'The container was not created: another container already has its name on the server.';

/** A failure in parts that each have their translation: the step, then its reason. */
export function failureParts(failure: string): readonly string[] {
  const step = failure === WHOLE ? undefined : STEPS.find((text) => failure.startsWith(text));
  const rest = step === undefined ? undefined : failure.slice(step.length);
  if (step === undefined || !rest?.endsWith('.')) return [failure];
  if (rest === '.') return [step];
  return rest.startsWith(': ') ? [step, rest.slice(2, -1)] : [failure];
}

/** Neither what was tried nor what there was before runs. */
const NO_RETURN = [
  'The previous version did not come back either',
  'The database as it was did not come back either',
  'The database did not come back with its previous limits either',
];
/** A failed deletion: what is left, the step with its reason, and what to do. */
const DELETION =
  /^(The data (?:is still|may still be) there)\. (Its (?:container|volume) was not .+\.) (Delete the database again, or start it)\.$/;
/** After these, nobody can say that the data is kept as it was. */
const DATA_AT_STAKE = [
  'The data ',
  'The server did not say in time whether the data is gone.',
  'The server no longer has the volume of this database:',
];

/** A failure sentence by sentence, each in the parts `failureParts` gives. */
export function failureSentences(failure: string): {
  readonly sentences: readonly (readonly string[])[];
  /** Nothing was lost or undone: the next start goes on from there. */
  readonly kept: boolean;
} {
  const kept = !DATA_AT_STAKE.some((start) => failure.startsWith(start));
  for (const neither of NO_RETURN) {
    const at = failure.indexOf(` ${neither}: `);
    if (at <= 0) continue;
    const back = failure.slice(at + neither.length + 3);
    return {
      sentences: [failureParts(failure.slice(0, at)), [neither, ...failureParts(back)]],
      kept,
    };
  }
  const deletion = DELETION.exec(failure);
  return {
    sentences: deletion
      ? [[deletion[1]], failureParts(deletion[2]), [deletion[3]]]
      : [failureParts(failure)],
    kept,
  };
}

/** The one refusal that is settled on the Integrations page. */
export const NO_STORAGE =
  'This organization has no backup storage yet. An administrator connects one on the Integrations page.';

/** Why an operation was refused, in words, by problem code (SPEC 5.4 and 10). */
const REFUSED: ReadonlyMap<string, string> = new Map([
  [
    'database_busy',
    'Another operation of this database is under way. Try again once it has ended.',
  ],
  ['database_running', 'This database already runs.'],
  ['database_stopped', 'This database is stopped.'],
  ['database_failed', 'The last operation of this database failed: start it.'],
  ['database_up_to_date', 'This database already runs the newest version offered.'],
  [
    'database_server_removed',
    'The server that holds the data of this database was removed, so it cannot run.',
  ],
  [
    'agent_upgrade_required',
    'The agent of its server is too old to run databases. Upgrade it on the Servers page, then try again.',
  ],
  ['copy_running', 'A copy of this database is under way. Try again once it has ended.'],
  [
    'database_larger_than_disk',
    'The data of this database takes more than that: choose a larger disk.',
  ],
  [
    'database_not_measured',
    'Its server has not measured its data yet. Try again in about ten minutes, or keep the disk it has.',
  ],
  ['database_not_running', 'This database does not run: start it, then back it up.'],
  ['backup_target_missing', NO_STORAGE],
  ['backup_completing', 'This backup is almost done: it ends in a moment.'],
  ['backup_running', 'This backup is under way: cancel it, then delete it once it has ended.'],
  ['backup_ended', 'This backup has already ended.'],
  [
    'backup_not_succeeded',
    'This backup holds nothing to restore: only one that succeeded can be restored.',
  ],
  [
    'backup_target_removed',
    'The storage of this backup was removed from Shipkeep, and the key that opens its archive with it. If the archive is still in its bucket, only the recovery key opens it, by hand.',
  ],
  [
    'backup_target_unreadable',
    'What Shipkeep keeps of this storage could not be read. An administrator gives its credentials again on the Integrations page.',
  ],
  [
    'backup_major_newer',
    'This backup comes from a later version of the engine: choose that version, or a later one.',
  ],
  ['backup_major_differs', 'A backup of this engine only comes back in the version that made it.'],
  [
    'database_unrestored',
    'This database does not hold the backup it was created from yet: start it, which restores that one again.',
  ],
  ['database_restoring', 'This database is being restored: back it up once that has ended.'],
  ['backup_restoring', 'This backup is being restored: delete it once that has ended.'],
  [
    'backup_schedule_protected',
    'Only an administrator of this environment can change or remove the schedule: it decides which backups are kept.',
  ],
  [
    'invalid_backup_schedule',
    'Give five fields in UTC, at most every 15 minutes and due within a year: 0 3 * * * is every day at 03:00.',
  ],
  [
    'server_not_connected',
    'Its server is not connected, and only it can delete this data. Try again once it is back.',
  ],
]);
export const refusalOf = (code: string | null): string | null => REFUSED.get(code ?? '') ?? null;

/** The minor version an image holds, as its tag says it. */
const versionOf = (image: string): string | null =>
  /:(\d+(?:\.\d+)*)/.exec(image.replace(/@.*$/, ''))?.[1] ?? null;

/** What the control plane proposes instead of the image a database runs, null when nothing. */
export function newerVersion({
  engine,
  image,
  update,
}: Pick<Database, 'engine' | 'image' | 'update'>): Text | null {
  if (!update) return null;
  const version = `${ENGINES.get(engine)?.name ?? engine} ${update.version}`;
  const current = versionOf(image);
  return current !== null && current !== update.version
    ? {
        t: '{version} is available, and this database runs {current}.',
        values: { version, current },
      }
    : {
        t: '{version} was built again, with the fixes of the system under it.',
        values: { version },
      };
}

/** What is left of a change of password, by code. `finish` goes on from there, `retry` chooses. */
const LEFT: ReadonlyMap<
  string,
  { readonly text: string; readonly next: 'finish' | 'retry' | null }
> = new Map([
  [
    'applications_left',
    {
      text: 'The old password still works, because these apps still use it. Deploy them, then finish the change.',
      next: 'finish',
    },
  ],
  [
    'applications_cut',
    {
      text: 'The old password no longer works, and these apps still use it: they are without this database until you deploy them.',
      next: null,
    },
  ],
  [
    'password_not_set',
    { text: 'The password was not changed, and the current one still works.', next: 'retry' },
  ],
  [
    'password_unknown',
    {
      text: 'Its server did not say whether the password was changed. Change it again.',
      next: 'retry',
    },
  ],
  [
    'old_password_kept',
    {
      text: 'The password was changed, but the old one was not removed and still works.',
      next: 'finish',
    },
  ],
]);
const STILL: ReadonlyMap<string, string> = new Map([
  ['deployment_failed', 'its deployment failed'],
  ['maintenance', 'it is in maintenance'],
  ['quota', 'a quota refused its deployment'],
]);
export interface RotationView {
  readonly text: string;
  readonly next: 'finish' | 'retry' | null;
  readonly applications: readonly { readonly name: string; readonly why: string }[];
  readonly detail: string | null;
}
export function rotationView(problem: {
  readonly code: string;
  readonly applications: readonly { readonly name: string; readonly reason: string }[];
  readonly detail: string | null;
}): RotationView | null {
  const left = LEFT.get(problem.code);
  return left
    ? {
        ...left,
        applications: problem.applications.map(({ name, reason }) => ({
          name,
          why: STILL.get(reason) ?? 'it could not be deployed again',
        })),
        detail: problem.detail,
      }
    : null;
}

/** Why a server cannot run a new database, after its name. */
const CANNOT = 'it cannot run this database';
const REASONS: Readonly<Record<RefusalReason, string>> = {
  not_ready: 'it is not ready: its agent does not answer',
  architecture: 'its processor is neither amd64 nor arm64',
  cpu: 'not enough free CPU',
  memory: 'not enough free memory',
  disk: 'not enough free disk space, beside what its volumes may still take',
  volume_over_size: 'one of its volumes has grown past its size: it takes nothing new',
  addresses: 'it has no private address left for this environment',
  private_network: "it cannot serve this environment's private network now",
  processor: 'its processor lacks AVX, or ARMv8.2-A, which this engine needs',
  kernel: 'this engine does not start on its kernel: start the server on another one',
  agent_too_old: 'its agent is too old to run databases',
  // Nothing a database asks for.
  labels: CANNOT,
  not_allowed: CANNOT,
  surge: CANNOT,
  ports: CANNOT,
  volume: CANNOT,
  volumes_split: CANNOT,
  databases: CANNOT,
};
export const refusalText = (reason: RefusalReason): string => REASONS[reason];

/**
 * What a new database may have, and has when nothing is said (SPEC 5.4). Its least memory is its
 * engine's.
 */
export const SIZES = {
  cores: { min: 0.1, max: 256, step: 0.1, value: 1 },
  memoryGib: { min: 0.25, max: 1024, step: 0.25, value: 1 },
  diskGib: { min: 1, max: 1024, step: 1, value: 10 },
} as const;

/** Whether a version comes before another, number by number: 9.7 before 11.8. */
export function earlierVersion(version: string, than: string): boolean {
  const numbers = (text: string) => text.split('.').map(Number);
  const [a, b] = [numbers(version), numbers(than)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** What to say about its volume from 80 % of its size (ADR 0038, section 9), null otherwise. */
export function databaseWarning({ volume, diskBytes, server }: Database): Text | null {
  const { usedBytes, usage } = volume;
  if (usedBytes === null) return null;
  if (usage === 'over')
    return {
      t: 'This database holds {extra} more than its {size}. It keeps running, but {server} takes nothing new until it gets a larger disk or some data is deleted.',
      values: {
        extra: size(Math.max(MIB, usedBytes - diskBytes)),
        size: size(diskBytes),
        server: server.name,
      },
    };
  if (usage === 'high')
    return {
      t: 'The disk of this database is {percent} % full: {used} of {size}. Past that size, {server} takes nothing new.',
      values: {
        percent: percent(usedBytes, diskBytes),
        used: size(usedBytes),
        size: size(diskBytes),
        server: server.name,
      },
    };
  return null;
}
