/**
 * Which directories of a repository are applications (ADR 0039, section 1). Pure: the caller lists
 * the repository's files and reads the few this answers. Everything here is hostile input: nothing
 * is trusted but the bounds below, and a name the schema refuses is left out, never corrected.
 */

export const CONFIG_FILE = 'shipkeep.yml';
/** Directories below the root. */
const MAX_DEPTH = 4;
const MAX_CANDIDATES = 20;
const MAX_DOCKERFILES = 5;
const MAX_CONTEXT = 255;

export type Language = keyof typeof LANGUAGES;

interface LanguageFiles {
  /** What makes a directory an application of that language. */
  readonly manifests: readonly (string | RegExp)[];
  /** What Railpack takes too. Below the root these are more often a script than an application. */
  readonly sources?: readonly string[];
}

/**
 * What Railpack reads to choose a language, in its own order: the first that matches wins
 * (v0.43.0, core/providers). Languages it knows and Shipkeep does not propose yet are here as well,
 * so that a repository is never taken for another language than the one Railpack will build.
 */
const LANGUAGES = {
  php: { manifests: ['composer.json'], sources: ['index.php'] },
  go: { manifests: ['go.mod', 'go.work'], sources: ['main.go'] },
  java: { manifests: ['pom.xml', 'gradlew'] },
  rust: { manifests: ['Cargo.toml'] },
  ruby: { manifests: ['Gemfile'] },
  elixir: { manifests: ['mix.exs'] },
  python: {
    manifests: ['requirements.txt', 'pyproject.toml', 'Pipfile'],
    sources: ['main.py', 'app.py', 'start.py', 'bot.py', 'hello.py', 'server.py'],
  },
  deno: { manifests: ['deno.json', 'deno.jsonc'] },
  dotnet: { manifests: [/\.csproj$/] },
  node: { manifests: ['package.json'] },
} as const satisfies Record<string, LanguageFiles>;

/** Where the names of an application's variables are, the first found. */
const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.template', '.env.dist', 'env.example'];
const DOCKERFILE = /^(?:Dockerfile(?:\.[A-Za-z0-9_-]{1,40})?|[A-Za-z0-9_-]{1,40}\.[Dd]ockerfile)$/;
/** Directories that hold the Dockerfile of the one above them. */
const DOCKERFILE_HOLDERS = new Set(['docker', 'deploy', 'build', 'infra']);
/** Directories whose files are not the repository's own applications. */
const IGNORED =
  /^(?:\..*|node_modules|vendor|dist|tests?|__tests__|e2e|examples?|samples?|fixtures?|testdata)$/i;
/** One part of a path that `build.context` and `build.dockerfile` take (SPEC 2.2). */
const PATH_PART = /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;

export interface Candidate {
  /** From the repository's root, empty for the root itself. */
  readonly directory: string;
  /** Whether it has a `shipkeep.yml` already, which is then used as it is. */
  readonly configured: boolean;
  /** Its Dockerfiles, from `directory`; the one named `Dockerfile` first. */
  readonly dockerfiles: readonly string[];
  /** The language Railpack would build it as. */
  readonly language: Language | null;
  /** The names of its own files that say how it starts. */
  readonly files: readonly string[];
  /** The example of its environment. */
  readonly envExample: string | null;
}

export interface Survey {
  /** The nearest to the root first. */
  readonly candidates: readonly Candidate[];
  /** Applications found beyond those, or in a directory that `shipkeep.yml` cannot name. */
  readonly leftOut: number;
  /** A Compose file was seen, which nothing deploys yet (M3.8). */
  readonly compose: boolean;
}

/** What one directory holds, of the names that matter. */
interface Directory {
  readonly names: Set<string>;
  readonly dockerfiles: string[];
}

/**
 * The application of a directory the user typed, wherever it is: beyond those listed, or deeper.
 * Undefined when the directory holds none, or has a name `shipkeep.yml` cannot hold.
 */
export function candidateAt(files: Iterable<string>, directory: string): Candidate | undefined {
  if (!nameable(directory)) return undefined;
  const prefix = directory === '' ? '' : `${directory}/`;
  const own = function* (): Generator<string> {
    for (const path of files) if (path.startsWith(prefix)) yield path.slice(prefix.length);
  };
  const found = surveyRepository(own()).candidates.find((candidate) => candidate.directory === '');
  return found && { ...found, directory };
}

/** `files` are the paths of the repository's regular files, never of a link or a submodule. */
export function surveyRepository(files: Iterable<string>): Survey {
  const directories = new Map<string, Directory>();
  const at = (path: string): Directory => {
    const known = directories.get(path);
    if (known) return known;
    const made: Directory = { names: new Set(), dockerfiles: [] };
    directories.set(path, made);
    return made;
  };
  let compose = false;
  for (const path of files) {
    const parts = path.split('/');
    const name = parts.pop() ?? '';
    if (parts.length > MAX_DEPTH || parts.some((part) => !part || IGNORED.test(part))) continue;
    compose ||= /^(?:docker-)?compose\.ya?ml$/.test(name);
    if (DOCKERFILE.test(name)) {
      const holder = parts.at(-1);
      if (holder !== undefined && DOCKERFILE_HOLDERS.has(holder))
        at(parts.slice(0, -1).join('/')).dockerfiles.push(`${holder}/${name}`);
      else at(parts.join('/')).dockerfiles.push(name);
    } else if (interesting(name)) at(parts.join('/')).names.add(name);
  }

  const found = [...directories].flatMap(([directory, content]) => {
    const candidate = candidateOf(directory, content);
    return candidate ? [candidate] : [];
  });
  const usable = found
    .filter((candidate) => nameable(candidate.directory))
    .sort((a, b) => depth(a.directory) - depth(b.directory) || (a.directory < b.directory ? -1 : 1))
    .slice(0, MAX_CANDIDATES);
  return { candidates: usable, leftOut: found.length - usable.length, compose };
}

function candidateOf(directory: string, { names, dockerfiles }: Directory): Candidate | null {
  const root = directory === '';
  const configured = names.has(CONFIG_FILE);
  const application = Object.values<LanguageFiles>(LANGUAGES).some(
    ({ manifests, sources = [] }) => has(names, manifests) || (root && has(names, sources)),
  );
  if (!configured && !dockerfiles.length && !application) return null;
  const languages = Object.entries<LanguageFiles>(LANGUAGES) as [Language, LanguageFiles][];
  return {
    directory,
    configured,
    dockerfiles: [...dockerfiles].sort(byPlainName).slice(0, MAX_DOCKERFILES),
    language:
      languages.find(
        ([, { manifests, sources = [] }]) => has(names, manifests) || has(names, sources),
      )?.[0] ?? null,
    files: [...names].filter((name) => !ENV_EXAMPLES.includes(name)).sort(),
    envExample: ENV_EXAMPLES.find((name) => names.has(name)) ?? null,
  };
}

/** `Dockerfile` itself, then the ones beside it, then those of a directory of their own. */
function byPlainName(a: string, b: string): number {
  const rank = (path: string): number =>
    (path.endsWith('Dockerfile') ? 0 : 1) + (path.includes('/') ? 2 : 0);
  return rank(a) - rank(b) || (a < b ? -1 : 1);
}

function interesting(name: string): boolean {
  return (
    name === CONFIG_FILE ||
    name === 'manage.py' ||
    name === 'index.js' ||
    name === 'index.ts' ||
    ENV_EXAMPLES.includes(name) ||
    Object.values<LanguageFiles>(LANGUAGES).some(
      ({ manifests, sources }) =>
        matches(name, manifests) || (sources !== undefined && matches(name, sources)),
    )
  );
}

function has(names: ReadonlySet<string>, wanted: readonly (string | RegExp)[]): boolean {
  return wanted.some((one) =>
    typeof one === 'string' ? names.has(one) : [...names].some((name) => one.test(name)),
  );
}

function matches(name: string, wanted: readonly (string | RegExp)[]): boolean {
  return wanted.some((one) => (typeof one === 'string' ? one === name : one.test(name)));
}

function nameable(directory: string): boolean {
  return (
    directory === '' ||
    (directory.length <= MAX_CONTEXT && directory.split('/').every((part) => PATH_PART.test(part)))
  );
}

function depth(directory: string): number {
  return directory === '' ? 0 : directory.split('/').length;
}
