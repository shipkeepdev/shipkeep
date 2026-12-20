import { Injectable, Logger } from '@nestjs/common';

import type { ControlPlaneReleases } from '../application/ports';
import { parseReleaseVersion, releaseFile, type ReleaseVersion } from '../domain/agent-upgrade';
import { controlPlaneBundle, type ControlPlaneRelease } from '../domain/control-plane-upgrade';

import {
  downloadReleaseFile,
  fetchRelease,
  isSigstoreBundle,
  MAX_SIGSTORE_BUNDLE,
  readAnswer,
  readFailure,
  type ReleaseGet,
  ReleaseReadError,
} from './github-release-files';

/** The newest 30 releases: the next one is among them. */
const LIST = new URL('https://api.github.com/repos/shipkeepdev/shipkeep/releases?per_page=30');
const HEADERS = {
  accept: 'application/vnd.github+json',
  'user-agent': 'shipkeep',
  'x-github-api-version': '2022-11-28',
} as const;

export const CONTROL_PLANE_RELEASE_LIMITS = {
  /** A release is about 50 KiB there, with its 22 files and its notes: 30 are 1.5 MiB. */
  listBytes: 4 * 1024 * 1024,
  listMs: 20_000,
  /** Shorter than the browser waits for the request that needs it. */
  signatureMs: 10_000,
  /** GitHub answers 60 anonymous requests an hour from one address: this asks for one. */
  keepMs: 60 * 60_000,
  /** A GitHub that could not be read is asked again after this long. */
  retryMs: 5 * 60_000,
  /** How long a page waits for GitHub. The read goes on without it, for the next one. */
  waitMs: 3_000,
} as const;

/**
 * The releases of the control plane, from GitHub's API (ADR 0028, section 3). The answer is kept in
 * memory, and one read at a time serves everybody. Nothing of it is trusted, repeated or logged: a
 * release is the version its tag names and the names of its files, and its signature is checked by
 * the agent of the machine, offline.
 */
@Injectable()
export class GithubControlPlaneReleases implements ControlPlaneReleases {
  private readonly logger = new Logger(GithubControlPlaneReleases.name);
  private known: { releases: readonly ControlPlaneRelease[] | null; until: number } | undefined;
  private reading: Promise<readonly ControlPlaneRelease[] | null> | undefined;

  constructor(
    private readonly get: ReleaseGet = fetchRelease,
    private readonly clock: () => number = Date.now,
    private readonly waitMs: number = CONTROL_PLANE_RELEASE_LIMITS.waitMs,
  ) {}

  async list(): Promise<readonly ControlPlaneRelease[] | null> {
    if (this.known && this.clock() < this.known.until) return this.known.releases;
    this.reading ??= this.read().finally(() => {
      this.reading = undefined;
    });
    return atMost(this.reading, this.waitMs);
  }

  async signature(version: ReleaseVersion): Promise<Uint8Array | null> {
    try {
      const bundle = await downloadReleaseFile(
        this.get,
        releaseFile(version, `${controlPlaneBundle(version)}.sigstore.json`),
        MAX_SIGSTORE_BUNDLE,
        CONTROL_PLANE_RELEASE_LIMITS.signatureMs,
      );
      if (isSigstoreBundle(bundle)) return bundle;
      this.logger.warn({ version: version.text }, 'control plane release incomplete');
    } catch (error: unknown) {
      this.logger.warn(
        { version: version.text, failure: readFailure(error) },
        'control plane release unavailable',
      );
    }
    return null;
  }

  /** Never rejects: a GitHub that cannot be read is an answer too, kept for less time. */
  private async read(): Promise<readonly ControlPlaneRelease[] | null> {
    let releases: readonly ControlPlaneRelease[] | null = null;
    try {
      const signal = AbortSignal.timeout(CONTROL_PLANE_RELEASE_LIMITS.listMs);
      // No redirect: a 3xx is a failure like any other answer but 200.
      const response = await this.get(LIST, signal, HEADERS);
      const body = await readAnswer(response, CONTROL_PLANE_RELEASE_LIMITS.listBytes, signal);
      releases = releasesOf(new TextDecoder().decode(body));
    } catch (error: unknown) {
      this.logger.warn({ failure: readFailure(error) }, 'control plane releases unavailable');
    }
    const { keepMs, retryMs } = CONTROL_PLANE_RELEASE_LIMITS;
    this.known = { releases, until: this.clock() + (releases ? keepMs : retryMs) };
    return releases;
  }
}

/** `work`, or null once it took longer than a page waits. */
async function atMost<T>(work: Promise<T>, waitMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
    }, waitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The releases that can be installed, from GitHub's list; an entry that is not one is left out. */
export function releasesOf(body: string): readonly ControlPlaneRelease[] {
  let list: unknown;
  try {
    list = JSON.parse(body);
  } catch {
    throw new ReleaseReadError('json');
  }
  if (!Array.isArray(list)) throw new ReleaseReadError('json');
  return list.flatMap((entry: unknown): ControlPlaneRelease[] => {
    if (!isObject(entry) || entry['draft'] !== false) return [];
    const tag = entry['tag_name'];
    const version =
      typeof tag === 'string' && tag.startsWith('v') ? parseReleaseVersion(tag.slice(1)) : null;
    const files = entry['assets'];
    if (!version || !Array.isArray(files)) return [];
    // A file whose upload was cut short is listed too, in another state.
    const uploaded = new Set(
      files.flatMap((file: unknown) =>
        isObject(file) && file['state'] === 'uploaded' ? [file['name']] : [],
      ),
    );
    const bundle = controlPlaneBundle(version);
    if (!uploaded.has(bundle) || !uploaded.has(`${bundle}.sigstore.json`)) return [];
    return [
      { version, prerelease: version.prerelease.length > 0 || entry['prerelease'] !== false },
    ];
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
