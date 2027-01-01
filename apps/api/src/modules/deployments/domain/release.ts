import type { ShipkeepConfig } from '@shipkeep/config-schema';
import {
  ConflictError,
  type Deployment,
  type DeploymentPlan,
  type DeploymentState,
  InvalidInputError,
  isFinished,
} from '@shipkeep/domain';

import { type ImageReference, parseImageReference } from './image-reference';

/** An immutable snapshot of an application's configuration and image (SPEC 1, 4). */
export interface Release {
  readonly id: string;
  readonly organizationId: string;
  readonly applicationId: string;
  /** 1, 2, 3... per application, in creation order. */
  readonly number: number;
  readonly image: string;
  /** Recorded once when the pipeline resolves the image (M3.4c); null until then. */
  readonly imageDigest: string | null;
  readonly config: ShipkeepConfig;
  readonly configSha: string;
  /** The commit a Git application's configuration was read from; null for an image one. */
  readonly commitSha: string | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

/**
 * `rotation`: what serves, deployed again to get the new password of a database (ADR 0038).
 * `restore`: what serves, deployed again after a restore of data it uses: by the system when its
 * database moved out of its reach, by a person when its volumes are restored.
 */
export const DEPLOYMENT_TRIGGERS = [
  'manual',
  'webhook',
  'rollback',
  'rotation',
  'restore',
] as const;
export type DeploymentTrigger = (typeof DEPLOYMENT_TRIGGERS)[number];

/** A deployment row: the SPEC 5.1 aggregate plus what it deploys and who asked. */
export interface DeploymentRecord extends Deployment {
  readonly organizationId: string;
  readonly applicationId: string;
  readonly releaseId: string;
  readonly trigger: DeploymentTrigger;
  readonly actorId: string | null;
}

/** What a new release needs from the application's current configuration. */
export interface ReleaseDraft {
  readonly image: string;
  readonly plan: DeploymentPlan;
  /** Secret names the release injects; all must be set before it is queued (SPEC 2.2). */
  readonly secrets: readonly string[];
}

/**
 * An image application's release pulls its image. A Git application with a Dockerfile builds it
 * first (ADR 0030): `built.repository` is the application's repository in the installation's
 * registry, and the release's image is that repository with the release's number as its tag,
 * which the store sets once the number is known.
 */
export function releaseDraft(
  config: ShipkeepConfig,
  built?: { readonly repository: string },
): ReleaseDraft {
  const secrets = [...new Set(config.secrets ?? [])].sort();
  const plan = { release: config.release !== undefined, ...strategy(config) };
  if (config.build?.type === 'image' && config.build.image)
    return { image: config.build.image, plan: { build: false, ...plan }, secrets };
  if (config.build && config.build.type !== 'image' && built)
    return { image: built.repository, plan: { build: true, ...plan }, secrets };
  throw new InvalidInputError(
    'unsupported_application_source',
    'Only image applications, and applications built from their repository, can be deployed.',
  );
}

/**
 * Whether the previous release stops before the new one starts (ADR 0038): when the configuration
 * asks for it, and always with volumes, which have one writer at a time.
 */
export function strategy(config: ShipkeepConfig): Pick<DeploymentPlan, 'recreate'> {
  return config.deploy?.strategy === 'recreate' || config.volumes?.length ? { recreate: true } : {};
}

/** The release image a build pushes: the repository, tagged with the release's number. */
export function builtImage(repository: string, number: number): string {
  return `${repository}:${String(number)}`;
}

/**
 * A path inside the repository as the agent reads it (ADR 0030): `.` segments and empty ones
 * dropped, so `./api/` is `api` and `.` is the root. The schema already refuses `..`.
 */
export function repositoryPath(path: string | undefined): string {
  return (path ?? '')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

/** Rejects a deployment whose referenced secrets are not all set; names are not secret. */
export function assertSecretsSet(required: readonly string[], set: readonly string[]): void {
  const available = new Set(set);
  const missing = required.filter((name) => !available.has(name));
  if (missing.length)
    throw new ConflictError(
      'secrets_missing',
      'Set the secrets the configuration references before deploying.',
      { missing },
    );
}

/**
 * A stop is a deployment of the release that runs, with a plan that starts nothing: the pipeline
 * only removes the routes and the replicas (SPEC 5.1). It needs no secret and no image.
 */
export function stopDraft(running: Release): ReleaseDraft {
  return { image: running.image, plan: { build: false, release: false, stop: true }, secrets: [] };
}

export function applicationNotRunning(): ConflictError {
  return new ConflictError(
    'application_not_running',
    'The application has no running replica to stop.',
  );
}

export function applicationRunning(): ConflictError {
  return new ConflictError(
    'application_running',
    'Stop the application before deleting it: it still has running replicas.',
  );
}

/**
 * A server has not confirmed yet that the application's containers and routes are gone (#474):
 * deleting it now could free a domain a route still serves.
 */
export function applicationCleanupPending(): ConflictError {
  return new ConflictError(
    'application_cleanup_pending',
    "A server has not confirmed yet that this application's containers and routes are gone; it has been asked to remove them. Retry in a moment, or remove that server.",
  );
}

/** A push whose applications stayed busy, or GitHub unavailable, for every attempt. */
export function pushGivenUp(): ConflictError {
  return new ConflictError(
    'push_given_up',
    'The push was tried again too many times without deploying.',
  );
}

/** `state` is finished for a `recreate` deployment that still puts the previous release back. */
export function deploymentInProgress(state?: DeploymentState): ConflictError {
  if (state && isFinished(state))
    return new ConflictError(
      'previous_release_restoring',
      'The last deployment did not succeed, and the previous release is being put back. Retry in a moment; if a server it runs on is lost, remove that server first.',
      { state },
    );
  return new ConflictError(
    'deployment_in_progress',
    'Another deployment of this application is still running.',
    state ? { state } : undefined,
  );
}

/**
 * A rollback deploys a new release copying an earlier one's pinned image and configuration, so the
 * pipeline, allocations and history work as for any release. The release command does not run
 * again: migrations of an older version must not be replayed over newer data.
 */
export function rollbackDraft(source: Release): ReleaseDraft {
  if (!source.imageDigest)
    throw new ConflictError(
      'release_not_deployable',
      'This release never resolved its image, so it cannot be rolled back to.',
    );
  return {
    image: source.image,
    plan: { build: false, release: false, ...strategy(source.config) },
    secrets: [...new Set(source.config.secrets ?? [])].sort(),
  };
}

/**
 * Where the installation's registry holds a release's image (ADR 0030): in the application's own
 * `repository` there, under the registry's name `registry`, at the digest the release pinned, named
 * by the tag its build pushed. A rollback runs that digest, so the registry must still hold it
 * (#729), and under its tag, or its garbage collection removes it (#888). Undefined for an image
 * anywhere else, an image application's, which its own registry serves, and for a release that
 * never resolved its image.
 */
export function imageInRegistry(
  release: Pick<Release, 'image' | 'imageDigest'>,
  registry: string,
  repository: string,
): { readonly repository: string; readonly tag: string; readonly digest: string } | undefined {
  if (!release.imageDigest) return undefined;
  let image: ImageReference;
  try {
    image = parseImageReference(release.image);
  } catch {
    return undefined;
  }
  return image.registry === registry && image.repository === repository && image.tag
    ? { repository, tag: image.tag, digest: release.imageDigest }
    : undefined;
}

/** A rollback to a release whose image the installation's registry no longer holds (#729). */
export function releaseImageGone(number: number): ConflictError {
  return new ConflictError(
    'release_image_gone',
    "The registry no longer holds this release's image, so it cannot be rolled back to. The next deployment builds a new one.",
    { release: number },
  );
}

/** Only a version that actually ran, and is not the one serving now, can be rolled back to. */
export function assertRollbackTarget(
  target: DeploymentRecord,
  serving: DeploymentRecord | undefined,
): void {
  if (target.state !== 'succeeded' && target.state !== 'rolled_back')
    throw new ConflictError(
      'rollback_target_invalid',
      'Only a deployment that succeeded can be rolled back to.',
      { state: target.state },
    );
  if (serving?.releaseId === target.releaseId)
    throw new ConflictError('release_already_serving', 'This release is already serving.');
}
