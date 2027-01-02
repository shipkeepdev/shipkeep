import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { parseCommand } from '../delivery/config-form';
import { secretValue } from '../ui/secret-text';

import { type LaunchRequest, type RepositoryProposal } from './launch-api';

/**
 * What a person fills in before a repository is deployed (ADR 0039, section 1): the answers to what
 * was not recognised, and the shipkeep.yml they make. Pure.
 */

/** Where a variable's value comes from; `out` leaves it out of the application. */
export type VariableSource = 'secret' | 'plain' | 'database' | 'out';
export interface DraftVariable {
  readonly name: string;
  readonly source: VariableSource;
  readonly value: string;
  /** The managed database whose connection string it takes. */
  readonly database: string;
  /** Written here, not found in the repository: it can be removed again. */
  readonly added?: boolean;
  /** The repository's own shipkeep.yml names it: its value is all there is to give. */
  readonly required?: boolean;
}
export interface DraftVolume {
  readonly name: string;
  readonly path: string;
  readonly kept: boolean;
}
export interface LaunchDraft {
  readonly name: string;
  readonly port: string;
  readonly command: string;
  /** Whether it gets an address on the server that runs it (`auto_domain`). */
  readonly published: boolean;
  readonly variables: readonly DraftVariable[];
  readonly volumes: readonly DraftVolume[];
}

/** What the environment chosen has already; nothing for one that is still to be created. */
export interface PlaceFacts {
  readonly secrets: ReadonlySet<string>;
  readonly databases: readonly string[];
}
export const NOTHING_THERE: PlaceFacts = { secrets: new Set(), databases: [] };

export interface LaunchPlace {
  /** An existing project's id, or null for a new one. */
  readonly projectId: string | null;
  readonly projectName: string;
  /** An existing environment's id, or null for a new one. */
  readonly environmentId: string | null;
  readonly environmentName: string;
  /** For a new environment: a push deploys without waiting for an administrator. */
  readonly deployEachPush: boolean;
  /** For a new project: how Shipkeep writes to its repositories. */
  readonly writeMode: 'commit' | 'pull_request';
}

/** An application's name, as shipkeep.yml takes it. */
const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
/** An environment's name and a project's identifier. */
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
export const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** What one request takes. */
export const MAX_SECRETS = 100;

export function newDraft(proposal: RepositoryProposal): LaunchDraft {
  const config = proposal.config as unknown as ShipkeepConfig;
  return {
    name: proposal.name,
    port: config.run ? String(config.run.port) : '',
    command: '',
    published: config.auto_domain ?? false,
    variables: proposal.variables.map((name) => emptyVariable(name)),
    volumes: (config.volumes ?? []).map(({ name, path }) => ({ name, path, kept: true })),
  };
}

/** What is asked of a directory that has its own shipkeep.yml: only what it needs to deploy. */
export const configuredDraft = (missing: readonly string[] = []): LaunchDraft => ({
  name: '',
  port: '',
  command: '',
  published: false,
  variables: missing.map((name) => ({ ...emptyVariable(name), required: true })),
  volumes: [],
});

/** A secret until someone says otherwise: what a file holds stays in its history. */
export const emptyVariable = (name: string): DraftVariable => ({
  name,
  source: 'secret',
  value: '',
  database: '',
});

/** Names that turned out to be missing, asked beside those asked already. */
export function askAlso(draft: LaunchDraft, missing: readonly string[]): LaunchDraft {
  const asked = new Set(draft.variables.map(({ name }) => name));
  const more = configuredDraft(missing.filter((name) => !asked.has(name)));
  return { ...draft, variables: [...draft.variables, ...more.variables] };
}

/**
 * The answers of an earlier reading, for what the new one still asks. `found` is what that reading
 * proposed: where a person left it as it was, the new proposal stands.
 */
export function keepAnswers(
  before: LaunchDraft,
  found: LaunchDraft,
  next: LaunchDraft,
): LaunchDraft {
  const answer = <K extends 'name' | 'port' | 'command' | 'published'>(field: K): LaunchDraft[K] =>
    before[field] === found[field] ? next[field] : before[field];
  const given = new Map(before.variables.map((variable) => [variable.name, variable]));
  const asked = new Set(next.variables.map(({ name }) => name));
  const kept = new Map(before.volumes.map((volume) => [volume.path, volume.kept]));
  return {
    name: answer('name'),
    port: answer('port'),
    command: answer('command'),
    published: answer('published'),
    volumes: next.volumes.map((volume) => ({
      ...volume,
      kept: kept.get(volume.path) ?? volume.kept,
    })),
    variables: [
      ...next.variables.map((variable) => {
        const earlier = given.get(variable.name);
        return earlier
          ? {
              ...variable,
              source: earlier.source,
              value: earlier.value,
              database: earlier.database,
            }
          : variable;
      }),
      ...before.variables.filter(({ added, name }) => added && !asked.has(name)),
    ],
  };
}

/** A port as shipkeep.yml takes it, or null. */
export function portOf(text: string): number | null {
  const port = /^\d{1,5}$/.test(text.trim()) ? Number(text.trim()) : 0;
  return port >= 1 && port <= 65_535 ? port : null;
}

/** Whether a variable still needs something: a value, or a database to take it from. */
export function unanswered(variable: DraftVariable, facts: PlaceFacts): boolean {
  switch (variable.source) {
    case 'secret':
      return !secretValue(variable.value) && !facts.secrets.has(variable.name);
    case 'database':
      return !facts.databases.includes(variable.database);
    case 'plain':
      return !variable.value;
    case 'out':
      return false;
  }
}

/** What is still to be answered, in words; `count` when it is about several. */
export interface Question {
  readonly about: 'build' | 'name' | 'port' | 'command' | 'variables' | 'place';
  readonly text: string;
  readonly count?: { readonly n: number; readonly other: string };
}

/** `proposal` is null for a directory that has its own shipkeep.yml. */
export function openQuestions(
  proposal: RepositoryProposal | null,
  draft: LaunchDraft,
  place: LaunchPlace,
  facts: PlaceFacts,
): readonly Question[] {
  const open: Question[] = [];
  if (proposal) {
    if (proposal.dockerfiles.length) open.push({ about: 'build', text: 'Choose its Dockerfile.' });
    if (!NAME.test(draft.name))
      open.push({
        about: 'name',
        text: 'Name it with 3 to 40 lowercase letters, digits and hyphens, starting with a letter and ending with a letter or digit.',
      });
    if (portOf(draft.port) === null)
      open.push({ about: 'port', text: 'Give the port it listens on, from 1 to 65535.' });
    // Asked only when nothing says it: an answer to an earlier reading is no part of the file then.
    const words = proposal.commandUnknown ? parseCommand(draft.command) : [];
    if (words === null)
      open.push({ about: 'command', text: 'Its start command has a quote that is never closed.' });
    else if (proposal.commandUnknown && !words.length)
      open.push({ about: 'command', text: 'Say how it starts.' });
  }
  const left = draft.variables.filter((variable) => unanswered(variable, facts)).length;
  if (left)
    open.push({
      about: 'variables',
      text: 'Fill in or leave out {n} variable.',
      count: { n: left, other: 'Fill in or leave out {n} variables.' },
    });
  if (secretsOf(draft, facts).length > MAX_SECRETS)
    open.push({
      about: 'variables',
      text: 'Give at most {n} secrets here: the environment takes the others later.',
      count: {
        n: MAX_SECRETS,
        other: 'Give at most {n} secrets here: the environment takes the others later.',
      },
    });
  if (!place.projectId && !slugOf(place.projectName))
    open.push({ about: 'place', text: 'Name the project.' });
  if (!place.environmentId && !SLUG.test(place.environmentName))
    open.push({
      about: 'place',
      text: 'Name the environment with lowercase letters, digits and hyphens, a letter first.',
    });
  return open;
}

/** The secrets to store: those with a value that the environment does not have yet. */
function secretsOf(draft: LaunchDraft, facts: PlaceFacts): { name: string; value: string }[] {
  return draft.variables
    .filter(({ source, name }) => source === 'secret' && !facts.secrets.has(name))
    .map(({ name, value }) => ({ name, value: secretValue(value) }))
    .filter(({ value }) => value);
}

/** The shipkeep.yml of the answers so far: what is not answered yet is not in it. */
export function configOf(proposal: RepositoryProposal, draft: LaunchDraft): ShipkeepConfig {
  const {
    run: _run,
    env,
    secrets,
    databases,
    volumes,
    ...proposed
  } = proposal.config as unknown as ShipkeepConfig;
  const port = portOf(draft.port);
  const command = proposal.commandUnknown ? (parseCommand(draft.command) ?? []) : [];
  const from = (source: VariableSource) =>
    draft.variables.filter((variable) => variable.source === source);
  const plain: Record<string, string> = {
    ...(port !== null && proposal.portVariable ? { PORT: String(port) } : {}),
    ...Object.fromEntries(from('plain').map(({ name, value }) => [name, value])),
  };
  const named = from('secret').map(({ name }) => name);
  const connected = from('database')
    .filter(({ database }) => database)
    .map(({ name, database }) => ({ ref: database, env: name }));
  const kept = draft.volumes.filter((volume) => volume.kept);
  const { auto_domain: _published, ...config } = proposed;
  return {
    ...config,
    name: draft.name,
    ...(port === null ? {} : { run: { ...(command.length ? { command } : {}), port } }),
    ...(draft.published ? { auto_domain: true } : {}),
    ...(Object.keys(plain).length ? { env: plain } : {}),
    ...(named.length ? { secrets: named } : {}),
    ...(kept.length ? { volumes: kept.map(({ name, path }) => ({ name, path })) } : {}),
    ...(connected.length ? { databases: connected } : {}),
  };
}

/** The request that creates what is missing, writes the file and deploys it. */
export function launchRequest(
  source: Pick<LaunchRequest, 'installationId' | 'repositoryId' | 'branch' | 'directory'>,
  proposal: RepositoryProposal | null,
  draft: LaunchDraft,
  place: LaunchPlace,
  facts: PlaceFacts,
): LaunchRequest {
  const secrets = secretsOf(draft, facts);
  return {
    ...source,
    ...(proposal ? { config: { ...configOf(proposal, draft) } } : {}),
    ...(place.projectId
      ? { projectId: place.projectId }
      : {
          newProject: {
            name: place.projectName.trim(),
            slug: slugOf(place.projectName),
            gitWriteMode: place.writeMode,
          },
        }),
    ...(place.projectId && place.environmentId
      ? { environmentId: place.environmentId }
      : {
          newEnvironment: {
            name: place.environmentName,
            deployEachPush: place.deployEachPush,
          },
        }),
    ...(secrets.length ? { secrets } : {}),
  };
}

/** A project's identifier made from its name: empty when the name has no letter to start with. */
export function slugOf(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/**
 * The variables of a pasted `.env`: `NAME=value` lines, `export` and comments allowed, a value
 * between quotes over several lines too. Names that no container takes are left out and counted.
 */
export function readEnvFile(text: string): {
  readonly values: ReadonlyMap<string, string>;
  readonly refused: number;
} {
  const values = new Map<string, string>();
  let refused = 0;
  const pattern =
    /^[ \t]*(?:export[ \t]+)?([^\s=#]+)[ \t]*=[ \t]*(?:"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|([^\r\n]*))/gm;
  for (const match of text.matchAll(pattern)) {
    // Of the three ways to write a value, the others did not match.
    const [, name = '', double, single, bare = ''] = match as readonly (string | undefined)[];
    if (!VARIABLE_NAME.test(name)) {
      refused++;
      continue;
    }
    values.set(
      name,
      double === undefined
        ? (single ?? bare.replace(/(?:^|\s)#.*$/, '').trim())
        : double.replace(/\\([\s\S])/g, (escaped, char: string) => ESCAPES[char] ?? escaped),
    );
  }
  return { values, refused };
}
const ESCAPES: Readonly<Partial<Record<string, string>>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
  $: '$',
};

/**
 * Fills in the values of a `.env`: those the application asks for, and the others as secrets it
 * did not name. An empty value answers nothing, and a database chosen stays.
 */
export function fillIn(
  variables: readonly DraftVariable[],
  values: ReadonlyMap<string, string>,
  own = true,
): readonly DraftVariable[] {
  const known = new Set(variables.map(({ name }) => name));
  const filled = variables.map((variable) => {
    const value = values.get(variable.name);
    if (!value || variable.source === 'database') return variable;
    return { ...variable, value, source: variable.source === 'out' ? 'secret' : variable.source };
  });
  if (!own) return filled;
  const others = [...values].filter(([name, value]) => value && !known.has(name));
  return [
    ...filled,
    ...others.map(([name, value]) => ({ ...emptyVariable(name), value, added: true })),
  ];
}
