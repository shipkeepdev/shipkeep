import { compareVersions, parseReleaseVersion } from '../../fleet/domain/agent-upgrade';

import { type DatabaseEngine, ENGINES } from './engine-catalogue';

/** What the processor of a server has, as its agent reports it. */
export type CpuFeature = 'avx' | 'armv8.2-a';
const FEATURE_NAMES: Readonly<Record<CpuFeature, string>> = {
  avx: 'AVX',
  'armv8.2-a': 'ARMv8.2-A',
};

/**
 * What an image of the catalogue needs of its server, beside room (ADR 0038, section 2). It is kept
 * with the image's digest: the next image may need something else.
 */
export interface ImageRequirements {
  /** The digest of the image that these were read in: a test fails when the image moves without them. */
  readonly readIn: string;
  /** By architecture, what it was built for: without it, the engine dies as it starts. */
  readonly processor?: Readonly<Record<'amd64' | 'arm64', CpuFeature>>;
  /**
   * The kernels on which it exits as it starts, both ends included, as the image itself checks. It
   * looks at the version that its distribution built the kernel from, when that one says it.
   */
  readonly refusedKernels?: { readonly first: string; readonly last: string };
}

/** Why an image cannot run on a server: one of a closed list, and in words that follow its name. */
export interface Unfit {
  readonly reason: 'processor' | 'kernel';
  readonly why: string;
}

/**
 * Why that image cannot run on a server; undefined when nothing the server reported says so.
 * `software` names the engine and its version.
 */
export function unfit(
  { processor, refusedKernels }: ImageRequirements,
  software: { readonly name: string; readonly major: string },
  facts: Readonly<Record<string, unknown>>,
): Unfit | undefined {
  const { name, major } = software;
  const needed = processor?.[facts['architecture'] === 'arm64' ? 'arm64' : 'amd64'];
  const features = text(facts['cpu_features']).split(',');
  if (needed && !features.includes(needed))
    return {
      reason: 'processor',
      why: `has a processor without ${FEATURE_NAMES[needed]}, which ${name} needs`,
    };
  if (!refusedKernels) return undefined;
  const reported = text(facts['kernel_version']);
  const kernel = numbers(text(facts['kernel_upstream_version'])) ?? numbers(reported);
  const { first, last } = refusedKernels;
  const [from, to] = [numbers(first), numbers(last)];
  if (!kernel || !from || !to) return undefined;
  if (compareVersions(kernel, from) < 0 || compareVersions(kernel, to) > 0) return undefined;
  return {
    reason: 'kernel',
    why: `runs the kernel ${reported}, on which ${name} ${major} does not start: it refuses those from ${first} to ${last}. Start the server on another one`,
  };
}

/** The same for a database, by the image the catalogue has for its engine and version. */
export function unfitFor(
  database: { readonly engine: string; readonly major: string },
  facts: Readonly<Record<string, unknown>>,
  engines: readonly DatabaseEngine[] = ENGINES,
): (Unfit & { readonly image: string }) | undefined {
  const engine = engines.find(({ id }) => id === database.engine);
  const version = engine?.versions.find(({ major }) => major === database.major);
  if (!engine || !version?.requires) return undefined;
  const found = unfit(version.requires, { name: engine.name, major: version.major }, facts);
  return found && { ...found, image: version.image };
}

const text = (fact: unknown) => (typeof fact === 'string' ? fact : '');

/** The three numbers that start a kernel's version; null for what has none, which is refused nothing. */
const numbers = (version: string) =>
  parseReleaseVersion(/^\d{1,9}\.\d{1,9}\.\d{1,9}/.exec(version)?.[0]);
