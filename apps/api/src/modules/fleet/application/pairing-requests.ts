import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, InvalidInputError, type Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { serverPairingPresented } from '../domain/events';
import { hashJoinToken as hashOf, isWellFormedJoinToken } from '../domain/join-token';
import {
  candidateFacts,
  type CandidateState,
  closedToServers,
  freshPairingCode,
  isPairingReference,
} from '../domain/server-pairing';

import {
  FLEET_TRANSACTION,
  type FleetTransaction,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './ports';

export interface PresentServerCommand {
  readonly reference: Secret;
  /** SHA-256, in lower-case hexadecimal, of the secret the server drew and keeps. */
  readonly secretHash: string;
  readonly facts: Readonly<Record<string, unknown>>;
  /** Where the request came from. */
  readonly sourceAddress?: string;
}

export interface PairingAnswer {
  readonly state: CandidateState | 'expired';
  /** The name an administrator gave the server, once it is accepted. */
  readonly name: string | null;
}

const SHA256 = /^[a-f0-9]{64}$/;

/** One answer for a reference that is wrong, over or taken back: nothing tells which. */
const unavailable = (): ConflictError =>
  new ConflictError(
    'pairing_unavailable',
    'This command is over. Create another one from Servers, in the panel.',
  );

/**
 * The server's side of a pairing (ADR 0043). A server has no account: it holds the reference of its
 * command, then a secret of its own, and each names one row (ADR 0015). Malformed input is refused
 * before any transaction.
 */
@Injectable()
export class PairingRequests {
  constructor(
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Records what the server says of itself and answers the code its terminal shows. Asked again
   * with the same secret, as after a lost answer, it gives the same code and records nothing.
   */
  async present(command: PresentServerCommand, now = new Date()): Promise<{ code: string }> {
    if (!isPairingReference(command.reference.expose())) throw unavailable();
    const { secretHash, sourceAddress = null } = command;
    if (!SHA256.test(secretHash))
      throw new InvalidInputError('pairing_secret_invalid', 'The hash of a secret is required.');
    const facts = candidateFacts(command.facts);
    const referenceHash = hashOf(command.reference.expose());
    return this.transaction.run(async () => {
      const named = await this.transaction.runEnrollment(referenceHash, () =>
        this.pairings.findByReference(referenceHash),
      );
      if (!named) throw unavailable();
      const { organizationId, id: pairingId } = named;
      return this.transaction.runTenant(organizationId, async () => {
        const pairing = await this.pairings.lock(organizationId, pairingId);
        const present = await this.pairings.candidates(organizationId, pairingId);
        const same = present.find((server) => server.secretHash === secretHash);
        const refusal = closedToServers(pairing, same ? 0 : present.length, now);
        if (refusal === 'full')
          throw new ConflictError(
            'pairing_full',
            'Three servers already answered this command. Create another one from Servers, in the panel.',
          );
        if (refusal) throw unavailable();
        if (same) return { code: same.code };
        const id = uuidv7();
        const code = freshPairingCode(present.map((server) => server.code));
        await this.pairings.addCandidate({
          id,
          organizationId,
          pairingId,
          secretHash,
          code,
          sourceAddress,
          facts,
          state: 'waiting',
          name: null,
          publicAddress: null,
          presentedAt: now,
        });
        await this.events.publish([
          serverPairingPresented({
            organizationId,
            pairingId,
            serverId: id,
            facts,
            ...(sourceAddress ? { ip: sourceAddress } : {}),
          }),
        ]);
        return { code };
      });
    });
  }

  /** What became of the request of the server that holds this secret. */
  async answer(secret: Secret, now = new Date()): Promise<PairingAnswer> {
    if (!isWellFormedJoinToken(secret.expose())) throw unavailable();
    const secretHash = hashOf(secret.expose());
    return this.transaction.run(async () => {
      const server = await this.transaction.runEnrollment(secretHash, () =>
        this.pairings.findCandidateBySecret(secretHash),
      );
      if (!server) throw unavailable();
      const { organizationId, pairingId, state, name } = server;
      if (state === 'refused') return { state, name: null };
      const pairing = await this.transaction.runTenant(organizationId, () =>
        this.pairings.find(organizationId, pairingId),
      );
      const over = !pairing || pairing.expiresAt.getTime() <= now.getTime();
      return over ? { state: 'expired' as const, name: null } : { state, name };
    });
  }
}
