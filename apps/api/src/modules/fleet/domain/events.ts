import { type Actor, createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import type { NodeVolume } from './node-volumes';
import type { CandidateFacts, PairingStep } from './server-pairing';

export function joinTokenIssued(input: {
  organizationId: string;
  tokenId: string;
  expiresAt: Date;
  actor: Actor;
  /** The pairing whose accepted server exchanged its secret for it (ADR 0043). */
  pairingId?: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.join_token.issued',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'join_token', id: input.tokenId },
    payload: {
      expiresAt: input.expiresAt.toISOString(),
      ...(input.pairingId ? { pairingId: input.pairingId } : {}),
    },
  });
}

const pairingEvent = (
  action: string,
  input: { organizationId: string; pairingId: string; actor: Actor },
  payload: Record<string, unknown>,
): DomainEvent =>
  createEvent({
    type: `fleet.server_pairing.${action}`,
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'server_pairing', id: input.pairingId },
    payload,
  });

/** An administrator asked for a command that adds a server (ADR 0043). */
export function serverPairingOpened(input: {
  organizationId: string;
  pairingId: string;
  expiresAt: Date;
  actor: Actor;
}): DomainEvent {
  return pairingEvent('opened', input, { expiresAt: input.expiresAt.toISOString() });
}

/** A server presented itself: it has no account, only the address its request came from. */
export function serverPairingPresented(input: {
  organizationId: string;
  pairingId: string;
  serverId: string;
  facts: CandidateFacts;
  ip?: string;
}): DomainEvent {
  const actor: Actor = { ...SYSTEM_ACTOR, ...(input.ip ? { ip: input.ip } : {}) };
  return pairingEvent(
    'presented',
    { ...input, actor },
    { serverId: input.serverId, facts: { ...input.facts } },
  );
}

/** A code that designates no server of the pairing: the code itself is not kept. */
export function serverPairingCodeRefused(input: {
  organizationId: string;
  pairingId: string;
  attemptsLeft: number;
  actor: Actor;
}): DomainEvent {
  return pairingEvent('code_refused', input, { attemptsLeft: input.attemptsLeft });
}

/**
 * An administrator accepted a server, with what the page showed of it; or the system did, for one
 * that presented itself from the address of a server that was ordered (ADR 0044).
 */
export function serverPairingConfirmed(input: {
  organizationId: string;
  pairingId: string;
  serverId: string;
  name: string;
  publicAddress: string | null;
  sourceAddress: string | null;
  facts: CandidateFacts;
  actor: Actor;
}): DomainEvent {
  const { serverId, name, publicAddress, sourceAddress, facts } = input;
  return pairingEvent('confirmed', input, {
    serverId,
    name,
    publicAddress,
    sourceAddress,
    facts: { ...facts },
  });
}

/** The installer of an accepted server reached a step, or stopped at it. */
export function serverPairingProgressed(input: {
  organizationId: string;
  pairingId: string;
  serverId: string;
  step: PairingStep;
  stopped: boolean;
}): DomainEvent {
  const { serverId, step, stopped } = input;
  return pairingEvent('progressed', { ...input, actor: SYSTEM_ACTOR }, { serverId, step, stopped });
}

export type PairingEnd = 'refused' | 'wrong_codes' | 'not_created' | 'deleted';

/**
 * A pairing ended without a server: refused by an administrator, by too many wrong codes, or because
 * the server it was for was not created, or is deleted at its provider (ADR 0044).
 */
export function serverPairingEnded(input: {
  organizationId: string;
  pairingId: string;
  reason: PairingEnd;
  actor: Actor;
}): DomainEvent {
  return pairingEvent('ended', input, { reason: input.reason });
}

export function nodeEnrolled(input: {
  organizationId: string;
  nodeId: string;
  name: string;
  tokenId: string;
  certificateSerial: string;
  certificateNotAfter: Date;
  ip?: string;
  /** Its address in the organization's WireGuard range (ADR 0033). */
  wireguardIp?: string;
  /** What an administrator accepted it with (ADR 0043). */
  accepted?: { pairingId: string; publicAddress: string | null };
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.enrolled',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId, ...(input.ip ? { ip: input.ip } : {}) },
    target: { type: 'node', id: input.nodeId },
    payload: {
      name: input.name,
      joinTokenId: input.tokenId,
      certificateSerial: input.certificateSerial,
      certificateNotAfter: input.certificateNotAfter.toISOString(),
      ...(input.wireguardIp ? { wireguardIp: input.wireguardIp } : {}),
      ...input.accepted,
    },
  });
}

/** A node removed an old image that nothing needed any more (ADR 0030, #217). */
export function nodeImageRemoved(input: {
  organizationId: string;
  nodeId: string;
  image: string;
  actionId: string;
  at: Date;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.image_removed',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { image: input.image, actionId: input.actionId },
    occurredAt: input.at,
  });
}

/** An organization's /24 of the installation's WireGuard pool, given with its first node (ADR 0033). */
export function wireguardRangeAssigned(input: {
  organizationId: string;
  network: string;
  nodeId: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.wireguard_range.assigned',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'organization', id: input.organizationId },
    payload: { network: input.network },
  });
}

/**
 * A node gave its WireGuard public key on its own authenticated stream (ADR 0033): the first one
 * of a node enrolled before the mesh, or a new one. Public keys are not secret: both are kept.
 */
export function nodeWireguardKeyChanged(input: {
  organizationId: string;
  nodeId: string;
  from: string | null;
  to: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.wireguard_key_changed',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { from: input.from, to: input.to },
  });
}

/** A node enrolled before the mesh got its address in its organization's range (ADR 0033). */
export function nodeWireguardAddressAssigned(input: {
  organizationId: string;
  nodeId: string;
  address: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.wireguard_address_assigned',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { address: input.address },
  });
}

/**
 * Every server of an organization's mesh was sent its peer set at a new version (ADR 0033): after a
 * server joined, left, changed its key or its public addresses, or reported a higher version.
 */
export function wireguardPeersSent(input: {
  organizationId: string;
  version: bigint;
  servers: number;
}): DomainEvent {
  return createEvent({
    type: 'fleet.wireguard_peers.sent',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'organization', id: input.organizationId },
    payload: { version: input.version.toString(), servers: input.servers },
  });
}

/**
 * What a node says of its private network changed, from its Hello or a state report (ADR 0034):
 * the version of the set it applied, or why it cannot serve a routed network yet (empty when it
 * can, null before it said). The reason is a fixed text of the agent's, or a placeholder.
 */
export function nodePrivateNetworkReported(input: {
  organizationId: string;
  nodeId: string;
  from: { readonly version: bigint; readonly unready: string | null };
  to: { readonly version: bigint; readonly unready: string | null };
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.private_network_reported',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: {
      from: { version: input.from.version.toString(), unready: input.from.unready },
      to: { version: input.to.version.toString(), unready: input.to.unready },
    },
  });
}

/** The peer set version a node holds changed, from its Hello or a state report (ADR 0033). */
export function nodePeerListVersionChanged(input: {
  organizationId: string;
  nodeId: string;
  from: bigint;
  to: bigint;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.peer_list_version_changed',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { from: input.from.toString(), to: input.to.toString() },
  });
}

/**
 * A node holds a peer set version above the organization's, issued before a restore of the
 * control plane (ADR 0033): every server gets a set above it, through a queued run.
 */
export function nodePeerListVersionAhead(input: {
  organizationId: string;
  nodeId: string;
  version: bigint;
  current: bigint;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.peer_list_version_ahead',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { version: input.version.toString(), current: input.current.toString() },
  });
}

/**
 * A removed node's WireGuard address is free again: every server of its organization applied a
 * peer set without it (ADR 0033, #604), so a new server may take it.
 */
export function nodeWireguardAddressReleased(input: {
  organizationId: string;
  nodeId: string;
  address: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.wireguard_address_released',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'node', id: input.nodeId },
    payload: { address: input.address },
  });
}

/**
 * A server with a public address heard this node from a new endpoint (ADR 0033): its NAT's mapping,
 * which the other servers of the mesh now reach it at.
 */
export function nodeWireguardEndpointSeen(input: {
  organizationId: string;
  nodeId: string;
  endpoint: string;
  observerId: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.wireguard_endpoint_seen',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.observerId },
    target: { type: 'node', id: input.nodeId },
    payload: { endpoint: input.endpoint },
  });
}

/** Installation-wide key material (no organization): the CA or the confirmation signing key. */
export function installationKeyCreated(input: {
  keyId: string;
  kind: string;
  publicKeyFingerprint: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.installation_key.created',
    actor: SYSTEM_ACTOR,
    target: { type: 'installation_key', id: input.keyId },
    payload: { kind: input.kind, publicKeyFingerprint: input.publicKeyFingerprint },
  });
}

export function nodeRemoved(input: {
  organizationId: string;
  nodeId: string;
  name: string;
  /** The confirmation spent; null when the operator deletes the organization (ADR 0037). */
  confirmationId: string | null;
  /** The volumes it stored, whose data stays on its disk (ADR 0038, section 8). */
  volumes: readonly NodeVolume[];
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.removed',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    payload: {
      name: input.name,
      confirmationId: input.confirmationId,
      volumes: input.volumes.map(({ id, name, owner }) => ({ id, name, owner })),
    },
  });
}

/** An administrator gave a node another name. */
export function nodeRenamed(input: {
  organizationId: string;
  nodeId: string;
  name: string;
  previous: string;
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.renamed',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    payload: { name: input.name, previous: input.previous },
  });
}

/** An administrator replaced a node's declared public addresses (PLAN M3.6b1). */
export function nodePublicAddressesChanged(input: {
  organizationId: string;
  nodeId: string;
  name: string;
  addresses: readonly string[];
  previous: readonly string[];
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.public_addresses_changed',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    // Public addresses are not secret: the audit log keeps both lists to explain a changed check.
    payload: { name: input.name, addresses: [...input.addresses], previous: [...input.previous] },
  });
}

/** An administrator set, changed or cleared the domain of a node's applications (ADR 0039). */
export function nodeApplicationDomainChanged(input: {
  organizationId: string;
  nodeId: string;
  name: string;
  domain: string | null;
  previous: string | null;
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.application_domain_changed',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    payload: { name: input.name, domain: input.domain, previous: input.previous },
  });
}

/** A connected agent made its node ready again (SPEC 5.2); recorded on transitions only. */
export function nodeReady(input: {
  organizationId: string;
  nodeId: string;
  from: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.ready',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { from: input.from },
  });
}

/** An agent rollout started (ADR 0028): the version and the servers, in their order. */
export function agentUpgradeStarted(input: {
  organizationId: string;
  upgradeId: string;
  version: string;
  nodeIds: readonly string[];
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.agent_upgrade.started',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'agent_upgrade', id: input.upgradeId },
    payload: { version: input.version, nodeIds: [...input.nodeIds] },
  });
}

/** A server's turn in a rollout ended: it runs the new version, or it needed nothing. */
export function agentUpgradeTurnEnded(input: {
  organizationId: string;
  upgradeId: string;
  nodeId: string;
  outcome: 'upgraded' | 'skipped';
}): DomainEvent {
  return createEvent({
    type: `fleet.agent_upgrade.node_${input.outcome}`,
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'agent_upgrade', id: input.upgradeId },
    payload: { nodeId: input.nodeId },
  });
}

/** A rollout ended: every server had its turn, or one stopped it, with the reason. */
export function agentUpgradeEnded(input: {
  organizationId: string;
  upgradeId: string;
  version: string;
  failure: { nodeId: string; reason: string; actionReason: string | null } | null;
}): DomainEvent {
  return createEvent({
    type: input.failure ? 'fleet.agent_upgrade.failed' : 'fleet.agent_upgrade.succeeded',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'agent_upgrade', id: input.upgradeId },
    payload: input.failure
      ? {
          version: input.version,
          nodeId: input.failure.nodeId,
          reason: input.failure.reason,
          ...(input.failure.actionReason ? { actionReason: input.failure.actionReason } : {}),
        }
      : { version: input.version },
  });
}

/**
 * An owner asked for the control plane's own upgrade (ADR 0028, section 3). Its end is the end of the
 * action it names, `fleet.action.succeeded` or another.
 */
export function controlPlaneUpgradeRequested(input: {
  organizationId: string;
  nodeId: string;
  from: string;
  to: string;
  actionId: string;
  confirmationId: string;
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.control_plane_upgrade.requested',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    payload: {
      from: input.from,
      to: input.to,
      actionId: input.actionId,
      confirmationId: input.confirmationId,
    },
  });
}

/**
 * A connected agent reported another version than the one stored: an upgrade, its rollback, or a
 * reinstall (ADR 0028). Recorded on changes only.
 */
export function agentVersionChanged(input: {
  organizationId: string;
  nodeId: string;
  from: string | null;
  to: string;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.agent_version_changed',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { from: input.from, to: input.to },
  });
}

/**
 * The gateway refused a certificate the installation CA signed for this node, which the registry
 * does not know (#487): recorded for an administrator to re-adopt. Once per certificate.
 */
export function nodeReadoptionRequested(input: {
  organizationId: string;
  nodeId: string;
  serial: string;
  notAfter: Date;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.readoption_requested',
    organizationId: input.organizationId,
    actor: { kind: 'node', id: input.nodeId },
    target: { type: 'node', id: input.nodeId },
    payload: { certificateSerial: input.serial, certificateNotAfter: input.notAfter.toISOString() },
  });
}

/** An administrator registered the node's waiting certificate and revoked its others (#487). */
export function nodeReadopted(input: {
  organizationId: string;
  nodeId: string;
  serial: string;
  notAfter: Date;
  revokedSerials: readonly string[];
  actor: Actor;
}): DomainEvent {
  return createEvent({
    type: 'fleet.node.readopted',
    organizationId: input.organizationId,
    actor: input.actor,
    target: { type: 'node', id: input.nodeId },
    payload: {
      certificateSerial: input.serial,
      certificateNotAfter: input.notAfter.toISOString(),
      revokedSerials: [...input.revokedSerials],
    },
  });
}
