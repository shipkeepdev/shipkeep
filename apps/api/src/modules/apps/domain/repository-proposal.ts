import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { validateShipkeepConfig } from '@shipkeep/config-schema';

import { dockerfileFacts } from './dockerfile-facts';
import { type Candidate, CONFIG_FILE, type Language } from './repository-survey';

/**
 * The `shipkeep.yml` proposed for a repository that has none (ADR 0039, section 1). Pure: the
 * caller gives the text of the few files that `filesToRead` names. What they do not say is left
 * empty, to be asked. No value of theirs is repeated but ports, volume paths and variable names.
 */

const MAX_VARIABLES = 100;
const MAX_VARIABLE_LENGTH = 128;
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;
/** What the agent mounts beside a read-only root's own (SPEC 2.2). */
const MAX_VOLUMES = 15;

/**
 * The languages proposed without a Dockerfile: those the agent's own tests build with the Railpack
 * it pins. The port is the usual one of the language, and `variable` says whether what Railpack
 * starts reads `PORT` (its PHP server always listens on 80).
 */
const BUILT: Partial<Record<Language, { readonly port: number; readonly variable: boolean }>> = {
  node: { port: 3000, variable: true },
  python: { port: 8000, variable: true },
  go: { port: 8080, variable: true },
  php: { port: 80, variable: false },
};
/** What gives a Node.js application a start command that its package.json does not have. */
const STARTED_BY_RAILPACK = [
  'nuxt',
  '@sveltejs/kit',
  '@tanstack/react-start',
  '@tanstack/solid-start',
  // Static sites, which Railpack serves itself once they are built.
  'vite',
  'astro',
  'react-scripts',
  '@angular/cli',
];

interface ProposedBuild {
  readonly type: 'dockerfile' | 'railpack';
  readonly context?: string;
  readonly dockerfile?: string;
}

export interface Proposal {
  readonly name: string;
  /** Where the file goes, from the repository's root. */
  readonly configPath: string;
  /** Null when nothing here can be built: neither a Dockerfile nor a language proposed yet. */
  readonly build: ProposedBuild | null;
  /** The Dockerfiles to choose from, when none is the obvious one. */
  readonly dockerfiles: readonly string[];
  readonly language: Language | null;
  /** The ports found: one is proposed, several are a choice, none is a question. */
  readonly ports: readonly number[];
  /** Whether `env.PORT` goes with `run.port`. */
  readonly portVariable: boolean;
  /** Whether nothing says how the application starts, so that `run.command` is asked. */
  readonly commandUnknown: boolean;
  /** The names the example of its environment lists, never their values. */
  readonly variables: readonly string[];
  /** The paths its image keeps data at. */
  readonly volumes: readonly string[];
  /** Names and paths that `shipkeep.yml` cannot hold. */
  readonly leftOut: number;
}

/** The files a proposal needs, from the repository's root. */
export function filesToRead(candidate: Candidate, dockerfile = chosen(candidate)): string[] {
  const own = [
    dockerfile,
    !dockerfile && candidate.language === 'node' ? 'package.json' : null,
    candidate.envExample,
  ];
  return own.flatMap((name) => (name ? [within(candidate.directory, name)] : []));
}

/**
 * `texts` holds the files of `filesToRead` that could be read, by their path. `repository` is its
 * name, without its owner.
 */
export function proposalFor(
  candidate: Candidate,
  repository: string,
  texts: ReadonlyMap<string, string>,
  dockerfile = chosen(candidate),
): Proposal {
  const text = (name: string | null): string | undefined =>
    name === null ? undefined : texts.get(within(candidate.directory, name));
  const { names, refused } = variableNames(text(candidate.envExample) ?? '');
  const context = candidate.directory ? { context: candidate.directory } : {};
  const common = {
    name: applicationName(candidate.directory.split('/').at(-1) || repository),
    configPath: within(candidate.directory, CONFIG_FILE),
    language: candidate.language,
    dockerfiles: dockerfile ? [] : candidate.dockerfiles,
  };
  if (candidate.dockerfiles.length) {
    const facts = dockerfileFacts(text(dockerfile) ?? '');
    const volumes = facts.volumes.filter(mountable).slice(0, MAX_VOLUMES);
    return {
      ...common,
      build: { type: 'dockerfile', ...context, ...(dockerfile ? { dockerfile } : {}) },
      ports: facts.unknownPort ? [] : facts.ports,
      portVariable: false,
      commandUnknown: false,
      variables: names,
      volumes,
      leftOut: refused + facts.volumes.length - volumes.length,
    };
  }
  const built = candidate.language ? BUILT[candidate.language] : undefined;
  return {
    ...common,
    build: built ? { type: 'railpack', ...context } : null,
    ports: built ? [built.port] : [],
    portVariable: built?.variable ?? false,
    commandUnknown: built !== undefined && !starts(candidate, text('package.json')),
    // PORT is written beside run.port, and asked nowhere else.
    variables: built?.variable ? names.filter((name) => name !== 'PORT') : names,
    volumes: [],
    leftOut: refused,
  };
}

/**
 * The file as it is first shown: every variable a secret, since what is written in a repository
 * stays in its history (ADR 0039). Without a port of its own to propose, it has none yet. With an
 * automatic address, it answers without a domain of its own.
 */
export function configOf(
  proposal: Proposal,
  port = proposal.ports.length === 1 ? proposal.ports[0] : undefined,
): ShipkeepConfig {
  const names = new Set<string>();
  const volumes = proposal.volumes.map((path) => {
    const base = applicationName(path.split('/').filter(Boolean).at(-1) ?? 'data').slice(0, 36);
    let name = base;
    for (let index = 2; names.has(name); index++) name = `${base}-${String(index)}`;
    names.add(name);
    return { name, path };
  });
  return {
    version: 1,
    name: proposal.name,
    ...(proposal.build ? { build: { ...proposal.build } } : {}),
    ...(port === undefined ? {} : { run: { port } }),
    ...(port !== undefined && proposal.portVariable ? { env: { PORT: String(port) } } : {}),
    ...(proposal.variables.length ? { secrets: [...proposal.variables] } : {}),
    ...(volumes.length ? { volumes } : {}),
    auto_domain: true,
  };
}

/** The Dockerfile proposed: the one of that name, or the only one. */
function chosen({ dockerfiles }: Candidate): string | null {
  return dockerfiles.length === 1 || dockerfiles[0] === 'Dockerfile'
    ? (dockerfiles[0] ?? null)
    : null;
}

/** Whether Railpack finds a start command by itself, as v0.43.0 looks for one. */
function starts(candidate: Candidate, manifest: string | undefined): boolean {
  const files = new Set(candidate.files);
  switch (candidate.language) {
    case 'node': {
      if (files.has('index.js') || files.has('index.ts')) return true;
      // Unread, it is not said to lack anything.
      if (manifest === undefined) return true;
      const value = objectOf(manifest);
      const packages = { ...record(value['devDependencies']), ...record(value['dependencies']) };
      return (
        filled(record(value['scripts'])['start']) ||
        filled(value['main']) ||
        STARTED_BY_RAILPACK.some((name) => Object.hasOwn(packages, name))
      );
    }
    case 'python':
      return ['main.py', 'app.py', 'start.py', 'bot.py', 'hello.py', 'server.py', 'manage.py'].some(
        (name) => files.has(name),
      );
    default:
      return true;
  }
}

/** The names a `.env` file sets. Its values are skipped, those over several lines included. */
function variableNames(text: string): { names: string[]; refused: number } {
  const names = new Set<string>();
  const refused = new Set<string>();
  let quote = '';
  for (const line of text.split('\n')) {
    if (quote) {
      if (line.includes(quote)) quote = '';
      continue;
    }
    const equals = line.indexOf('=');
    const name = line
      .slice(0, Math.max(equals, 0))
      .trim()
      .replace(/^export\s+/, '');
    if (!name || name.startsWith('#')) continue;
    const value = line.slice(equals + 1).trim();
    const opened = value[0] === '"' || value[0] === "'" ? value[0] : '';
    if (opened && !value.includes(opened, 1)) quote = opened;
    if (VARIABLE.test(name) && name.length <= MAX_VARIABLE_LENGTH && names.size < MAX_VARIABLES)
      names.add(name);
    else if (!names.has(name)) refused.add(name);
  }
  return { names: [...names], refused: refused.size };
}

/** A name that `shipkeep.yml` takes, close to the one given: `^[a-z][a-z0-9-]{1,38}[a-z0-9]$`. */
export function applicationName(from: string): string {
  const words = from
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-');
  const lettered = /^[a-z]/.test(words) ? words : `app-${words}`;
  const long = lettered.length < 3 ? `${lettered}-app` : lettered;
  return long.slice(0, 40).replace(/-+$/, '');
}

function mountable(path: string): boolean {
  const config = {
    version: 1,
    name: 'app',
    build: { type: 'dockerfile' },
    run: { port: 80 },
    volumes: [{ name: 'data', path }],
  } satisfies ShipkeepConfig;
  return validateShipkeepConfig(config).ok;
}

function within(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

function objectOf(text: string): Record<string, unknown> {
  try {
    return record(JSON.parse(text));
  } catch {
    return {};
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function filled(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}
