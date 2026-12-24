import { compareVersions, parseReleaseVersion } from '../../fleet/domain/agent-upgrade';

/** The last release whose agent does not know `dockerfile_stage`: it would build the last stage. */
const LAST_WITHOUT_STAGES = parseReleaseVersion('0.1.0-beta.10');

/**
 * Whether an agent of this version builds the stage `build.target` names (ADR 0030). An older one
 * ignores the field and answers another image, so it is asked for none. A development build does: it
 * is newer than any release that does not.
 */
export function buildsStages(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    version === null ||
    LAST_WITHOUT_STAGES === null ||
    compareVersions(version, LAST_WITHOUT_STAGES) > 0
  );
}

/** Why the deployment stops before its build, and what to do about it. */
export function stageNeedsUpgrade(server: string): string {
  return `The agent of ${server} is too old for build.target: it would build the Dockerfile's last stage. Upgrade it under Servers, then deploy again.`;
}
