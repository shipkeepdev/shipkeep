import { compareVersions, parseReleaseVersion } from './agent-upgrade';

/** The last release whose agent does not know `RemoveImage` (ADR 0030, #217). */
const LAST_AGENT_WITHOUT_IMAGE_REMOVAL = parseReleaseVersion('0.1.0-beta.3');

/**
 * Whether an agent of this version removes an image. `dev` is one built from source, as development
 * and the tests run it; no server installed from a release reports it.
 */
export function removesImages(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    agentVersion === 'dev' ||
    (version !== null &&
      LAST_AGENT_WITHOUT_IMAGE_REMOVAL !== null &&
      compareVersions(version, LAST_AGENT_WITHOUT_IMAGE_REMOVAL) > 0)
  );
}

/**
 * How long an image that was asked to go is left alone. The answer may be that something on the
 * server still uses it, which the next deployment would only hear again.
 */
export const REMOVAL_RETRY_MS = 24 * 3600_000;

/** An image as a node was asked to pull it, and when it was last asked to remove it. */
export interface HeldImage {
  readonly nodeId: string;
  /** Repository and digest, as `PullImage` names them. */
  readonly reference: string;
  readonly removalAskedAt: Date | null;
}

/** Whether its node may be asked to remove it now, as far as the last removal goes. */
export function removalDue({ removalAskedAt }: HeldImage, now: Date): boolean {
  return removalAskedAt === null || now.getTime() - removalAskedAt.getTime() >= REMOVAL_RETRY_MS;
}

const PINNED = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
/** What the agent takes at most. */
const MAX_REFERENCE = 512;

/** Whether a node that is asked to pull this reference may hold it: its agent refuses any other. */
export function pinnedByDigest(reference: string): boolean {
  return reference.length <= MAX_REFERENCE && PINNED.test(reference);
}
