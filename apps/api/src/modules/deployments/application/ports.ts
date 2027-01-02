import type { Actor, DeploymentState, Secret } from '@shipkeep/domain';
import type { ActionRequest } from '@shipkeep/proto-ts';
import type { RegistryLogin } from '../../registries/domain/registry-credential';

import type { ShipkeepConfig } from '@shipkeep/config-schema';

import type { Application, ApplicationTarget } from '../../apps/domain/application';
import type { BackupStanding } from '../../backups/domain/backups-row';
import type { AgentActionView } from '../../fleet/domain/agent-action';
import type { NodeRecord } from '../../fleet/domain/node';
import type { StatusNames } from '../domain/commit-status';
import type { ReferencedDatabase } from '../domain/databases';
import type {
  AddressKey,
  HeldAddress,
  HeldSubnet,
  SetNode,
  SubnetKey,
} from '../domain/private-network-set';
import type { EnvironmentOnServer } from '../domain/private-addresses';
import type { RetainedRelease } from '../domain/retention';
import type { ImageNeeds } from '../domain/server-images';
import type { StepEvent } from '../domain/timeline';
import type {
  NodeReplica,
  ObservationChange,
  ObservedAllocation,
  ReplicaStatus,
  ReportedContainer,
} from '../domain/observations';
import type { OwningApplication, UnmatchedContainer } from '../domain/untracked-containers';
import type { Allocation, StepOutcome } from '../domain/pipeline';
import type { NodeLoad, NodeView, ReplacingRelease } from '../domain/placement';
import type { DeploymentRecord, DeploymentTrigger, Release, ReleaseDraft } from '../domain/release';
import type { OwnedVolume, StoredVolume } from '../domain/volumes';

/** What a server may still hold of an application (#474). */
export interface Leftovers {
  readonly underway: boolean;
  readonly containers: readonly {
    readonly nodeId: string;
    readonly deploymentId: string;
    /** Null when no action names it: it is then held, with no removal to ask for. */
    readonly container: string | null;
  }[];
  readonly routes: readonly { readonly nodeId: string; readonly deploymentId: string }[];
}

/** An application with containers that use a managed database, or that are about to (ADR 0038). */
export interface ApplicationOfDatabase {
  readonly id: string;
  readonly name: string;
  /** When the oldest of its placed replicas that refer to the database was placed. */
  readonly replicasSince: Date | null;
  /** Those replicas, and where each one is. */
  readonly replicas: readonly { readonly allocationId: string; readonly nodeId: string }[];
  readonly deploying: boolean;
  /** Its last deployment with the trigger asked about, and why it did not succeed. */
  readonly redeploy: { readonly startedAt: Date; readonly error: string | null } | null;
}

export const DEPLOYMENT_STORE = Symbol('DeploymentStore');
/** Every method runs inside `runTenant` for the application's organization. */
export interface DeploymentStore {
  /** The deployment that holds the application: an unfinished one, or one still restoring. */
  active(applicationId: string): Promise<DeploymentRecord | undefined>;
  /**
   * What a server that is not removed may still hold of the application (#474): `underway` when
   * one of its container, route or task actions can still apply; otherwise each container that may
   * be there with no confirmed removal, and each server whose last route change that may have run
   * is not a successful removal. Each names the deployment that left it.
   */
  leftovers(application: { id: string; organizationId: string }): Promise<Leftovers>;
  /**
   * Snapshots the configuration as the next release number, with the commit it was read from for a
   * Git application; undefined on a concurrent insert. `actorId` is null for the system.
   */
  createRelease(
    application: Application,
    draft: ReleaseDraft,
    actorId: string | null,
    now: Date,
    commitSha?: string | null,
  ): Promise<Release | undefined>;
  /**
   * Copies an earlier release as the next number; undefined on a concurrent insert. `actorId` is
   * null for the system.
   */
  copyRelease(source: Release, actorId: string | null, now: Date): Promise<Release | undefined>;
  release(applicationId: string, releaseId: string): Promise<Release | undefined>;
  /** The application's newest release, undefined before its first. */
  latestRelease(applicationId: string): Promise<Release | undefined>;
  /**
   * The most recently finished succeeded deployment: the version serving now. Undefined when
   * that deployment was a stop, since nothing serves after it.
   */
  serving(applicationId: string): Promise<DeploymentRecord | undefined>;
  /** Those of the environment that use this database, by name. */
  usingDatabase(
    environmentId: string,
    database: string,
    trigger: DeploymentTrigger,
  ): Promise<ApplicationOfDatabase[]>;
  /** Succeeded deployments of these releases, which a successful rollback supersedes. */
  succeededOf(applicationId: string, releaseIds: readonly string[]): Promise<DeploymentRecord[]>;
  /** Inserts a queued deployment; undefined when another one is active (SPEC 4 invariant). */
  queue(
    release: Release,
    draft: ReleaseDraft,
    trigger: DeploymentTrigger,
    actorId: string | null,
    now: Date,
  ): Promise<DeploymentRecord | undefined>;
  find(applicationId: string, deploymentId: string): Promise<DeploymentRecord | undefined>;
  /** The organization's queued deployments, oldest first (tenant context only). */
  queuedIn(organizationId: string): Promise<DeploymentRecord[]>;
  /** The deployment by id alone, for the pipeline worker (tenant context only). */
  byId(deploymentId: string): Promise<DeploymentRecord | undefined>;
  list(applicationId: string): Promise<DeploymentRecord[]>;
  releases(applicationId: string): Promise<Release[]>;
  /**
   * Records that a `restoring` deployment has put the previous release back, with what it says
   * about it; false when it already was (ADR 0038).
   */
  restored(deployment: DeploymentRecord, now: Date): Promise<boolean>;
  /**
   * Locks the deployment's row until the transaction ends and returns its state, undefined when
   * it no longer exists. A transition waits for the lock, so the state cannot change meanwhile.
   */
  lockState(deploymentId: string): Promise<DeploymentState | undefined>;
  /** Stores the deployment's new state if it is still in `expected`; false when it moved meanwhile. */
  transition(deployment: DeploymentRecord, expected: DeploymentState, now: Date): Promise<boolean>;
}

/** A placed replica as stored (SPEC 4 `Allocation`). */
export interface StoredAllocation extends Allocation {
  readonly id: string;
  readonly releaseId: string;
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  /** Its server was removed: nothing can be asked of it, and it holds nothing any more. */
  readonly serverRemoved?: boolean;
}

export const REFERENCED_DATABASES = Symbol('ReferencedDatabases');
/** The managed databases an application refers to (ADR 0038). Runs inside `runTenant`. */
export interface ReferencedDatabases {
  /** Those of the environment that the configuration names; one it does not have is left out. */
  of(
    environment: ApplicationTarget,
    config: ShipkeepConfig,
  ): Promise<readonly ReferencedDatabase[]>;
  /**
   * The connection string of each variable of `databases`, for a container to get. Refused when
   * one of them is not there any more.
   */
  connections(
    environment: ApplicationTarget,
    config: ShipkeepConfig,
    zone: string,
  ): Promise<ReadonlyMap<string, Secret>>;
}

/** Read once, and answered for each application in turn. */
export interface PlacementReading {
  /** As `PipelineStore.load`, but that the last servers of a stopped application are not marked. */
  load(
    replacing?: ReplacingRelease,
    /** Applications placed in thought before it: what is stored of them has been replaced. */
    replaced?: ReadonlySet<string>,
  ): Map<string, NodeLoad>;
  /** As `PipelineStore.environmentNetworks`. */
  networks(applicationId: string): Map<string, EnvironmentOnServer>;
}

export const PIPELINE_STORE = Symbol('PipelineStore');
/** What the pipeline worker reads and writes; every method runs inside `runTenant`. */
export interface PipelineStore {
  /** Placed (not stopped) replicas of the application, across releases. */
  allocations(applicationId: string): Promise<StoredAllocation[]>;
  /** Stores the placement of a release; false when it was already placed (concurrent worker). */
  place(
    organizationId: string,
    applicationId: string,
    releaseId: string,
    replicas: readonly Omit<StoredAllocation, 'id' | 'releaseId'>[],
    now: Date,
  ): Promise<boolean>;
  /** Marks the application's replicas of these releases stopped. */
  stop(applicationId: string, releaseIds: readonly string[], now: Date): Promise<void>;
  /** Records the resolved digest once; false when one was already recorded. */
  recordDigest(releaseId: string, digest: string): Promise<boolean>;
  release(releaseId: string): Promise<Release | undefined>;
  /**
   * Outcomes of the deployment's agent actions, by idempotency key. One that a removed server had
   * not finished reads as expired.
   */
  steps(deploymentId: string): Promise<Map<string, StepOutcome>>;
  /** The same for the actions whose key starts with `prefix`, such as a database's operation. */
  stepsUnder(prefix: string): Promise<Map<string, StepOutcome>>;
  nodes(organizationId: string): Promise<NodeView[]>;
  /**
   * The unreleased private address of each of these replicas that has one (ADR 0034), by
   * allocation id, with its server's WireGuard address and whether the server holds a private
   * network set that names its /27.
   */
  routedAddresses(allocationIds: readonly string[]): Promise<Map<string, RoutedAddress>>;
  /** The zone of an environment's names; undefined when a slug is not one the agent takes. */
  zone(environmentId: string): Promise<string | undefined>;
  /**
   * How the environment stands on each server where it holds a /27 or runs a database or another
   * application than this one, or where /27s are taken, by node id (ADR 0034). A server left out holds none
   * of its replicas and has /27s left.
   */
  environmentNetworks(
    organizationId: string,
    environmentId: string,
    applicationId: string,
  ): Promise<Map<string, EnvironmentOnServer>>;
  /**
   * Serializes the placements of one organization until the transaction ends. Taken before the
   * nodes and their load are read, so that two deployments placed at the same moment cannot
   * both count the same room as free (SPEC 6).
   */
  lockPlacement(organizationId: string): Promise<void>;
  /**
   * Placed replicas summed per node id, read in one query. With `replacing`, the replicas that
   * release's deployment replaces reserve nothing (SPEC 6). Without any, because the application
   * is stopped, the nodes that served it last are marked.
   */
  load(organizationId: string, replacing?: ReplacingRelease): Promise<Map<string, NodeLoad>>;
  /** The same and `environmentNetworks`, for many applications of an environment. */
  placements(organizationId: string, environmentId: string): Promise<PlacementReading>;
  application(applicationId: string): Promise<PipelineApplication | undefined>;
}

/** The application fields the pipeline needs. */
/** A replica's private address, as the store holds it (ADR 0034). */
export interface RoutedAddress {
  readonly wireguardIp: string;
  readonly index: number;
  readonly host: number;
  readonly named: boolean;
  /** When the address was given: how long its replica has waited for its network. */
  readonly givenAt: Date;
}

export interface PipelineApplication {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly name: string;
  /** A Git application's repository (ADR 0031); null for an image application. */
  readonly repository: { readonly installationId: number; readonly repositoryId: number } | null;
}

export interface NewVolume {
  readonly id: string;
  readonly name: string;
  readonly nodeId: string;
  readonly dockerName: string;
  readonly sizeBytes: number;
}

export interface VolumeFilter {
  readonly nodeId?: string;
  readonly environmentId?: string;
  readonly usage?: 'high';
}

/** A volume by its name, with how its backups stand. */
export interface VolumeBackups {
  readonly id: string;
  readonly name: string;
  readonly backup: BackupStanding;
}

/** A volume whose removal is asked, and what tells whether its server can answer. */
export interface RemovableVolume {
  readonly volume: OwnedVolume;
  readonly server: Pick<NodeRecord, 'status' | 'lastHeartbeatAt'>;
  /** A restore that has not ended fills it, or may go back to it. */
  readonly restoring: boolean;
}

export const VOLUME_COPIES = Symbol('VolumeCopies');
/** The copies of volumes under way on servers (AgentActions); runs inside `runTenant`. */
export interface VolumeCopies {
  copying(organizationId: string, nodeId: string, dockerName: string, now: Date): Promise<boolean>;
  /** Whether a backup keeps what uses one of these volumes paused. */
  pausing(
    organizationId: string,
    nodeId: string,
    dockerNames: readonly string[],
    now: Date,
  ): Promise<boolean>;
}

export const VOLUME_STORE = Symbol('VolumeStore');
/** The volumes of applications (ADR 0038); every method runs inside `runTenant`. */
export interface VolumeStore {
  /** The application's volumes, detached ones included, by name. */
  ofApplication(applicationId: string): Promise<StoredVolume[]>;
  /**
   * Run under `runTenant(organizationId)`: at most `limit` volumes of the organization, the
   * fullest first, of one server or of those to warn about (`high`), which are not on a removed
   * server.
   */
  ofOrganization(
    organizationId: string,
    filter: VolumeFilter,
    limit: number,
  ): Promise<OwnedVolume[]>;
  /** How the backups stand of each volume that an application of these environments mounts. */
  backupsIn(environmentIds: readonly string[]): Promise<VolumeBackups[]>;
  /** These volumes, in this order, with whose they are. */
  owned(ids: readonly string[]): Promise<OwnedVolume[]>;
  create(
    application: Omit<PipelineApplication, 'name' | 'repository'>,
    volumes: readonly NewVolume[],
    now: Date,
  ): Promise<void>;
  /** Until the transaction ends, no removal of the application's volumes is asked, and back. */
  lockOfApplication(applicationId: string): Promise<void>;
  /** Forgets a removal that failed: the volume is used again. */
  attach(ids: readonly string[], now: Date): Promise<void>;
  resize(id: string, sizeBytes: number, now: Date): Promise<void>;
  rename(id: string, name: string, now: Date): Promise<void>;
  detach(ids: readonly string[], now: Date): Promise<void>;
  /** Run under `runTenant(organizationId)`: a volume, whatever uses it. */
  find(organizationId: string, id: string): Promise<OwnedVolume | undefined>;
  /** A volume of this environment, locked until the transaction ends. */
  lock(
    environment: Pick<PipelineApplication, 'organizationId' | 'projectId' | 'environmentId'>,
    id: string,
  ): Promise<RemovableVolume | undefined>;
  askRemoval(id: string, actionId: string, now: Date): Promise<void>;
  /** The volume this action was asked to remove, when it still is the last one asked. */
  removedBy(organizationId: string, actionId: string): Promise<OwnedVolume | undefined>;
  /** Deletes the record of a detached volume. False when it is used, or gone. */
  delete(id: string): Promise<boolean>;
  /** Their servers have them: from now on they must exist there. */
  made(ids: readonly string[], now: Date): Promise<void>;
}

export const OBSERVATION_STORE = Symbol('ObservationStore');
/** What agents observed for their replicas; every method runs inside `runTenant`. */
export interface ObservationStore {
  placedOnNode(organizationId: string, nodeId: string): Promise<ObservedAllocation[]>;
  apply(organizationId: string, changes: readonly ObservationChange[], now: Date): Promise<void>;
  /** Placed replicas of the application, with where they run and their last observation. */
  forApplication(applicationId: string): Promise<ReplicaStatus[]>;
  /**
   * Run under `runTenant(organizationId)`: at most `limit` replicas placed on the server, by
   * application name then replica, or undefined when the server is not in the organization.
   */
  onNode(organizationId: string, nodeId: string, limit: number): Promise<NodeReplica[] | undefined>;
  /** The managed containers the node reported that match no placed replica (#501), by name. */
  unmatchedOnNode(organizationId: string, nodeId: string): Promise<UnmatchedContainer[]>;
  /** Replaces the node's unmatched containers with the reported ones. */
  replaceUnmatched(
    organizationId: string,
    nodeId: string,
    containers: readonly ReportedContainer[],
    now: Date,
  ): Promise<void>;
  /**
   * The organization's applications whose id ends with one of these 12-character suffixes, with
   * whether one of their deployments is underway.
   */
  owningApplications(
    organizationId: string,
    suffixes: readonly string[],
  ): Promise<OwningApplication[]>;
}

export const DEPLOYMENT_WAKER = Symbol('DeploymentWaker');
/**
 * Schedules a pipeline run for a deployment. Inside a transaction the job commits with it; at
 * most one run is pending per deployment.
 */
export interface DeploymentWaker {
  wake(organizationId: string, deploymentId: string, delaySeconds?: number): Promise<void>;
}

export const ACTION_QUEUE = Symbol('ActionQueue');
/** The fleet's durable agent action queue (AgentActions), idempotent by node and key. */
export interface ActionQueue {
  enqueue(input: {
    organizationId: string;
    nodeId: string;
    idempotencyKey: string;
    action: ActionRequest['action'];
    deadline: Date;
    actor: Actor;
    /**
     * Links the action to its deployment, for the application's action history. An exec session
     * belongs to no deployment.
     */
    origin?: { applicationId: string; deploymentId: string };
  }): Promise<{ id: string; created: boolean }>;
}

export const BUILD_TOKENS = Symbol('BuildTokens');
/** The Git tokens the fleet's build actions carried (AgentActions, ADR 0030). */
export interface BuildTokens {
  /**
   * The token the deployment's build action still holds once the build has ended, and when it
   * was queued: undefined while it runs, without one, or once cleared. Runs inside the caller's
   * tenant transaction.
   */
  buildToken(
    organizationId: string,
    deploymentId: string,
  ): Promise<{ token: Secret; queuedAt: Date } | undefined>;
  /** Removes it from the action: true when this call did. In the caller's tenant transaction. */
  clearBuildToken(organizationId: string, deploymentId: string): Promise<boolean>;
}

export const RETENTION_STORE = Symbol('RetentionStore');
/** What image retention reads of an application (ADR 0030). Runs inside `runTenant`. */
export interface RetentionStore {
  /**
   * The application's releases with their deployments, and its environment and project for the
   * audit; undefined when the application no longer exists.
   */
  releases(applicationId: string): Promise<
    | {
        readonly projectId: string;
        readonly environmentId: string;
        readonly releases: readonly RetainedRelease[];
      }
    | undefined
  >;
}

export const IMAGE_NEEDS_STORE = Symbol('ImageNeedsStore');
/** Who needs which image on the servers (#217). Runs inside `runTenant`. */
export interface ImageNeedsStore {
  /**
   * Every release with an image of the applications that ran one of these digests, and the
   * organization's databases and restore tests, by server.
   */
  of(organizationId: string, digests: readonly string[]): Promise<ImageNeeds>;
}

export const SERVER_IMAGE_CLEANING = Symbol('ServerImageCleaning');
/** The removal, later and apart, of the images that nothing needs on the servers (#217). */
export interface ServerImageCleaning {
  /** Queues a run for the organization, in the current transaction when there is one. */
  ask(organizationId: string): Promise<void>;
}

export const ACTION_HISTORY = Symbol('ActionHistory');
/** The fleet's record of agent actions (AgentActions), read for one application. */
export interface ActionHistory {
  /** Newest first, ids below `beforeId`; safe summaries only, never payloads or raw errors. */
  history(
    organizationId: string,
    applicationId: string,
    beforeId: string | undefined,
    limit: number,
  ): Promise<AgentActionView[]>;
  /** The deployment's actions, oldest first, at most `limit`; safe summaries only. */
  forDeployment(
    organizationId: string,
    deploymentId: string,
    limit: number,
  ): Promise<AgentActionView[]>;
}

export const DEPLOYMENT_STEPS = Symbol('DeploymentSteps');
/** The audited changes of one deployment's state (#265), read back for its timeline. */
export interface DeploymentStepStore {
  /** Run under `runTenant(organizationId)`: oldest first, at most `limit`. */
  events(organizationId: string, deploymentId: string, limit: number): Promise<StepEvent[]>;
}

export const IMAGE_RESOLVER = Symbol('ImageResolver');
/** Turns an image reference into the digest-pinned form agents accept (ADR 0012). */
export interface ImageResolver {
  /**
   * Returns `<name>@sha256:…`; throws `image_resolution_failed` or `invalid_image_reference`.
   * `login` is what the organization stored for the image's registry (ADR 0019); it is used only
   * for that registry and only when the registry asks.
   */
  resolve(reference: string, login?: RegistryLogin): Promise<string>;
}

export const DEPLOYMENT_TRANSACTION = Symbol('DeploymentTransaction');
export interface DeploymentTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}

export const PRIVATE_ADDRESS_STORE = Symbol('PrivateAddressStore');

/**
 * The /27s of environments on servers and the addresses of containers in them (ADR 0034). Run
 * under `runTenant(organizationId)`. A row, released or not, keeps its /27 or its address until it
 * is deleted, once every server dropped it.
 */
export interface PrivateAddressStore {
  /**
   * Until the transaction ends, no other one gives a /27 or an address in this organization. One
   * lock for all its servers: a placement over several servers takes it once, in no order that
   * another placement could take the other way round.
   */
  lock(organizationId: string): Promise<void>;
  /** The index of the /27 an environment holds on a node, unreleased; undefined when none. */
  heldSubnet(
    organizationId: string,
    environmentId: string,
    nodeId: string,
  ): Promise<number | undefined>;
  /** Every index the node's rows hold, released ones included. */
  subnetIndexes(organizationId: string, nodeId: string): Promise<number[]>;
  insertSubnet(subnet: {
    organizationId: string;
    nodeId: string;
    subnetIndex: number;
    projectId: string;
    environmentId: string;
  }): Promise<void>;
  /** The /27 and host an allocation holds, unreleased; undefined when none. */
  addressOf(
    organizationId: string,
    allocationId: string,
  ): Promise<{ readonly subnetIndex: number; readonly host: number } | undefined>;
  /** Every host the rows of a node's /27 hold, released ones included. */
  hosts(organizationId: string, nodeId: string, subnetIndex: number): Promise<number[]>;
  insertAddress(address: {
    organizationId: string;
    nodeId: string;
    subnetIndex: number;
    host: number;
    allocationId: string;
  }): Promise<void>;
}

export const PRIVATE_NETWORK_STORE = Symbol('PrivateNetworkStore');

/**
 * What the private network sets read and record (ADR 0034). Every method runs under
 * `runTenant(organizationId)`.
 */
export interface PrivateNetworkStore {
  /**
   * The lock of the organization's private addresses (PrivateAddressStore.lock): until the
   * transaction ends, no placement gives a /27 or an address, and no other run sends sets.
   */
  lock(organizationId: string): Promise<void>;
  /** The organization's version and the digest of the sets sent at it; 0 and null before any. */
  current(organizationId: string): Promise<{ version: bigint; digest: string | null }>;
  /**
   * Records a new version, above the current one, above `above` and at least `floor`, with the
   * digest of the sets sent at it. One statement, so two runs never get the same one.
   */
  next(organizationId: string, above: bigint, floor: bigint, digest: string): Promise<bigint>;
  /** Every node of the organization that is not removed. */
  nodes(organizationId: string): Promise<SetNode[]>;
  /** The unreleased /27s of environments that still exist, with their names. */
  subnets(organizationId: string): Promise<HeldSubnet[]>;
  /** The unreleased container addresses, with their application and whether they serve. */
  addresses(organizationId: string): Promise<HeldAddress[]>;
  /** Whether a private network set for the node is still on its way to it. */
  waiting(organizationId: string, nodeId: string, now: Date): Promise<boolean>;
  /** The unreleased /27s whose environment is deleted. */
  orphanSubnets(organizationId: string): Promise<SubnetKey[]>;
  /** Each server and environment that a placed replica holds. */
  placed(organizationId: string): Promise<{ nodeId: string; environmentId: string }[]>;
  /** Marks the rows released at `version`; rows already released keep theirs. */
  release(
    organizationId: string,
    version: bigint,
    rows: { subnets: readonly SubnetKey[]; addresses: readonly AddressKey[] },
  ): Promise<void>;
  /**
   * Deletes the rows released at `upTo` or before, addresses first: a /27 goes only once no row
   * of its addresses is left. Returns what it deleted.
   */
  free(
    organizationId: string,
    upTo: bigint,
  ): Promise<{ subnets: SubnetKey[]; addresses: AddressKey[] }>;
  /** Whether this control plane queued the node a set at that version. */
  sent(organizationId: string, nodeId: string, version: bigint): Promise<boolean>;
  /** Records `version` on the /27s it is the first set to name; others keep theirs. */
  named(organizationId: string, version: bigint, subnets: readonly SubnetKey[]): Promise<void>;
  /**
   * The sets at `version` queued for the node, and whether the last of them ended without being
   * applied: failed, cancelled, undone or expired.
   */
  attempts(
    organizationId: string,
    nodeId: string,
    version: bigint,
  ): Promise<{ count: number; lastUnapplied: boolean }>;
}

export const COMMIT_STATUS_STORE = Symbol('CommitStatusStore');

/** A deployment of a Git application, with what showing it on its commit takes (#845). */
export interface CommitDeployment {
  readonly deploymentId: string;
  readonly applicationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly state: DeploymentState;
  readonly trigger: DeploymentTrigger;
  readonly plan: { readonly stop?: boolean; readonly maintenance?: boolean };
  readonly commitSha: string;
  /** The name its state goes by on the commit, once it was first shown. */
  readonly context: string | null;
  readonly names: StatusNames;
  /** Where its application's repository is reached now. */
  readonly installationId: number;
  readonly repositoryId: number;
}

/** Every method runs inside `runTenant` for the organization. */
export interface CommitStatusStore {
  /** Undefined for a deployment that deploys no commit, or that is gone. */
  deployment(organizationId: string, deploymentId: string): Promise<CommitDeployment | undefined>;
  /** Gives a deployment the name its state goes by, once: answers the one it keeps. */
  name(organizationId: string, deploymentId: string, context: string): Promise<string>;
  /** The application's newest deployment of that commit shown under that name. */
  newest(
    organizationId: string,
    of: { readonly applicationId: string; readonly commitSha: string; readonly context: string },
  ): Promise<CommitDeployment | undefined>;
}
