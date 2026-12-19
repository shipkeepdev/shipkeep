import { BLUE, GREEN, GREY, percent, RED, type Status } from '../dashboard/format';
import { type Text } from '../delivery/deployment-view';
import { size } from '../delivery/volume-view';
import { type BrandName } from '../shell/brands';

import { type RefusalReason } from '../identity/identity-api';

import { type Database, type DatabaseAction, type NewDatabase } from './database-api';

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
): DatabaseStateView => ({ label, color, underway: false, actions });
const underway = (label: string): DatabaseStateView => ({
  label,
  color: BLUE,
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
  ['rotating', underway('changing its password')],
  ['running', settled('live', GREEN, 'restart', 'stop')],
  ['stopped', settled('stopped', GREY, 'start')],
  ['failed', settled('failed', RED, 'start', 'stop')],
]);

/** A state this version does not know shows its name, and nothing to press. */
export function databaseState({
  state,
  container,
  updatedAt,
}: {
  readonly state: string;
  readonly container: { readonly state: string | null; readonly observedAt: string | null };
  readonly updatedAt: string;
}): DatabaseStateView {
  const known = STATES.get(state);
  if (!known) return settled(state, GREY);
  // What its server reported since the last operation ended says more than the operation did.
  const since = container.observedAt !== null && container.observedAt >= updatedAt;
  return state === 'running' && since && container.state !== 'running'
    ? { ...known, label: 'not running', color: RED, down: true }
    : known;
}

/** The engines of the control plane's catalogue, and what applications connect with (SPEC 5.4). */
const ENGINES: ReadonlyMap<
  string,
  { readonly name: string; readonly logo: BrandName; readonly scheme: string }
> = new Map([['postgresql', { name: 'PostgreSQL', logo: 'postgresql', scheme: 'postgresql' }]]);
/** The login and the database the engine holds for applications. */
export const LOGIN = 'app';
export const ENGINE_DATABASE = 'app';

export function engineOf({ engine, major }: { readonly engine: string; readonly major: string }): {
  readonly title: string;
  readonly logo: BrandName | null;
} {
  const known = ENGINES.get(engine);
  return { title: `${known?.name ?? engine} ${major}`, logo: known?.logo ?? null };
}

/** The address applications use, its password hidden: no route gives it. */
export function connectionUrl({
  engine,
  address,
  port,
}: Pick<Database, 'engine' | 'address' | 'port'>): string {
  const scheme = ENGINES.get(engine)?.scheme ?? engine;
  return `${scheme}://${LOGIN}:•••@${address}:${String(port)}/${ENGINE_DATABASE}`;
}

/** What an application adds to its shipkeep.yml to receive the connection string. */
export const configLines = ({ name }: Pick<Database, 'name'>): string =>
  `databases:\n  - ref: ${name}\n    env: DATABASE_URL\n`;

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

/** What a new database may have, and has when nothing is said (SPEC 5.4). */
export const SIZES = {
  cores: { min: 0.1, max: 256, step: 0.1, value: 1 },
  memoryGib: { min: 0.25, max: 1024, step: 0.25, value: 1 },
  diskGib: { min: 1, max: 1024, step: 1, value: 10 },
} as const;
/** The versions offered, newest first. */
export const VERSIONS = ['18', '17', '16'] as const satisfies readonly NewDatabase['major'][];

/** What to say about its volume from 80 % of its size (ADR 0038, section 9), null otherwise. */
export function databaseWarning({ volume, diskBytes, server }: Database): Text | null {
  const { usedBytes, usage } = volume;
  if (usedBytes === null) return null;
  if (usage === 'over')
    return {
      t: 'This database holds {extra} more than its {size}. It keeps running, but {server} takes nothing new until some data is deleted.',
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
