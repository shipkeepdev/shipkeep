import { Injectable, Logger } from '@nestjs/common';

import {
  agentArchive,
  type AgentArchitecture,
  releaseFile,
  type ReleaseVersion,
} from '../domain/agent-upgrade';
import type { AgentRelease, AgentReleases } from '../application/ports';

import {
  downloadReleaseFile,
  fetchRelease,
  isSigstoreBundle,
  MAX_SIGSTORE_BUNDLE,
  MAX_RELEASE_REDIRECTS,
  readFailure,
  type ReleaseGet,
} from './github-release-files';

export const RELEASE_LIMITS = {
  timeoutMs: 20_000,
  maxRedirects: MAX_RELEASE_REDIRECTS,
  /** `checksums.txt` lists a few dozen archives: about 3 KiB today. */
  checksumsBytes: 64 * 1024,
  bundleBytes: MAX_SIGSTORE_BUNDLE,
} as const;

const CHECKSUM_LINE = /^([0-9a-f]{64}) {2}(\S+)$/;

/**
 * Reads an agent release from GitHub (ADR 0028): the archive's SHA-256 from the release's
 * `checksums.txt`, and its Sigstore bundle. Only HTTPS, only GitHub's release hosts, redirects
 * included, and bounded sizes. Nothing here is trusted: the agent verifies the archive against
 * the bundle and the bundle against Sigstore's root, offline.
 */
@Injectable()
export class GithubAgentReleases implements AgentReleases {
  private readonly logger = new Logger(GithubAgentReleases.name);

  constructor(private readonly get: ReleaseGet = fetchRelease) {}

  async find(
    version: ReleaseVersion,
    architecture: AgentArchitecture,
  ): Promise<AgentRelease | null> {
    const archive = agentArchive(version, architecture);
    try {
      const checksums = await this.download(
        releaseFile(version, 'checksums.txt'),
        RELEASE_LIMITS.checksumsBytes,
      );
      const sha256 = digestOf(new TextDecoder().decode(checksums), archive.name);
      const bundle = await this.download(
        releaseFile(version, `${archive.name}.sigstore.json`),
        RELEASE_LIMITS.bundleBytes,
      );
      if (!sha256 || !isSigstoreBundle(bundle)) {
        this.logger.warn({ version: version.text, architecture }, 'agent release incomplete');
        return null;
      }
      return { url: archive.url, sha256, bundleJson: bundle };
    } catch (error: unknown) {
      // Only the kind of failure is logged: an error from the network carries no secret, but
      // nothing GitHub sent is repeated either.
      this.logger.warn(
        { version: version.text, architecture, failure: readFailure(error) },
        'agent release unavailable',
      );
      return null;
    }
  }

  private download(address: string, limit: number): Promise<Uint8Array> {
    return downloadReleaseFile(this.get, address, limit, RELEASE_LIMITS.timeoutMs);
  }
}

/** The digest `checksums.txt` lists for `name`, once and only once; null otherwise. */
export function digestOf(checksums: string, name: string): string | null {
  const digests = checksums
    .split('\n')
    .map((line) => CHECKSUM_LINE.exec(line.replace(/\r$/, '')))
    .filter((match) => match?.[2] === name)
    .map((match) => match?.[1]);
  return digests.length === 1 ? (digests[0] ?? null) : null;
}
