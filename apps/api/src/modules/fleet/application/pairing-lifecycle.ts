import { Inject, Injectable } from '@nestjs/common';
import { type Actor, ConflictError, isDomainError, Secret, SYSTEM_ACTOR } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import {
  type PairingEnd,
  serverPairingConfirmed,
  serverPairingEnded,
  serverPairingOpened,
} from '../domain/events';
import { hashJoinToken as hashOf, JOIN_TOKEN_TTL_MS } from '../domain/join-token';
import {
  cameFrom,
  generatePairingReference,
  PAIRING_TTL_MS,
  type PairingCandidate,
  pairingOpen,
  type ServerPairing,
} from '../domain/server-pairing';

import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
  JOIN_TOKEN_STORE,
  type JoinTokenStore,
  NODE_STORE,
  type NodeStore,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './ports';

export interface OpenedPairing {
  readonly id: string;
  /** Carried by the command. It lets a server ask, and nothing more. */
  readonly reference: Secret;
  readonly expiresAt: Date;
  readonly caFingerprint: string;
}

/** A server accepted under its name, and until when it can install and enroll. */
export interface AcceptedServer {
  readonly server: PairingCandidate;
  readonly expiresAt: Date;
}

/**
 * How a pairing begins and how it gives a server, whoever asks: an administrator (ADR 0043) or an
 * order (ADR 0044). The caller checked who asks, and runs in the organization's transaction.
 */
@Injectable()
export class PairingLifecycle {
  constructor(
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(JOIN_TOKEN_STORE) private readonly tokens: JoinTokenStore,
    @Inject(CERTIFICATE_AUTHORITY) private readonly ca: CertificateAuthority,
    private readonly quotas: OrganizationQuotas,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Refused where one more server would be, so that nobody prepares a server for nothing. The name
   * of a server that is ordered is kept for it from now on.
   */
  async open(
    organizationId: string,
    orderedName: string | null,
    actor: Actor,
    now: Date,
  ): Promise<OpenedPairing> {
    const id = uuidv7();
    const reference = new Secret(generatePairingReference());
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    await this.quotas.assertServer(organizationId, false);
    // One accepted at the last minute still enrolls with the name it was given: its token
    // outlives its hour.
    await this.pairings.deleteOver(organizationId, new Date(now.getTime() - JOIN_TOKEN_TTL_MS));
    if (orderedName !== null) await this.holdName(organizationId, orderedName, id, now);
    await this.pairings.insert({
      id,
      organizationId,
      referenceHash: hashOf(reference.expose()),
      state: 'open',
      wrongCodes: 0,
      createdAt: now,
      expiresAt,
      orderedName,
      orderedAddresses: [],
    });
    await this.events.publish([
      serverPairingOpened({ organizationId, pairingId: id, expiresAt, actor }),
    ]);
    return { id, reference, expiresAt, caFingerprint: await this.ca.caFingerprint() };
  }

  /** Accepts a server that waits, under the lock of its pairing. The others are refused. */
  async accept(
    waiting: PairingCandidate,
    name: string,
    publicAddress: string | null,
    actor: Actor,
    now: Date,
  ): Promise<AcceptedServer> {
    const { organizationId, pairingId, sourceAddress, facts } = waiting;
    await this.quotas.assertServer(organizationId, false);
    await this.holdName(organizationId, name, pairingId, now);
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    await this.pairings.confirm({ ...waiting, name, publicAddress }, expiresAt);
    await this.events.publish([
      serverPairingConfirmed({
        organizationId,
        pairingId,
        serverId: waiting.id,
        name,
        publicAddress,
        sourceAddress,
        facts,
        actor,
      }),
    ]);
    return { server: { ...waiting, state: 'confirmed', name, publicAddress }, expiresAt };
  }

  /**
   * Accepts the server that an order is for, by the address it calls from: the order was the
   * confirmation. What refuses it, such as a name taken meanwhile, leaves it waiting for its code,
   * and whoever types the code is told why.
   */
  async acceptOrdered(
    pairing: ServerPairing,
    waiting: readonly PairingCandidate[],
    now: Date,
  ): Promise<void> {
    const { orderedName, orderedAddresses } = pairing;
    if (orderedName === null || !pairingOpen(pairing, now)) return;
    const server = waiting.find(
      ({ state, sourceAddress }) =>
        state === 'waiting' && cameFrom(sourceAddress, orderedAddresses),
    );
    if (!server) return;
    const publicAddress = orderedAddresses.find((address) => !address.includes('/')) ?? null;
    try {
      await this.accept(server, orderedName, publicAddress, SYSTEM_ACTOR, now);
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
    }
  }

  /**
   * Refuses every server of a pairing and ends it, under its lock. One that was accepted is refused
   * too, until it joins: its join token ends with it.
   */
  async end(pairing: ServerPairing, reason: PairingEnd, actor: Actor, now: Date): Promise<void> {
    const { organizationId, id: pairingId } = pairing;
    for (const { joinTokenId, name } of await this.pairings.candidates(organizationId, pairingId))
      // The token it was given would still let it in for its fifteen minutes.
      if (joinTokenId && !(await this.tokens.revoke(organizationId, joinTokenId))) {
        // It joined, and left since: there is nothing to end.
        if (reason === 'deleted') return;
        throw new ConflictError(
          'pairing_joined',
          `${name ?? 'This server'} has already joined. Remove it from its own page.`,
        );
      }
    if (pairing.state === 'ended' || pairing.expiresAt.getTime() <= now.getTime()) return;
    await this.pairings.end(organizationId, pairingId);
    await this.events.publish([serverPairingEnded({ organizationId, pairingId, reason, actor })]);
  }

  /** Of two requests at once for one name, one gets it: the names are held until the end. */
  private async holdName(
    organizationId: string,
    name: string,
    pairingId: string,
    now: Date,
  ): Promise<void> {
    await this.pairings.lockNames(organizationId);
    if (
      (await this.nodes.findByName(organizationId, name)) ||
      (await this.pairings.nameAwaited(organizationId, name, now, pairingId))
    )
      throw new ConflictError('node_name_taken', `a node named ${name} already exists`, { name });
  }
}
