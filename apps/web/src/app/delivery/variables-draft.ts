import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { readEnvFile, VARIABLE_NAME } from '../launch/launch-draft';
import { secretValue } from '../ui/secret-text';

import { type ListedApplication } from './delivery-api';

/**
 * What an application receives when it starts (SPEC 2 and 9), whatever holds it: a plain value is in
 * shipkeep.yml, a secret is encrypted in the environment under the name the file declares, and a
 * database gives its own address. A draft is a list of changes to them, never a document: the same
 * changes apply to a newer version of the file. Pure.
 */
export type VariableKind = 'secret' | 'plain' | 'database';
export interface Variable {
  readonly name: string;
  readonly kind: VariableKind;
  /** The plain value, or the database it comes from. Empty for a secret: no page ever gets it. */
  readonly value: string;
}
/** A variable being changed, or one being added when `was` is null. */
export interface DraftRow extends Variable {
  /** The name of one the application has; another one for an added row, whose name changes. */
  readonly id: string;
  readonly was: Variable | null;
  readonly removed: boolean;
}

/** What the environment has, for a draft to be checked against. */
export interface EnvironmentFacts {
  /** The names of the secrets that have a value there. */
  readonly stored: ReadonlySet<string>;
  readonly databases: readonly string[];
}

/** What one value takes in bytes, in the API and in the file's schema; a database by its name. */
const MAX_BYTES: Readonly<Record<VariableKind, number>> = {
  secret: 65_536,
  plain: 32_768,
  database: 40,
};

/** Secrets first, then databases, then the plain values: what a mistake costs most is on top. */
export function variablesOf(config: Partial<ShipkeepConfig>): readonly Variable[] {
  return [
    ...(config.secrets ?? []).map((name): Variable => ({ name, kind: 'secret', value: '' })),
    ...(config.databases ?? []).map(({ ref, env }): Variable => ({
      name: env,
      kind: 'database',
      value: ref,
    })),
    ...Object.entries(config.env ?? {}).map(([name, value]): Variable => ({
      name,
      kind: 'plain',
      value: value ?? '',
    })),
  ];
}

export const editedRow = (variable: Variable): DraftRow => ({
  ...variable,
  id: variable.name,
  was: variable,
  removed: false,
});
/** A secret until someone says otherwise: what a file holds stays in its history. */
export const addedRow = (id: string, name = '', value = ''): DraftRow => ({
  id,
  name,
  kind: 'secret',
  value,
  was: null,
  removed: false,
});

/** Whether a row changes anything: one that is only open, or put back as it was, does not. */
export function isChange({ was, name, kind, value, removed }: DraftRow): boolean {
  if (!was) return !!name || !!value;
  return removed || kind !== was.kind || value !== was.value;
}

/** Whether it changes shipkeep.yml: another value for a secret that the file names does not. */
export const changesFile = (row: DraftRow): boolean =>
  isChange(row) && (row.removed || row.kind !== 'secret' || row.was?.kind !== 'secret');

/** Whether it has a value to encrypt in the environment. */
export const storesValue = (row: DraftRow): boolean =>
  !row.removed && row.kind === 'secret' && secretValue(row.value) !== '';

export interface RowProblem {
  readonly at: 'name' | 'value';
  readonly text: string;
}

/** What is missing or refused in a row, in words. `others` are the other variables' names. */
export function problemOf(
  row: DraftRow,
  others: ReadonlySet<string>,
  facts: EnvironmentFacts,
): RowProblem | null {
  if (row.removed) return null;
  if (!VARIABLE_NAME.test(row.name))
    return {
      at: 'name',
      text: 'A variable has a name in capital letters, digits and _, not starting with a digit.',
    };
  if (others.has(row.name)) return { at: 'name', text: 'This variable is in the list already.' };
  const value = row.kind === 'secret' ? secretValue(row.value) : row.value;
  if (new TextEncoder().encode(value).length > MAX_BYTES[row.kind])
    return { at: 'value', text: 'This value is too long.' };
  if (row.kind === 'database' && !facts.databases.includes(value))
    return { at: 'value', text: 'Choose a database.' };
  if (row.kind === 'secret' && !value) {
    if (row.was?.kind === 'secret')
      return { at: 'value', text: 'Type its new value, or cancel this change.' };
    // The environment may have one already, for another application: its name is enough then.
    if (!facts.stored.has(row.name)) return { at: 'value', text: 'Type its value.' };
  }
  return null;
}

/** The problems of a draft by row, and nothing for the rows that change nothing. */
export function problemsOf(
  variables: readonly Variable[],
  rows: readonly DraftRow[],
  facts: EnvironmentFacts,
): ReadonlyMap<string, RowProblem> {
  const held = new Set(rows.map(({ id }) => id));
  const names = [
    ...variables.filter(({ name }) => !held.has(name)).map(({ name }) => ({ id: name, name })),
    ...rows.filter(({ removed }) => !removed),
  ];
  return new Map(
    rows.flatMap((row) => {
      const others = new Set(names.filter(({ id }) => id !== row.id).map(({ name }) => name));
      const problem = problemOf(row, others, facts);
      // A row opened and left as it is asks for nothing, except a secret's, which shows a field
      // that someone asked for: it says what it waits for.
      return problem && (isChange(row) || !row.was || row.kind === 'secret')
        ? [[row.id, problem] as const]
        : [];
    }),
  );
}

/** The file with the changes: what nobody touched stays as it is, and where it is. */
export function applyRows(config: ShipkeepConfig, rows: readonly DraftRow[]): ShipkeepConfig {
  const next = structuredClone(config);
  const env = new Map(Object.entries(next.env ?? {}));
  let secrets: string[] = [...(next.secrets ?? [])];
  let databases = [...(next.databases ?? [])];
  const changes = rows.filter(changesFile);
  // What goes first: a name removed may be added again with another source.
  for (const { name, kind, value, removed } of [
    ...changes.filter((row) => row.removed),
    ...changes.filter((row) => !row.removed),
  ]) {
    const source = removed ? null : kind;
    if (source === 'plain') env.set(name, value);
    else env.delete(name);
    if (source !== 'secret') secrets = secrets.filter((one) => one !== name);
    else if (!secrets.includes(name)) secrets = [...secrets, name];
    if (source !== 'database') databases = databases.filter((one) => one.env !== name);
    else if (databases.some((one) => one.env === name))
      databases = databases.map((one) => (one.env === name ? { ...one, ref: value } : one));
    else databases = [...databases, { ref: value, env: name }];
  }
  const { env: _env, secrets: _secrets, databases: _databases, ...rest } = next;
  return {
    ...rest,
    ...(env.size ? { env: Object.fromEntries(env) } : {}),
    ...(secrets.length ? { secrets } : {}),
    ...(databases.length ? { databases } : {}),
  };
}

const same = (a: Variable | null, b: Variable | null): boolean =>
  a?.kind === b?.kind && a?.value === b?.value;

/** Whether the file says already what the row asks for. */
function settled({ removed, kind, value }: DraftRow, now: Variable | null): boolean {
  if (removed) return !now;
  return now?.kind === kind && (kind === 'secret' || now.value === value);
}

/** Whether the draft adds again, maybe from another source, the name that this row removes. */
const addedAgain = (rows: readonly DraftRow[], { name, removed }: DraftRow): boolean =>
  removed && rows.some((row) => !row.removed && row.name === name);

/** Whether a configuration holds every change of the draft. */
export function holds(config: Partial<ShipkeepConfig>, rows: readonly DraftRow[]): boolean {
  const now = new Map(variablesOf(config).map((variable) => [variable.name, variable]));
  return rows
    .filter((row) => changesFile(row) && !addedAgain(rows, row))
    .every((row) => settled(row, now.get(row.name) ?? null));
}

/**
 * The draft against another version of the file. `moved` names the variables that someone else
 * changed meanwhile, to another end than the draft's: they are to be looked at again before they
 * are written over. A row that changes nothing follows the file, and a value typed for a variable
 * that became a secret is a secret's: it is never written in clear.
 */
export function rebase(
  rows: readonly DraftRow[],
  config: Partial<ShipkeepConfig>,
): { readonly rows: readonly DraftRow[]; readonly moved: readonly string[] } {
  const now = new Map(variablesOf(config).map((variable) => [variable.name, variable]));
  const moved: string[] = [];
  const next = rows.flatMap((row): readonly DraftRow[] => {
    const current = now.get(row.name) ?? null;
    if (same(current, row.was)) return [row];
    const safe: DraftRow =
      current?.kind === 'secret' && row.kind === 'plain' ? { ...row, kind: 'secret' } : row;
    // What is there is what the draft removes first: this row still adds the name.
    const first = row.was ? null : rows.find(({ name, removed }) => removed && name === row.name);
    if (first) return [same(current, first.was) ? row : safe];
    if (!isChange(row)) return current ? [editedRow(current)] : [];
    if (row.removed && !current) return [];
    if (!settled(row, current)) moved.push(row.name);
    return [{ ...safe, was: current }];
  });
  return { rows: next, moved };
}

/** What the changes do, as the steps that the page announces before anything is sent. */
export interface Plan {
  readonly count: number;
  /** Names whose value is encrypted in the environment. */
  readonly stored: readonly string[];
  /** Names the file changes, and how: the three are never the same step for a reader. */
  readonly file: {
    readonly named: readonly string[];
    readonly written: readonly string[];
    readonly removed: readonly string[];
  };
}
export function planOf(rows: readonly DraftRow[]): Plan {
  const changes = rows.filter(isChange);
  const file = changes.filter(changesFile);
  const names = (some: readonly DraftRow[]) =>
    some.map(({ name }) => name).filter((name) => name !== '');
  const kept = file.filter(({ removed }) => !removed);
  return {
    count: changes.length,
    stored: names(changes.filter(storesValue)),
    file: {
      named: names(kept.filter(({ kind }) => kind === 'secret')),
      written: names(kept.filter(({ kind }) => kind !== 'secret')),
      removed: names(file.filter(({ removed }) => removed)),
    },
  };
}

/** Another application that runs with a secret whose value changes, and the names it uses. */
export interface OtherUser {
  readonly id: string;
  readonly name: string;
  readonly secrets: readonly string[];
}
/**
 * The applications that keep the old value of a secret until they are deployed again. A secret has
 * one value for the whole environment; only one it had already is an old value to someone.
 */
export function otherUsers(
  applications: readonly ListedApplication[],
  self: string,
  rows: readonly DraftRow[],
  stored: ReadonlySet<string>,
): readonly OtherUser[] {
  const replaced = rows.filter((row) => storesValue(row) && stored.has(row.name));
  return applications.flatMap(({ id, name, config, serving }) => {
    // One that nobody deployed, that is stopped or in maintenance, runs nothing to renew.
    if (id === self || !serving || serving.stop || serving.maintenance === 'enter') return [];
    const names = new Set((config as Partial<ShipkeepConfig>).secrets ?? []);
    const secrets = replaced.map((row) => row.name).filter((one) => names.has(one));
    return secrets.length ? [{ id, name, secrets }] : [];
  });
}

/** What a pasted line means for the application, from the names it has. */
export type Finding = 'new' | 'replaces' | 'same' | 'database' | 'empty';
export interface PastedLine {
  readonly name: string;
  readonly value: string;
  readonly finding: Finding;
  /** The database that gives this variable already. */
  readonly database: string | null;
  /** The file has it as a secret, maybe removed in the draft: it is never written there in clear. */
  readonly secret: boolean;
  /** What it becomes, as its select says; null for one left out. */
  readonly kind: Exclude<VariableKind, 'database'> | null;
}

/** Words that are settings, never credentials. */
const SETTING =
  /^(?:true|false|yes|no|on|off|trace|debug|info|warn|warning|error|production|development|staging|test)$/i;
/** Names whose number is a setting. Any other number may be a code. */
const NUMBERED = /(?:^|_)(?:PORT|TIMEOUT|LIMIT|SIZE|COUNT|TTL|WORKERS|CONCURRENCY|REPLICAS)$/;

/** What a new variable starts as: a secret, unless nobody would hide such a value. */
export const startsAs = (name: string, value: string): 'secret' | 'plain' =>
  SETTING.test(value) || (NUMBERED.test(name) && /^\d{1,9}$/.test(value)) ? 'plain' : 'secret';

/** The names of the secrets, in the file shown and in the later one that the draft may be on. */
const secretsOf = (
  variables: readonly Variable[],
  rows: readonly DraftRow[],
): ReadonlySet<string> =>
  new Set(
    [...variables, ...rows.flatMap(({ was }) => was ?? [])]
      .filter(({ kind }) => kind === 'secret')
      .map(({ name }) => name),
  );

/** A pasted `.env`, read in the page: each line with what it does to the variables there are. */
export function readPasted(
  text: string,
  variables: readonly Variable[],
  rows: readonly DraftRow[],
): { readonly lines: readonly PastedLine[]; readonly refused: number } {
  const held = new Set(rows.map(({ id }) => id));
  const present = new Map<string, Variable>([
    ...variables
      .filter(({ name }) => !held.has(name))
      .map((variable) => [variable.name, variable] as const),
    ...rows.filter(({ removed }) => !removed).map((row) => [row.name, row] as const),
  ]);
  const secrets = secretsOf(variables, rows);
  const { values, refused } = readEnvFile(text);
  const lines = [...values].map(([name, value]): PastedLine => {
    const now = present.get(name);
    const secret = secrets.has(name);
    const line = { name, value, database: null, secret };
    if (now?.kind === 'database')
      return { ...line, finding: 'database', database: now.value, kind: null };
    if (!value) return { ...line, finding: 'empty', kind: null };
    if (!now) return { ...line, finding: 'new', kind: secret ? 'secret' : startsAs(name, value) };
    // A secret cannot be compared: its value never comes back here.
    if (now.kind === 'plain' && now.value === value)
      return { ...line, finding: 'same', kind: null };
    return { ...line, finding: 'replaces', kind: now.kind };
  });
  return { lines, refused };
}

/** The draft with the lines kept from a pasted `.env`. */
export function takePasted(
  variables: readonly Variable[],
  rows: readonly DraftRow[],
  lines: readonly PastedLine[],
  newId: () => string,
): readonly DraftRow[] {
  const secrets = secretsOf(variables, rows);
  return lines.reduce((draft, { name, value, kind: chosen }) => {
    if (!chosen) return draft;
    const kind = secrets.has(name) ? 'secret' : chosen;
    const row = draft.find((one) => one.name === name && !one.removed);
    if (row) return draft.map((one) => (one === row ? { ...one, value, kind } : one));
    const removed = draft.find((one) => one.id === name);
    const variable = variables.find((one) => one.name === name);
    // One the draft removes comes back with its new value.
    if (removed)
      return draft.map((one) => (one === removed ? { ...one, value, kind, removed: false } : one));
    if (variable) return [...draft, { ...editedRow(variable), value, kind }];
    return [...draft, { ...addedRow(newId(), name, value), kind }];
  }, rows);
}
