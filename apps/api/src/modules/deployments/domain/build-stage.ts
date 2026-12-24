import { compareVersions, parseReleaseVersion } from '../../fleet/domain/agent-upgrade';

/** The last release whose agent does not know `dockerfile_stage`: it would build the last stage. */
const LAST_WITHOUT_STAGES = parseReleaseVersion('0.1.0-beta.10');

/** What `git describe` adds to a tag for a later commit, then for uncommitted changes. */
const DESCRIBED = /^v?(.+?)(-[1-9][0-9]*-g[0-9a-f]{4,40})?(?:-dirty)?$/;

/** A build that names no release: `dev`, or its commit alone. */
const UNTAGGED = /^(?:dev|[0-9a-f]{7,40}(?:-dirty)?)$/;

/**
 * Whether an agent of this version builds the stage `build.target` names (ADR 0030). An older one
 * ignores the field and answers another image, so it is asked for none.
 *
 * An installer built from the sources stamps what `git describe` says (deploy/build-installer.sh):
 * the tag, or the tag and the commits since. A build that names no release is a developer's own,
 * and is trusted to be recent. Any other text is not.
 */
export function buildsStages(agentVersion: unknown): boolean {
  if (typeof agentVersion !== 'string' || agentVersion.length > 100) return false;
  if (LAST_WITHOUT_STAGES === null) return false;
  if (UNTAGGED.test(agentVersion)) return true;
  const described = DESCRIBED.exec(agentVersion);
  const release = parseReleaseVersion(described?.[1]);
  if (release === null) return false;
  const order = compareVersions(release, LAST_WITHOUT_STAGES);
  return order > 0 || (order === 0 && described?.[2] !== undefined);
}

/** Why the deployment stops before its build, and what to do about it. */
export function stageNeedsUpgrade(server: string): string {
  return `The agent of ${server} is too old for build.target: it would build the Dockerfile's last stage. Upgrade it under Servers, then deploy again.`;
}
