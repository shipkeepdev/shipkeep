import type { ActionKind } from '@shipkeep/proto-ts';

import type {
  AgentActionChange,
  AgentActionEntry,
  AgentActionRecord,
} from '../domain/agent-action';
import type {
  AgentArchitecture,
  AgentUpgradeRecord,
  ReleaseVersion,
} from '../domain/agent-upgrade';
import type {
  ControlPlaneRelease,
  ControlPlaneUpgradeAction,
} from '../domain/control-plane-upgrade';
import type { InstallerPins } from '../domain/first-boot';
import type { JoinTokenRecord } from '../domain/join-token';
import type { NodeCertificateRecord, NodeFacts, NodeRecord, NodeStatus } from '../domain/node';
import type { NodeCredential, NodeIdentity } from '../domain/node-identity';
import type { HeldImage } from '../domain/node-images';
import type { ReadoptionRequest } from '../domain/node-readoption';
import type { NodeVolume } from '../domain/node-volumes';
import type { PairingCandidate, PairingStep, ServerPairing } from '../domain/server-pairing';

export interface NodeCredentialStore {
  /** Looks the serial up inside `organizationId` only (the organization of the TLS identity). */
  find(organizationId: string, serial: string): Promise<NodeCredential | undefined>;
  /** Compare-and-swap: only a still-current certificate may be replaced. */
  replace(identity: NodeIdentity, certificate: NodeCertificateRecord, now: Date): Promise<boolean>;
}

export interface FleetTransaction {
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Tenant row security context: only rows of `organizationId` are visible and writable. */
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /**
   * Only the row this hash names is visible, read-only: a join token (ADR 0015), or a pairing or a
   * server that presented itself to one (ADR 0043).
   */
  runEnrollment<T>(tokenHash: string, work: () => Promise<T>): Promise<T>;
}

/** Certificates waiting to be re-adopted (#487); every method runs under `runTenant`. */
export interface NodeReadoptionStore {
  find(organizationId: string, nodeId: string): Promise<ReadoptionRequest | undefined>;
  list(organizationId: string): Promise<ReadoptionRequest[]>;
  /** Records the node's request, or replaces it. */
  save(request: ReadoptionRequest): Promise<void>;
  /**
   * Registers the request's certificate for its node, revokes every other current certificate of
   * the node and deletes the request, in the caller's transaction. Returns the revoked serials.
   */
  adopt(request: ReadoptionRequest, certificateId: string, now: Date): Promise<string[]>;
}

/**
 * Serializes the closing decision of one exec session (issue #489). Called inside `runTenant`, it
 * waits for the session's lock and holds it until that transaction ends, so two checks, or a check
 * and the end's retry, read the recorded closing one after the other and record at most one.
 */
export interface ExecSessionClosingLock {
  lock(sessionId: string): Promise<void>;
}

export const NODE_CREDENTIAL_STORE = Symbol('NodeCredentialStore');
export const EXEC_SESSION_CLOSING_LOCK = Symbol('ExecSessionClosingLock');
export const NODE_READOPTION_STORE = Symbol('NodeReadoptionStore');
export const FLEET_TRANSACTION = Symbol('FleetTransaction');

export interface JoinTokenStore {
  insert(record: JoinTokenRecord): Promise<void>;
  findByHash(tokenHash: string): Promise<JoinTokenRecord | undefined>;
  /**
   * Marks the token used by a node. Returns false when it was already used, so two concurrent
   * enrollments with the same token cannot both succeed.
   */
  consume(id: string, nodeId: string, usedAt: Date): Promise<boolean>;
  /**
   * Deletes a token that no node used, and returns false when one did. An enrollment under way
   * with it goes first: the answer is then false, or the enrollment finds nothing to consume.
   */
  revoke(organizationId: string, id: string): Promise<boolean>;
}

export const SERVER_PAIRING_STORE = Symbol('ServerPairingStore');

/**
 * Pairings and the servers that presented themselves to them (ADR 0043). The two lookups by hash
 * run under `runEnrollment` with that same hash; everything else under `runTenant`.
 */
export interface ServerPairingStore {
  findByReference(referenceHash: string): Promise<ServerPairing | undefined>;
  findCandidateBySecret(secretHash: string): Promise<PairingCandidate | undefined>;
  insert(pairing: ServerPairing): Promise<void>;
  find(organizationId: string, pairingId: string): Promise<ServerPairing | undefined>;
  /** Reads a pairing and holds it until the transaction ends: its changes pass one at a time. */
  lock(organizationId: string, pairingId: string): Promise<ServerPairing | undefined>;
  /** In the order they presented themselves. */
  candidates(organizationId: string, pairingId: string): Promise<PairingCandidate[]>;
  addCandidate(candidate: Omit<PairingCandidate, 'nodeId'>): Promise<void>;
  countWrongCode(organizationId: string, pairingId: string): Promise<void>;
  /** Accepts one server until `expiresAt`, and refuses the others of its pairing. */
  confirm(
    accepted: Pick<PairingCandidate, 'id' | 'organizationId' | 'pairingId' | 'publicAddress'> & {
      readonly name: string;
    },
    expiresAt: Date,
  ): Promise<void>;
  /** Ends a pairing and refuses its servers, an accepted one included. */
  end(organizationId: string, pairingId: string): Promise<void>;
  /** Holds the organization's server names until the transaction ends, for one acceptance at a time. */
  lockNames(organizationId: string): Promise<void>;
  /** Where the installer of a server is. */
  progress(server: PairingCandidate, step: PairingStep, stopped: boolean): Promise<void>;
  /** The join token an accepted server was given, in place of an earlier one. */
  giveToken(server: PairingCandidate, joinTokenId: string): Promise<void>;
  /** The server that was given this join token, if one was. */
  byToken(organizationId: string, joinTokenId: string): Promise<PairingCandidate | undefined>;
  /**
   * Whether a server accepted or ordered under this name is still to enroll. The pairing `except`
   * does not count: it is the one the name is for.
   */
  nameAwaited(
    organizationId: string,
    name: string,
    now: Date,
    except: string | null,
  ): Promise<boolean>;
  /** Keeps the addresses the provider gave to the server that was ordered. */
  expect(organizationId: string, pairingId: string, addresses: readonly string[]): Promise<void>;
  /** Deletes the pairings of the organization that were over by `before`, and their servers. */
  deleteOver(organizationId: string, before: Date): Promise<void>;
}

export const INSTALLER_SOURCE = Symbol('InstallerSource');
/** The installer that this control plane serves; without pins where it serves none. */
export interface InstallerSource {
  pins(): Promise<InstallerPins | undefined>;
}

export const WIREGUARD_STORE = Symbol('WIREGUARD_STORE');
/** The installation's WireGuard pool, read from `SHIPKEEP_WIREGUARD_POOL` (ADR 0033). */
export const WIREGUARD_POOL = Symbol('WIREGUARD_POOL');
/**
 * How organizations' WireGuard ranges relate, read from `SHIPKEEP_WIREGUARD_RANGES` (ADR 0037):
 * `unique` in the installation, or `per-organization`, repeated across organizations.
 */
export const WIREGUARD_RANGES = Symbol('WIREGUARD_RANGES');
/**
 * The installation's container pool in canonical text, read from `SHIPKEEP_CONTAINER_POOL`
 * (ADR 0034): a `string`, empty when the private network is off.
 */
export const CONTAINER_POOL = Symbol('CONTAINER_POOL');

/** The WireGuard ranges of the organizations and the addresses of their nodes (ADR 0033). */
export interface WireGuardStore {
  /** Until the transaction ends, no other one gives a range: `unique` ranges are installation-wide. */
  lockRanges(): Promise<void>;
  /**
   * Until the transaction ends, no other one gives `organizationId` a range: ranges that repeat
   * across organizations (ADR 0037) depend on no other organization's.
   */
  lockRangeOf(organizationId: string): Promise<void>;
  /** Every range given, of every organization, in canonical CIDR text. */
  ranges(): Promise<string[]>;
  rangeOf(organizationId: string): Promise<string | undefined>;
  /**
   * Records the organization's range. Without `perOrganization`, it overlaps no other range that
   * was given without it either; with it, it may repeat any other organization's (ADR 0037).
   */
  insertRange(organizationId: string, network: string, perOrganization: boolean): Promise<void>;
  /** Run under `runTenant`: until the transaction ends, no other one gives an address there. */
  lockAddresses(organizationId: string): Promise<void>;
  /** Run under `runTenant`: the addresses the organization's nodes hold. */
  addresses(organizationId: string): Promise<string[]>;
}

export interface NodeStore {
  insert(node: NodeRecord): Promise<void>;
  /** The server of the organization with this name; a removed one has given it up. */
  findByName(organizationId: string, name: string): Promise<NodeRecord | undefined>;
  /** A server of the organization with this public address, removed ones left out. */
  findByAddress(organizationId: string, address: string): Promise<NodeRecord | undefined>;
  insertCertificate(certificate: NodeCertificateRecord): Promise<void>;
  /** Run under `runTenant(organizationId)`. */
  findById(organizationId: string, id: string): Promise<NodeRecord | undefined>;
  /**
   * Run under `runTenant(organizationId)`: the organization's server that says it runs the control
   * plane (`CONTROL_PLANE_ROLES`), the one enrolled last when several do, as after the control plane
   * moved to another machine.
   */
  findControlPlane(organizationId: string): Promise<NodeRecord | undefined>;
  /**
   * Run under `runTenant(organizationId)`: marks the node removed and revokes every current
   * certificate. False when the node was already removed.
   */
  remove(organizationId: string, id: string, now: Date): Promise<boolean>;
  /** Run under `runTenant(organizationId)`: every volume the node stores, by name. */
  volumes(organizationId: string, id: string): Promise<NodeVolume[]>;
  /**
   * Run under `runTenant(organizationId)`: records a heartbeat and the status it implies if the
   * node is still in `expected`. False when the status changed meanwhile.
   */
  heartbeat(
    organizationId: string,
    id: string,
    expected: NodeStatus,
    next: NodeStatus,
    now: Date,
  ): Promise<boolean>;
  /** Run under `runTenant(organizationId)`: replaces the facts of a node that is not removed. */
  updateFacts(organizationId: string, id: string, facts: NodeFacts): Promise<void>;
  /**
   * Run under `runTenant(organizationId)`: writes these facts, and leaves the others as they are
   * at that moment, whoever wrote them since they were read. False when the node has them already,
   * is removed or is not there.
   */
  mergeFacts(organizationId: string, id: string, facts: NodeFacts): Promise<boolean>;
  /**
   * Run under `runTenant(organizationId)`: compare-and-swap of the name of a node that is not
   * removed. Returns the updated node, or undefined when the node is gone or its name is no longer
   * `expected`. Throws `node_name_taken` when another node of the organization has it.
   */
  rename(
    organizationId: string,
    id: string,
    expected: string,
    name: string,
  ): Promise<NodeRecord | undefined>;
  /**
   * Run under `runTenant(organizationId)`: compare-and-swap of the declared public addresses of a
   * node that is not removed. Returns the updated node, or undefined when the node is gone or its
   * addresses are no longer `expected`, so concurrent edits never audit a stale previous list.
   */
  setPublicAddresses(
    organizationId: string,
    id: string,
    expected: readonly string[],
    addresses: readonly string[],
  ): Promise<NodeRecord | undefined>;
  /**
   * Run under `runTenant(organizationId)`: compare-and-swap of the domain of a node's applications.
   * Returns the updated node, or undefined when the node is gone or its domain is no longer
   * `expected`. Throws `node_application_domain_taken` when another node of the organization has it.
   */
  setApplicationDomain(
    organizationId: string,
    id: string,
    expected: string | null,
    domain: string | null,
  ): Promise<NodeRecord | undefined>;
  /**
   * Run under `runTenant(organizationId)`: compare-and-swap of the WireGuard key of a node that is
   * not removed, with its address. False when the node is gone or its key is no longer `expected`.
   */
  setWireGuard(
    organizationId: string,
    id: string,
    expected: string | null,
    publicKey: string,
    address: string,
  ): Promise<boolean>;
  /**
   * Run under `runTenant(organizationId)`: what a node says of its private network (ADR 0034),
   * the version of the set it applied and why it cannot serve a routed network yet, null when it
   * has not said. Returns what it replaced, or undefined when nothing changed (the same report, or
   * no such node).
   */
  setPrivateNetworkReport(
    organizationId: string,
    id: string,
    version: bigint,
    unready: string | null,
  ): Promise<{ readonly version: bigint; readonly unready: string | null } | undefined>;
  /**
   * Run under `runTenant(organizationId)`: the peer set version a node says it applied. Returns
   * the version it replaced, or undefined when nothing changed (same version, or no such node).
   */
  setPeerListVersion(
    organizationId: string,
    id: string,
    version: bigint,
  ): Promise<{ readonly from: bigint } | undefined>;
  /**
   * Run under `runTenant(organizationId)`: records `version` as the first peer set without each
   * removed node that still holds its address and has no such version yet.
   */
  markDropped(organizationId: string, version: bigint): Promise<void>;
  /**
   * Run under `runTenant(organizationId)`: frees the address of a removed node that still holds
   * `address`. False when it no longer does.
   */
  releaseWireGuard(organizationId: string, id: string, address: string): Promise<boolean>;
  /**
   * Run under `runTenant(organizationId)`: records where a node was heard from, unless it already
   * holds that endpoint or is removed. True when it changed.
   */
  setSeenEndpoint(organizationId: string, id: string, endpoint: string, at: Date): Promise<boolean>;
  /**
   * Run under `runTenant(organizationId)`: at most 100 nodes, newest first, exclusive cursor. The
   * removed ones are among them, for the work that outlives a removal.
   */
  list(organizationId: string, beforeId?: string): Promise<NodeRecord[]>;
  /** The same page without the removed nodes: the servers an organization has. */
  listPresent(organizationId: string, beforeId?: string): Promise<NodeRecord[]>;
  /**
   * Run under `runTenant(organizationId)`: locks the node's row until the transaction ends, so that
   * action admissions on one node happen one at a time. False when the node does not exist.
   */
  lockForAdmission(organizationId: string, id: string): Promise<boolean>;
}

export interface IssuedCertificate {
  readonly certificatePem: string;
  /** Hex serial. */
  readonly serial: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
}

/** The installation CA (SPEC section 3.2). Implemented in infrastructure; the domain never sees keys. */
export interface CertificateAuthority {
  /** PEM of the CA certificate agents pin. */
  caCertificatePem(): Promise<string>;
  /** `sha256:<64 hex>` of the DER CA certificate, shown in the install command. */
  caFingerprint(): Promise<string>;
  /**
   * Signs a node client certificate from the CSR's public key. The CSR signature must verify;
   * every name and extension comes from the arguments, never from the CSR.
   */
  issueNodeCertificate(
    csrPem: string,
    identity: { organizationId: string; nodeId: string },
  ): Promise<IssuedCertificate>;
}

/** Ed25519 key pair that signs confirmation tokens (SPEC section 3.6); agents receive the public half. */
export interface ConfirmationKeyProvider {
  publicKeyPem(): Promise<string>;
  /** Signs with the private half, which never leaves the key provider. */
  signConfirmation(input: Uint8Array): Promise<Uint8Array>;
  verifyConfirmation(input: Uint8Array, signature: Uint8Array): Promise<boolean>;
}

/** The public half of the registry's signing key, as Distribution reads it from a JWKS file. */
export interface RegistryPublicKey {
  /** The `kid` a token's header names: the SHA-256 of the key's SPKI encoding, base64url. */
  readonly keyId: string;
  readonly jwk: { readonly kty: 'OKP'; readonly crv: 'Ed25519'; readonly x: string };
}

/** Ed25519 key pair that signs the tokens of the installation's registry (ADR 0030). */
export interface RegistryTokenKeyProvider {
  registryKey(): Promise<RegistryPublicKey>;
  /** Signs with the private half, which never leaves the key provider. */
  signRegistryToken(input: Uint8Array): Promise<Uint8Array>;
}

/** Every method runs inside `runTenant` for the action's organization, but `organizations`. */
export interface AgentActionStore {
  /** False when the node already has an action with this idempotency key. */
  insert(record: AgentActionRecord): Promise<boolean>;
  findByKey(
    organizationId: string,
    nodeId: string,
    key: string,
  ): Promise<AgentActionRecord | undefined>;
  /**
   * Whether the node was sent a WireGuard peer set at `version` (`wg:<version>:<node>`, from a run
   * or a Hello). After a restore, the actions are the restored control plane's own: a version a
   * server holds from before the restore was never sent by it.
   */
  sentPeerSet(organizationId: string, nodeId: string, version: bigint): Promise<boolean>;
  /**
   * The organization's action with this key, whichever node it went to, locked until the
   * transaction ends. A deployment's keys name it (`d:<deployment>:…`), so they are its own.
   */
  lockByKey(organizationId: string, key: string): Promise<AgentActionRecord | undefined>;
  /** Replaces an action's payload, encrypted as when it was queued; `held` when a secret is left. */
  replacePayload(
    organizationId: string,
    id: string,
    payload: Uint8Array,
    held: boolean,
  ): Promise<void>;
  /**
   * The ids of organizations that ever queued an action, in order, after `after`. Outside
   * `runTenant`: they are read from the names of the data keys, which belong to the installation.
   */
  organizations(after: string | undefined, limit: number): Promise<string[]>;
  /**
   * Actions that hold a secret nothing needs any more, in order, after `after`: those that are over
   * (`isOver`), and every one of a removed server, which is sent nothing. A build counts once it was
   * queued before `buildsBefore`: until then its deployment may have its Git token to revoke.
   */
  holdingSecrets(
    organizationId: string,
    buildsBefore: Date,
    after: string | undefined,
    limit: number,
  ): Promise<{ id: string; nodeId: string }[]>;
  /**
   * One action of a node, locked until the transaction ends: what replaces its payload starts from
   * the last one written, never from a copy that still has a secret another transaction took out.
   */
  lockById(
    organizationId: string,
    nodeId: string,
    id: string,
  ): Promise<AgentActionRecord | undefined>;
  /** Records that an unfinished action of one of these kinds was given up, the first time only. */
  requestCancel(
    organizationId: string,
    id: string,
    kinds: readonly ActionKind[],
    now: Date,
  ): Promise<void>;
  /** The node's unfinished actions that were given up. */
  givenUp(organizationId: string, nodeId: string): Promise<string[]>;
  /** Non-terminal actions whose deadline is still ahead, oldest first, at most 100. */
  deliverable(organizationId: string, nodeId: string, now: Date): Promise<AgentActionRecord[]>;
  /**
   * The kind of the node's action `id` while it is unfinished and its deadline is ahead; undefined
   * for any other one, another node's included.
   */
  unfinishedKind(
    organizationId: string,
    nodeId: string,
    id: string,
    now: Date,
  ): Promise<string | undefined>;
  /** Whether the node has an unfinished action, other than `exceptId`, whose deadline is ahead. */
  hasUnfinished(
    organizationId: string,
    nodeId: string,
    exceptId: string | null,
    now: Date,
  ): Promise<boolean>;
  /** The node's unfinished actions of these kinds whose deadline is ahead. */
  unfinished(
    organizationId: string,
    nodeId: string,
    kinds: readonly ActionKind[],
    now: Date,
  ): Promise<AgentActionRecord[]>;
  /** The node's newest `UpgradeControlPlane`, ended or not; its payload is not read. */
  latestControlPlaneUpgrade(
    organizationId: string,
    nodeId: string,
  ): Promise<ControlPlaneUpgradeAction | undefined>;
  /** Marks overdue non-terminal actions `expired` and returns them. */
  expire(organizationId: string, nodeId: string, now: Date): Promise<AgentActionRecord[]>;
  /** Applies a change unless the action is terminal; returns the updated action, if any. */
  apply(
    organizationId: string,
    nodeId: string,
    id: string,
    change: AgentActionChange,
  ): Promise<AgentActionRecord | undefined>;
  /** The application's actions, newest first, ids below `beforeId` when given. */
  forApplication(
    organizationId: string,
    applicationId: string,
    beforeId: string | undefined,
    limit: number,
  ): Promise<AgentActionEntry[]>;
  /** The deployment's actions, oldest first, at most `limit`. */
  forDeployment(
    organizationId: string,
    deploymentId: string,
    limit: number,
  ): Promise<AgentActionEntry[]>;
}
export const AGENT_ACTION_STORE = Symbol('AgentActionStore');

/**
 * The images each node was asked to pull, until its agent answers that they are gone (ADR 0030,
 * #217). Runs inside `runTenant`.
 */
export interface NodeImageStore {
  /** The node is asked to pull it now: the answer of a removal asked for before changes nothing. */
  pulled(organizationId: string, nodeId: string, reference: string, now: Date): Promise<void>;
  /** The node is asked to remove it, by this action. */
  removalAsked(
    organizationId: string,
    nodeId: string,
    reference: string,
    actionId: string,
    now: Date,
  ): Promise<void>;
  /** Forgets the image this action asked to remove, unless it was pulled again since. */
  gone(organizationId: string, nodeId: string, actionId: string): Promise<void>;
  /** The images of these nodes, the longest there first. */
  held(organizationId: string, nodeIds: readonly string[]): Promise<HeldImage[]>;
}
export const NODE_IMAGE_STORE = Symbol('NodeImageStore');

export const JOIN_TOKEN_STORE = Symbol('JoinTokenStore');
export const NODE_STORE = Symbol('NodeStore');
export const CERTIFICATE_AUTHORITY = Symbol('CertificateAuthority');
export const CONFIRMATION_KEY_PROVIDER = Symbol('ConfirmationKeyProvider');
export const REGISTRY_TOKEN_KEY = Symbol('RegistryTokenKeyProvider');

/**
 * What the control plane relays in an UpgradeAgent: the archive's address, its SHA-256 and its
 * Sigstore bundle, as the release publishes them (ADR 0028). The agent checks all of it itself.
 */
export interface AgentRelease {
  readonly url: string;
  /** Lowercase hex. */
  readonly sha256: string;
  readonly bundleJson: Uint8Array;
}
/** Reads agent releases from where `release.yml` publishes them. */
export interface AgentReleases {
  /** The release of `version` for `architecture`; null when it cannot be read, for any reason. */
  find(version: ReleaseVersion, architecture: AgentArchitecture): Promise<AgentRelease | null>;
}
export const AGENT_RELEASES = Symbol('AgentReleases');

/** Reads the control plane's own releases from where `release.yml` publishes them (ADR 0028). */
export interface ControlPlaneReleases {
  /**
   * The releases that can be installed, in no order; null when they cannot be read, or not soon
   * enough for a page to wait. The answer is kept for a while.
   */
  list(): Promise<readonly ControlPlaneRelease[] | null>;
  /** The Sigstore bundle of a release's bundle; null when it cannot be read, for any reason. */
  signature(version: ReleaseVersion): Promise<Uint8Array | null>;
}
export const CONTROL_PLANE_RELEASES = Symbol('ControlPlaneReleases');

/** The changes a rollout's turn makes; every method runs inside `runTenant`. */
export interface AgentUpgradeChange {
  readonly state: AgentUpgradeRecord['state'];
  readonly position: number;
  readonly actionId: string | null;
  readonly turnStartedAt: Date;
  readonly failure: AgentUpgradeRecord['failure'];
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}
export interface AgentUpgradeStore {
  /** False when another rollout of the organization is running. */
  insert(record: AgentUpgradeRecord): Promise<boolean>;
  findById(organizationId: string, id: string): Promise<AgentUpgradeRecord | undefined>;
  /** The organization's newest rollout, running or not. */
  latest(organizationId: string): Promise<AgentUpgradeRecord | undefined>;
  findRunning(organizationId: string): Promise<AgentUpgradeRecord | undefined>;
  /**
   * Compare-and-swap of a running rollout, on the position and action just read: undefined when
   * another run changed it first.
   */
  update(
    organizationId: string,
    id: string,
    expected: Pick<AgentUpgradeRecord, 'position' | 'actionId'>,
    change: AgentUpgradeChange,
  ): Promise<AgentUpgradeRecord | undefined>;
}
export const AGENT_UPGRADE_STORE = Symbol('AgentUpgradeStore');

export const EXEC_SESSION_CHECKS = Symbol('ExecSessionChecks');
/**
 * Queues an exec session's audit check, in the transaction that records its opening: once the
 * session must have ended, a missing end is recorded as an interruption (issue #489).
 */
export interface ExecSessionCheckScheduler {
  schedule(session: {
    id: string;
    organizationId: string;
    userId: string;
    endsAt: Date;
  }): Promise<void>;
}

export const MESH_STORE = Symbol('MeshStore');

/** The version of each organization's WireGuard peer set (ADR 0033). Run under `runTenant`. */
export interface MeshStore {
  /** The current version, 0 before the first set. */
  current(organizationId: string): Promise<bigint>;
  /**
   * Takes the next version and returns it: above the current one and `above`, and at least
   * `floor`, the time of the change in milliseconds. Versions that follow the clock keep a control
   * plane restored from a snapshot from issuing a version again (ADR 0033). The row stays locked
   * until the transaction ends, so two changes never share a version.
   */
  next(organizationId: string, above: bigint, floor: bigint): Promise<bigint>;
  /**
   * Takes the organization's mesh lock until the transaction ends. A change to the mesh takes it
   * before it queues its run, and a run before it reads the mesh's servers: a run either sees the
   * change, or ends before the change queues the run that will.
   */
  lock(organizationId: string): Promise<void>;
}
