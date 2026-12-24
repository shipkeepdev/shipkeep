import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  advance,
  createEvent,
  type DomainEvent,
  isDomainError,
  isFinished,
  restored,
  rollBack,
  type RoutingOutcome,
  type Secret,
  stop,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { MAX_ACTION_LIFETIME_MS } from '../../fleet/domain/agent-action';
import {
  APPLICATION_STORE,
  type ApplicationStore,
  REPOSITORY_SOURCE,
  type RepositorySource,
} from '../../apps/application/ports';
import { domainsReleased } from '../../apps/domain/domain-events';
import {
  REGISTRY_CREDENTIAL_STORE,
  REGISTRY_SERVICE,
  type RegistryCredentialStore,
} from '../../registries/application/ports';
import { RegistryGrants } from '../../registries/application/registry-grants';
import { DOCKER_HUB_SERVER, type RegistryLogin } from '../../registries/domain/registry-credential';
import { SECRET_STORE, type SecretStore } from '../../secrets/application/ports';
import { buildsStages, stageNeedsUpgrade } from '../domain/build-stage';
import { containerName, type HealthPlan, healthPlan } from '../domain/container-plan';
import {
  acceptsDockerHubCredentials,
  credentialServer,
  parseImageReference,
  pinnedReference,
} from '../domain/image-reference';
import {
  type PipelineContext,
  type PipelineDecision,
  type PipelineStep,
  plan,
  recovery,
} from '../domain/pipeline';
import { spreadOut, waitsForPort } from '../domain/port-check';
import type { DeploymentRecord, Release } from '../domain/release';
import { releaseVolumes, restoredSet, type RestoredVolume } from '../domain/volumes';
import {
  agentAction,
  type BuildAccess,
  type RegistryAccess,
  type SecretValues,
} from '../infrastructure/agent-steps';

import {
  ACTION_QUEUE,
  type ActionQueue,
  BUILD_TOKENS,
  type BuildTokens,
  DEPLOYMENT_STORE,
  DEPLOYMENT_TRANSACTION,
  type DeploymentStore,
  type DeploymentTransaction,
  IMAGE_RESOLVER,
  type ImageResolver,
  PIPELINE_STORE,
  type PipelineApplication,
  type PipelineStore,
  REFERENCED_DATABASES,
  type ReferencedDatabases,
  SERVER_IMAGE_CLEANING,
  type ServerImageCleaning,
  VOLUME_COPIES,
  type VolumeCopies,
} from './ports';
import { ApplicationRoutes } from './application-routes';
import { ApplicationVolumes } from './application-volumes';
import { placeRelease } from './release-placement';
import { VolumeRestoring } from './volume-restoring';
import { WorkloadNetworks } from './workload-networks';

/** Agent actions get an hour: release tasks and health probes are bounded well below it. */
/** The states of a build action that has ended: its token is no longer needed. */
const BUILD_ENDED: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'compensated',
  'expired',
]);

/**
 * How long a build's Git token may still be valid after its action was queued: GitHub's hour,
 * and a margin for the time between minting and queueing.
 */
const BUILD_TOKEN_LIFETIME_MS = 70 * 60_000;

/** The key of a deployment's build action (ADR 0030). */
function buildKey(deploymentId: string): string {
  return `d:${deploymentId}:build`;
}

const ACTION_LIFETIME_MS = 3600_000;
/** Decisions applied in one run before yielding; each one moves the deployment forward. */
const MAX_DECISIONS = 20;

interface Loaded {
  readonly context: PipelineContext;
  readonly application: PipelineApplication;
  /** Releases whose replicas this deployment replaces. */
  readonly previousReleases: readonly string[];
  /** The volumes it fills from backups, with trigger `restore` only (ADR 0038, section 7). */
  readonly restoring: readonly RestoredVolume[];
  /** Servers of the application's replicas that were removed: nothing is asked of them. */
  readonly removedServers: ReadonlySet<string>;
}

/**
 * Drives one deployment with the planner (SPEC 5.1, PLAN M3.4c4c). Each run loads the observed
 * state, applies decisions until the deployment waits on agents or finishes, and audits every
 * state change. Runs are idempotent: actions are keyed, transitions compare-and-swap the state.
 */
@Injectable()
export class DeploymentPipeline {
  private listeningSince: Date | undefined;

  constructor(
    @Inject(DEPLOYMENT_STORE) private readonly deployments: DeploymentStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(IMAGE_RESOLVER) private readonly resolver: ImageResolver,
    @Inject(ACTION_QUEUE) private readonly actions: ActionQueue,
    @Inject(REGISTRY_CREDENTIAL_STORE) private readonly registries: RegistryCredentialStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly events: DomainEventBus,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly grants: RegistryGrants,
    @Inject(REGISTRY_SERVICE) private readonly registryHost: string,
    @Inject(BUILD_TOKENS) private readonly buildTokens: BuildTokens,
    private readonly networks: WorkloadNetworks,
    private readonly volumes: ApplicationVolumes,
    @Inject(REFERENCED_DATABASES) private readonly databases: ReferencedDatabases,
    @Inject(VOLUME_COPIES) private readonly copies: Pick<VolumeCopies, 'pausing'>,
    private readonly restoring: VolumeRestoring,
    @Inject(SERVER_IMAGE_CLEANING) private readonly images: ServerImageCleaning,
    private readonly routes: ApplicationRoutes,
  ) {}

  /** Since when the agents reach this control plane: a server not heard yet may only be on its way. */
  listening(since: Date): void {
    this.listeningSince = since;
  }

  /**
   * `wait` when agents still work for it, or when its build's Git token could not be revoked yet;
   * `done` when it finished or no longer exists.
   */
  async run(
    organizationId: string,
    deploymentId: string,
    clock = () => new Date(),
  ): Promise<'wait' | 'done'> {
    const revocation = { tried: false, pending: false };
    const outcome = await this.rounds(organizationId, deploymentId, clock, revocation);
    // A token GitHub could not revoke is asked again on the next run, which `wait` schedules.
    return revocation.pending ? 'wait' : outcome;
  }

  private async rounds(
    organizationId: string,
    deploymentId: string,
    clock: () => Date,
    revocation: { tried: boolean; pending: boolean },
  ): Promise<'wait' | 'done'> {
    for (let round = 0; round < MAX_DECISIONS; round++) {
      const loaded = await this.transaction.runTenant(organizationId, () =>
        this.load(deploymentId, clock()),
      );
      if (!loaded) return 'done';
      // Once its build has ended, whatever the deployment does next, its Git token is revoked
      // (ADR 0030). A later run finds it cleared already.
      if (
        !revocation.tried &&
        BUILD_ENDED.has(loaded.context.steps.get(buildKey(deploymentId))?.state ?? '')
      ) {
        revocation.tried = true;
        revocation.pending = !(await this.revokeBuildToken(loaded, clock()));
      }
      let decision: PipelineDecision;
      try {
        decision = plan(loaded.context);
      } catch (error: unknown) {
        // A release the planner cannot read fails like any other failure. Throwing would only
        // retry the run and leave the deployment where it is, holding the application.
        if (!isDomainError(error)) throw error;
        if ((await this.fail(loaded, error.message, clock())) === 'done') return 'done';
        continue;
      }
      const outcome = await this.apply(loaded, decision, clock);
      if (outcome !== 'continue') return outcome;
    }
    return 'wait';
  }

  private async apply(
    loaded: Loaded,
    decision: PipelineDecision,
    clock: () => Date,
  ): Promise<'continue' | 'wait' | 'done'> {
    const { context, application } = loaded;
    const now = clock();
    switch (decision.kind) {
      case 'done':
        // A deployment cancelled through the API still holds its replicas: clean them up once. A
        // maintenance change holds none, but may have switched routes: put back what they served
        // (ADR 0025). Running it again only finds the same keyed steps already queued.
        if (
          context.deployment.state === 'cancelled' &&
          (context.allocations.length || context.deployment.plan.maintenance)
        )
          await this.tenant(application, () =>
            this.recover(loaded, cancelledRouting(context), now),
          );
        // A finished deployment runs again when one of its actions ends, such as the route removal
        // of its cleanup: what that action held reserved may now be free (#302).
        await this.tenant(application, () => this.releaseDomains(application, now));
        // Its success is committed, so nothing here can undo it. When the control plane stops before
        // this, or it fails, the deployment's job runs again and comes back here (#217).
        if (context.deployment.state === 'succeeded')
          await this.images.ask(application.organizationId);
        return 'done';
      case 'resolve_image': {
        const image = context.release.config.build?.image ?? '';
        let login: RegistryLogin | undefined;
        try {
          // Read in its own transaction, which ends before the registry is called.
          login = await this.registryLogin(application, image);
        } catch (error: unknown) {
          // Stored credentials that cannot be read fail the deployment; a database error retries.
          if (!isDomainError(error)) throw error;
          return this.fail(loaded, error.message, now);
        }
        // Outside any transaction: a registry call must never hold database locks.
        let pinned: string;
        try {
          pinned = await this.resolver.resolve(image, login);
        } catch (error: unknown) {
          return this.fail(loaded, reason(error, 'The image could not be resolved.'), now);
        }
        const digest = pinned.slice(pinned.lastIndexOf('@') + 1);
        await this.tenant(application, async () => {
          if (await this.pipeline.recordDigest(context.release.id, digest))
            await this.events.publish([
              this.event(
                'release.image_resolved',
                application,
                'release',
                context.release.id,
                now,
                {
                  digest,
                },
              ),
            ]);
        });
        return 'continue';
      }
      case 'record_build':
        await this.tenant(application, async () => {
          if (await this.pipeline.recordDigest(context.release.id, decision.digest))
            await this.events.publish([
              this.event('release.image_built', application, 'release', context.release.id, now, {
                digest: decision.digest,
                commitSha: context.release.commitSha ?? '',
              }),
            ]);
        });
        return 'continue';
      case 'place':
        // Placement may wait for a lock: it reads the time itself, once it holds it.
        return this.place(loaded, decision.replicas, clock);
      case 'claim_volumes':
        try {
          await this.tenant(application, () =>
            this.volumes.claim(
              application,
              context.release.config,
              decision.nodeId,
              SYSTEM_ACTOR,
              now,
              loaded.restoring,
            ),
          );
        } catch (error: unknown) {
          // A volume elsewhere, or one being deleted: nothing has stopped yet.
          if (!isDomainError(error)) throw error;
          return this.fail(loaded, error.message, now);
        }
        return 'continue';
      case 'volumes_made':
        await this.tenant(application, () =>
          this.volumes.made(
            application,
            context.release.config,
            SYSTEM_ACTOR,
            now,
            loaded.restoring,
          ),
        );
        return 'continue';
      case 'volumes_restored':
        await this.tenant(application, () =>
          this.restoring.volumes.restored(context.deployment.id, now),
        );
        return 'continue';
      case 'run':
        if (decision.steps.length) {
          // A build fetches its repository with a token of the organization's GitHub App, minted
          // outside any transaction: GitHub never holds a database lock (ADR 0030, 0031).
          let source: { url: string; token: Secret; expiresAt: Date } | undefined;
          if (decision.steps.some((step) => step.kind === 'build_image')) {
            if (!application.repository)
              return this.fail(loaded, 'The application has no repository to build from.', now);
            try {
              source = await this.repositories.buildAccess(
                application.organizationId,
                application.repository,
              );
            } catch (error: unknown) {
              // GitHub out of reach: the run is tried again, as for an agent that waits.
              if (error instanceof ServiceUnavailableException) return 'wait';
              if (!isDomainError(error)) throw error;
              return this.fail(loaded, error.message, now);
            }
          }
          const outcome = await this.tenant(application, async () => {
            // The deployment's row lock orders these actions with a cancellation, which updates
            // that row before it frees domains: either the cancellation sees the route actions
            // queued here and keeps their domains reserved, or this run sees it and queues
            // nothing (#302).
            if (
              (await this.deployments.lockState(context.deployment.id)) !== context.deployment.state
            )
              return { stale: true } as const;
            return await this.enqueue(loaded, decision.steps, now, source);
          }).catch(async (error: unknown) => {
            if (source) await this.revokeUnqueued(context.deployment.id, source.token, now);
            throw error;
          });
          // A token minted for a build that was not queued here (the deployment moved on, a step
          // failed, or another run queued the build first) is revoked at once: nothing holds it.
          if (source && !('queued' in outcome && outcome.queued))
            await this.repositories.revoke(source.token);
          if ('stale' in outcome) return 'continue';
          if (outcome.failure) return this.fail(loaded, outcome.failure, now);
        }
        return 'wait';
      case 'advance':
        return this.transition(
          loaded,
          { ...context.deployment, ...advance(context.deployment, now) },
          now,
        );
      case 'fail':
        return this.fail(loaded, decision.reason, now);
      case 'restored': {
        const settled = {
          ...context.deployment,
          ...restored(context.deployment, decision.problem),
        };
        await this.tenant(application, async () => {
          if (!(await this.deployments.restored(settled, now))) return;
          await this.pipeline.stop(application.id, [context.release.id], now);
          await this.events.publish([
            this.event('deployment.restored', application, 'deployment', settled.id, now, {
              outcome: decision.problem === null ? 'complete' : 'incomplete',
            }),
          ]);
        });
        return 'continue';
      }
    }
  }

  private async load(deploymentId: string, now: Date): Promise<Loaded | undefined> {
    const deployment = await this.deployments.byId(deploymentId);
    if (!deployment) return undefined;
    const [application, release, placed, steps] = await Promise.all([
      this.pipeline.application(deployment.applicationId),
      this.pipeline.release(deployment.releaseId),
      this.pipeline.allocations(deployment.applicationId),
      this.pipeline.steps(deployment.id),
    ]);
    if (!application || !release) return undefined;
    let allocations = placed;
    // A replica with a private address runs on its environment's routed network (ADR 0034).
    const routes = await this.networks.routes(
      allocations.map((allocation) => allocation.id),
      now,
    );
    const zone = routes.size ? await this.pipeline.zone(application.environmentId) : undefined;
    allocations = allocations.map((allocation) => {
      const routed = routes.get(allocation.id);
      return routed ? { ...allocation, routed } : allocation;
    });
    // A stop places nothing: every placed replica is one it removes, whatever its release. A
    // maintenance change places nothing either, and only changes the routes of every placed
    // replica: none of them is stopped when it succeeds (ADR 0025).
    const stopping = deployment.plan.stop === true;
    const maintenance = deployment.plan.maintenance !== undefined;
    const replaced =
      stopping || maintenance ? allocations : allocations.filter((a) => a.releaseId !== release.id);
    // A removed server holds nothing any more, and no action reaches it: its replicas are only
    // marked stopped when the deployment succeeds.
    const previous = replaced.filter((a) => !a.serverRemoved);
    const ownReplicas =
      stopping || maintenance ? [] : allocations.filter((a) => a.releaseId === release.id);
    // The release that serves: the newest of the previous replicas'. Their routes are the ones to
    // put back (issue #485). A maintenance change keeps the release.
    const servedBy = maintenance ? release : await this.newestRelease(previous, release.id);
    const restoring =
      deployment.trigger === 'restore' ? await this.restoring.volumes.of(deployment.id) : [];
    const volumes = release.config.volumes?.length
      ? await this.volumes.of(application.id, restoring)
      : [];
    const stops = deployment.state === 'stopping' || deployment.state === 'draining';
    return {
      application,
      restoring,
      previousReleases: maintenance ? [] : [...new Set(replaced.map((a) => a.releaseId))],
      removedServers: new Set(
        allocations.filter((a) => a.serverRemoved).map((allocation) => allocation.nodeId),
      ),
      context: {
        deployment,
        application: {
          id: application.id,
          name: application.name,
          environmentId: application.environmentId,
          ...(zone ? { zone } : {}),
        },
        release: {
          id: release.id,
          number: release.number,
          image: release.image,
          pinnedImage: release.imageDigest
            ? pinnedReference(parseImageReference(release.image), release.imageDigest)
            : null,
          config: release.config,
          commitSha: release.commitSha,
        },
        allocations: isFinished(deployment.state)
          ? ownReplicas.filter((a) => !a.serverRemoved)
          : ownReplicas,
        previous,
        serving: previous.filter((a) => a.releaseId === servedBy?.id),
        servingHealth: servedBy ? servingHealth(servedBy) : null,
        volumes: releaseVolumes(release.config, volumes, ownReplicas[0]?.nodeId, restoring),
        paused: stops && volumes.length > 0 && (await this.paused(application, previous, now)),
        steps,
      },
    };
  }

  /** Whether a backup keeps what mounts the application's volumes paused, where its replicas are. */
  private async paused(
    { id, organizationId }: PipelineApplication,
    replicas: readonly { readonly nodeId: string }[],
    now: Date,
  ): Promise<boolean> {
    const names = (await this.volumes.of(id)).map((volume) => volume.dockerName);
    for (const nodeId of new Set(replicas.map((replica) => replica.nodeId)))
      if (await this.copies.pausing(organizationId, nodeId, names, now)) return true;
    return false;
  }

  /** The newest release among these replicas', other than the one deployed; none without any. */
  private async newestRelease(
    replicas: readonly { readonly releaseId: string }[],
    deployed: string,
  ): Promise<Release | undefined> {
    const ids = [...new Set(replicas.map((a) => a.releaseId))].filter((id) => id !== deployed);
    const releases = await Promise.all(ids.map((id) => this.pipeline.release(id)));
    let newest: Release | undefined;
    for (const candidate of releases)
      if (candidate && (!newest || candidate.number > newest.number)) newest = candidate;
    return newest;
  }

  private place(
    loaded: Loaded,
    replicas: number,
    clock: () => Date,
  ): Promise<'continue' | 'wait' | 'done'> {
    const { context, application } = loaded;
    const config = context.release.config;
    return this.tenant(application, async () => {
      // One placement at a time per organization: the next one reads the load only after this
      // transaction has stored its replicas, or has given up (SPEC 6).
      await this.pipeline.lockPlacement(application.organizationId);
      const nodes = await this.pipeline.nodes(application.organizationId);
      // The replicas this deployment replaces give their room to the new release (SPEC 6).
      const load = await this.pipeline.load(application.organizationId, {
        applicationId: application.id,
        releaseId: context.release.id,
        recreate: context.deployment.plan.recreate === true,
      });
      // The time is read here, not before the lock: a node whose heartbeats stopped while this
      // placement waited is no longer ready (SPEC 5.2).
      const now = clock();
      const placed = await placeRelease(
        {
          networks: this.networks,
          // The data decides the server: the restored one, when this deployment brings it.
          volumes: { of: (id) => this.volumes.of(id, loaded.restoring) },
          databases: this.databases,
        },
        application,
        config,
        replicas,
        { nodes, load, now, listeningSince: this.listeningSince },
      );
      // Within a minute they are heard again or down, and the next run decides (SPEC 6).
      if (placed.awaited.length) return 'wait';
      if ('failure' in placed) return this.failInTransaction(loaded, placed.failure, now);
      const routed = await this.routes.on(application, config, placed.nodes, now);
      const allocations = routed.map(({ node, route }, index) => ({
        index,
        nodeId: node.id,
        container: containerName(application, context.release.number, index),
        port: config.run?.port ?? 0,
        route,
        // What placement reserved, which is also what the container plan enforces.
        ...placed.resources,
      }));
      if (
        await this.pipeline.place(
          application.organizationId,
          application.id,
          context.release.id,
          allocations,
          now,
        )
      ) {
        // Its server keeps the sizes it declares from here on: the next placement counts them.
        await this.volumes.resize(application, config, SYSTEM_ACTOR, now);
        // In the same transaction: a private network set run releases a /27 that no placed
        // replica holds, and an address whose replica is not placed (ADR 0034).
        const replicas = (await this.pipeline.allocations(application.id)).filter(
          (allocation) => allocation.releaseId === context.release.id,
        );
        try {
          await this.networks.give(application, replicas, placed.networks);
        } catch (error: unknown) {
          if (!isDomainError(error)) throw error;
          return this.failInTransaction(loaded, error.message, now);
        }
        const left = Object.entries(placed.left);
        await this.events.publish([
          this.event('deployment.placed', application, 'deployment', context.deployment.id, now, {
            replicas: allocations.length,
            nodes: allocations.map((allocation) => allocation.nodeId).join(','),
            ...(left.length ? { left: left.map(([id, why]) => `${id}: ${why}`).join(', ') } : {}),
          }),
        ]);
      }
      return 'continue';
    });
  }

  /** Enqueues steps; returns a failure reason when one cannot be built (for example a secret). */
  private async enqueue(
    loaded: Loaded,
    steps: readonly PipelineStep[],
    now: Date,
    source?: { url: string; token: Secret; expiresAt: Date },
  ): Promise<{ failure?: string; queued: boolean }> {
    const staged = steps.find((step) => step.kind === 'build_image' && step.stage !== '');
    if (staged) {
      const nodes = await this.pipeline.nodes(loaded.application.organizationId);
      const builder = nodes.find((node) => node.id === staged.nodeId);
      if (builder && !buildsStages(builder.facts['agent_version']))
        return { failure: stageNeedsUpgrade(builder.name), queued: false };
    }
    let values: SecretValues;
    try {
      values = await this.secretValues(loaded, steps);
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      return { failure: error.message, queued: false };
    }
    const deadline = new Date(now.getTime() + ACTION_LIFETIME_MS);
    const application = {
      organizationId: loaded.application.organizationId,
      id: loaded.application.id,
    };
    // A build pushes with a grant of its own, which lasts as long as the action (ADR 0030).
    let build: BuildAccess | undefined;
    if (source && steps.some((step) => step.kind === 'build_image')) {
      const grant = await this.grants.issue(application, { push: true, expiresAt: deadline }, now);
      build = {
        repositoryUrl: source.url,
        token: source.token,
        push: { server: this.registryHost, username: grant.username, secret: grant.secret },
        expiresAt: deadline,
      };
    }
    let registries: RegistryAccess;
    try {
      const logins = await this.registryLogins(loaded, steps);
      // A built image is pulled from the installation's registry, with a grant that only pulls.
      if (
        steps.some(
          (step) =>
            step.kind === 'pull_image' &&
            credentialServer(parseImageReference(step.image)) === this.registryHost,
        )
      ) {
        const grant = await this.grants.issue(
          application,
          { push: false, expiresAt: deadline },
          now,
        );
        logins.set(this.registryHost, {
          server: this.registryHost,
          username: grant.username,
          password: grant.secret,
        });
      }
      // Credentials sent to an agent are valid for as long as the action that carries them.
      registries = {
        logins,
        expiresAt: deadline,
        withoutDockerHub: logins.has(DOCKER_HUB_SERVER)
          ? await this.agentsThat(loaded, (version) => !acceptsDockerHubCredentials(version))
          : new Set(),
      };
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      return { failure: error.message, queued: false };
    }
    const impatient = steps.some((step) => step.kind === 'health_check')
      ? await this.agentsThat(loaded, (version) => !waitsForPort(version))
      : new Set<string>();
    // Whether this call queued the build, with the token it carries: one already queued keeps its
    // own token.
    let queued = false;
    for (const planned of steps) {
      const step =
        planned.kind === 'health_check' && impatient.has(planned.nodeId)
          ? { ...planned, health: spreadOut(planned.health) }
          : planned;
      let action: ReturnType<typeof agentAction>;
      try {
        action =
          step.kind === 'restore_volume'
            ? await this.restoring.volumes.action(step.restoreId, step.volume)
            : agentAction(step, values, registries, build);
      } catch (error: unknown) {
        return { failure: reason(error, 'A step could not be prepared.'), queued };
      }
      const { id, created } = await this.actions.enqueue({
        organizationId: loaded.application.organizationId,
        nodeId: step.nodeId,
        idempotencyKey: step.key,
        action,
        // A volume takes the time its archive takes to come: hours, for a large one.
        deadline:
          step.kind === 'restore_volume'
            ? new Date(now.getTime() + MAX_ACTION_LIFETIME_MS)
            : deadline,
        actor: SYSTEM_ACTOR,
        origin: {
          applicationId: loaded.application.id,
          deploymentId: loaded.context.deployment.id,
        },
      });
      if (step.kind === 'build_image') queued = created;
      if (step.kind === 'restore_volume')
        await this.restoring.volumes.asked(step.restoreId, id, now);
    }
    return { queued };
  }

  /** What the organization stored for the registries of the images these steps pull (ADR 0019). */
  private async registryLogins(
    loaded: Loaded,
    steps: readonly PipelineStep[],
  ): Promise<Map<string, RegistryLogin>> {
    const servers = new Set<string>();
    for (const step of steps)
      if (step.kind === 'pull_image')
        servers.add(credentialServer(parseImageReference(step.image)));
    const logins = new Map<string, RegistryLogin>();
    for (const server of servers) {
      const login = await this.registries.login(loaded.application.organizationId, server);
      if (login) logins.set(server, login);
    }
    return logins;
  }

  /** The organization's nodes whose agent has a version of which this is true. */
  private async agentsThat(
    { application }: Loaded,
    applies: (version: unknown) => boolean,
  ): Promise<Set<string>> {
    const nodes = await this.pipeline.nodes(application.organizationId);
    return new Set(
      nodes.filter((node) => applies(node.facts['agent_version'])).map((node) => node.id),
    );
  }

  /**
   * The stored credentials of the registry an image reference names, if any. A reference that
   * cannot be read gets none: the resolver reports it.
   */
  private async registryLogin(
    application: PipelineApplication,
    image: string,
  ): Promise<RegistryLogin | undefined> {
    let server: string;
    try {
      server = credentialServer(parseImageReference(image));
    } catch {
      return undefined;
    }
    return this.tenant(application, () =>
      this.registries.login(application.organizationId, server),
    );
  }

  private async secretValues(
    loaded: Loaded,
    steps: readonly PipelineStep[],
  ): Promise<SecretValues> {
    const names = new Set<string>();
    for (const step of steps)
      if (step.kind === 'create_container' || step.kind === 'run_release_task')
        for (const name of step.container.secrets) names.add(name);
    if (!names.size) return new Map();
    const { application } = loaded;
    const { config } = loaded.context.release;
    // The environment keeps the names of its zone while it holds a database.
    const zone = (await this.pipeline.zone(application.environmentId)) ?? 'internal';
    const connections = await this.databases.connections(application, config, zone);
    const values = await this.secrets.values(
      {
        organizationId: application.organizationId,
        projectId: application.projectId,
        environmentId: application.environmentId,
      },
      [...names].filter((name) => !connections.has(name)),
    );
    return new Map([
      ...values.map(({ name, version, value }) => [name, { version, value }] as const),
      ...[...connections].map(([name, value]) => [name, { version: 1, value }] as const),
    ]);
  }

  private async transition(loaded: Loaded, next: DeploymentRecord, now: Date): Promise<'continue'> {
    const { context, application } = loaded;
    const current = context.deployment;
    await this.tenant(application, async () => {
      if (!(await this.deployments.transition({ ...current, ...next }, current.state, now))) return;
      const events = [
        this.event('deployment.advanced', application, 'deployment', current.id, now, {
          from: current.state,
          to: next.state,
        }),
      ];
      // The new release serves: the replaced replicas are gone once draining succeeded.
      if (next.state === 'succeeded') {
        await this.pipeline.stop(application.id, loaded.previousReleases, now);
        // Domains the configuration dropped are free once no placed release serves them (#302).
        await this.releaseDomains(application, now);
        // The restored volumes are the application's from here on, and the previous ones are kept.
        if (loaded.restoring.length) {
          const previous = await this.volumes.takeOver(
            application,
            loaded.restoring,
            restoredSet(now, context.release.number),
            SYSTEM_ACTOR,
            now,
          );
          await this.restoring.volumes.succeeded(current.id, previous, now);
        }
        // Nothing mounts the volumes this release no longer names. A stop keeps them all.
        if (!current.plan.stop && !current.plan.maintenance)
          await this.volumes.detach(application, context.release.config, SYSTEM_ACTOR, now);
        // SPEC 5.1: a succeeded rollback supersedes the deployment it replaced.
        if (current.trigger === 'rollback')
          for (const replaced of await this.deployments.succeededOf(
            application.id,
            loaded.previousReleases,
          ))
            if (
              await this.deployments.transition(
                { ...replaced, ...rollBack(replaced) },
                'succeeded',
                now,
              )
            )
              events.push(
                this.event('deployment.rolled_back', application, 'deployment', replaced.id, now, {
                  rollback: current.id,
                }),
              );
      }
      await this.events.publish(events);
    });
    return 'continue';
  }

  private fail(loaded: Loaded, why: string, now: Date): Promise<'continue' | 'done'> {
    return this.tenant(loaded.application, () => this.failInTransaction(loaded, why, now));
  }

  /**
   * Fails the deployment, then enqueues the best-effort recovery (SPEC 5.1). A `recreate` one that
   * has to put the previous release back does it step by step, in the rounds and runs that follow.
   */
  private async failInTransaction(
    loaded: Loaded,
    why: string,
    now: Date,
  ): Promise<'continue' | 'done'> {
    const { context, application } = loaded;
    const current = context.deployment;
    const stopped = stop(current, 'failed', why, now);
    const failed = { ...current, ...stopped.deployment };
    if (!(await this.deployments.transition(failed, current.state, now))) return 'done';
    await this.events.publish([
      this.event('deployment.failed', application, 'deployment', current.id, now, {
        from: current.state,
        reason: failed.error ?? '',
        routing: stopped.routing,
      }),
    ]);
    if (failed.restoring) return 'continue';
    await this.recover(loaded, stopped.routing, now);
    return 'done';
  }

  private async recover(loaded: Loaded, routing: RoutingOutcome, now: Date): Promise<void> {
    const steps = recovery(loaded.context, routing).filter(
      (step) => !loaded.removedServers.has(step.nodeId),
    );
    await this.enqueue(loaded, steps, now);
    if (routing !== 'new_release_serving') {
      // A maintenance change runs the release that serves: its replicas keep running.
      if (!loaded.context.deployment.plan.maintenance)
        await this.pipeline.stop(loaded.application.id, [loaded.context.release.id], now);
      await this.releaseDomains(loaded.application, now);
    }
  }

  /**
   * Revokes a token whose build could not be recorded (#547). A commit whose answer was lost may have
   * recorded it all the same: once a build is queued, its token is left alone. So it is while the
   * database does not answer: the token reads one repository, for an hour at most.
   */
  private async revokeUnqueued(deploymentId: string, token: Secret, now: Date): Promise<void> {
    try {
      const loaded = await this.load(deploymentId, now);
      if (loaded?.context.steps.has(buildKey(deploymentId))) return;
      await this.repositories.revoke(token);
    } catch {
      // The run already fails, for a reason of its own.
    }
  }

  /**
   * Revokes the Git token the build's action still holds, outside any transaction, then clears it
   * from the action and audits it in one transaction (ADR 0030, 0031). False when GitHub could
   * not be asked and the token may still be valid: it stays in the action for the next run. Once
   * the token has expired, it is cleared without GitHub.
   */
  private async revokeBuildToken(loaded: Loaded, now: Date): Promise<boolean> {
    const { application, context } = loaded;
    const held = await this.tenant(application, () =>
      this.buildTokens.buildToken(application.organizationId, context.deployment.id),
    );
    if (!held) return true;
    const revoked = await this.repositories.revoke(held.token);
    if (!revoked && now.getTime() - held.queuedAt.getTime() < BUILD_TOKEN_LIFETIME_MS) return false;
    await this.tenant(application, async () => {
      if (await this.buildTokens.clearBuildToken(application.organizationId, context.deployment.id))
        await this.events.publish([
          this.event(
            'deployment.build_token_revoked',
            application,
            'deployment',
            context.deployment.id,
            now,
            // `expiry`: GitHub could not be asked before the token expired by itself.
            { ended: revoked ? 'github' : 'expiry' },
          ),
        ]);
    });
    return true;
  }

  /** Frees what nothing serves any more and audits each domain freed (#302). */
  private async releaseDomains(application: PipelineApplication, now: Date): Promise<void> {
    const released = await this.applications.releaseUnservedDomains(application);
    if (released.length)
      await this.events.publish(domainsReleased(application, released, SYSTEM_ACTOR, now));
  }

  private tenant<T>(application: PipelineApplication, work: () => Promise<T>): Promise<T> {
    return this.transaction.runTenant(application.organizationId, work);
  }

  private event(
    type: string,
    application: PipelineApplication,
    targetType: string,
    id: string,
    now: Date,
    payload: Record<string, string | number>,
  ): DomainEvent {
    return createEvent({
      type,
      organizationId: application.organizationId,
      actor: SYSTEM_ACTOR,
      target: { type: targetType, id },
      payload: {
        projectId: application.projectId,
        environmentId: application.environmentId,
        applicationId: application.id,
        ...payload,
      },
      occurredAt: now,
    });
  }
}

/**
 * The health check of the release that serves, for its replicas that have a route: no other one is
 * checked again. One that cannot be read counts as none: it must never keep that release from
 * coming back.
 */
function servingHealth(release: Release): HealthPlan | null {
  try {
    return healthPlan(release.config, true);
  } catch (error: unknown) {
    if (!isDomainError(error)) throw error;
    return null;
  }
}

/** Where a cancelled deployment left traffic, from the route steps it ran (SPEC 5.1). */
function cancelledRouting(context: PipelineContext): RoutingOutcome {
  const ran = (step: string) =>
    [...context.steps.keys()].some((key) => key.startsWith(`d:${context.deployment.id}:${step}:`));
  if (ran('unroute') || ran('stop')) return 'new_release_serving';
  return ran('route') ? 'restore_previous' : 'untouched';
}

function reason(error: unknown, fallback: string): string {
  return isDomainError(error) ? error.message : fallback;
}
