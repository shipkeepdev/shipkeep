import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, InvalidInputError, type Secret, SYSTEM_ACTOR } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { serverPairingPresented, serverPairingProgressed } from '../domain/events';
import { hashJoinToken as hashOf, isWellFormedJoinToken } from '../domain/join-token';
import {
  candidateFacts,
  type CandidateState,
  closedToServers,
  freshPairingCode,
  installs,
  isPairingReference,
  type PairingCandidate,
  type PairingStep,
  type ServerPairing,
} from '../domain/server-pairing';

import { IssueJoinToken, type IssueJoinTokenResult } from './issue-join-token';
import { PairingLifecycle } from './pairing-lifecycle';
import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
  FLEET_TRANSACTION,
  type FleetTransaction,
  JOIN_TOKEN_STORE,
  type JoinTokenStore,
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

export interface ServerPresented {
  readonly code: string;
  /** Of the installation CA. The command pins it: the installer compares, then trusts it. */
  readonly caFingerprint: string;
}

export interface PairingAnswer {
  /** `joined` once its agent enrolled, however long ago. */
  readonly state: CandidateState | 'joined' | 'expired';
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
function joined(): ConflictError {
  return new ConflictError('pairing_joined', 'This server has already joined.');
}

function answerTo(server: PairingCandidate, pairing: ServerPairing, now: Date): PairingAnswer {
  const { state, name, nodeId } = server;
  if (nodeId !== null) return { state: 'joined', name };
  if (state === 'refused') return { state, name: null };
  if (pairing.expiresAt.getTime() <= now.getTime()) return { state: 'expired', name: null };
  return { state, name };
}

@Injectable()
export class PairingRequests {
  constructor(
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
    @Inject(CERTIFICATE_AUTHORITY) private readonly ca: CertificateAuthority,
    @Inject(JOIN_TOKEN_STORE) private readonly tokens: JoinTokenStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly lifecycle: PairingLifecycle,
    private readonly issue: IssueJoinToken,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Records what the server says of itself and answers the code its terminal shows. Asked again
   * with the same secret, as after a lost answer, it gives the same code and records nothing.
   */
  async present(command: PresentServerCommand, now = new Date()): Promise<ServerPresented> {
    if (!isPairingReference(command.reference.expose())) throw unavailable();
    const { secretHash, sourceAddress = null } = command;
    if (!SHA256.test(secretHash))
      throw new InvalidInputError('pairing_secret_invalid', 'The hash of a secret is required.');
    const facts = candidateFacts(command.facts);
    const referenceHash = hashOf(command.reference.expose());
    const caFingerprint = await this.ca.caFingerprint();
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
        if (!pairing || refusal) throw unavailable();
        if (same) return { code: same.code, caFingerprint };
        const id = uuidv7();
        const code = freshPairingCode(present.map((server) => server.code));
        const server = {
          id,
          organizationId,
          pairingId,
          secretHash,
          code,
          sourceAddress,
          facts,
          state: 'waiting' as const,
          name: null,
          publicAddress: null,
          presentedAt: now,
          step: null,
          stopped: false,
          joinTokenId: null,
        };
        await this.pairings.addCandidate(server);
        await this.events.publish([
          serverPairingPresented({
            organizationId,
            pairingId,
            serverId: id,
            facts,
            ...(sourceAddress ? { ip: sourceAddress } : {}),
          }),
        ]);
        await this.lifecycle.acceptOrdered(pairing, [{ ...server, nodeId: null }], now);
        return { code, caFingerprint };
      });
    });
  }

  /** What became of the request of the server that holds this secret. */
  answer(secret: Secret, now = new Date()): Promise<PairingAnswer> {
    return this.withSecret(secret, ({ server, pairing }) =>
      Promise.resolve(answerTo(server, pairing, now)),
    );
  }

  /** Where the installation is, for the page. The same news twice records nothing. */
  progress(secret: Secret, step: PairingStep, stopped: boolean, now = new Date()): Promise<void> {
    return this.withSecret(secret, async ({ server, pairing }) => {
      if (!installs(pairing, server, now)) throw unavailable();
      if (server.step === step && server.stopped === stopped) return;
      await this.pairings.progress(server, step, stopped);
      const { organizationId, pairingId, id: serverId } = server;
      await this.events.publish([
        serverPairingProgressed({ organizationId, pairingId, serverId, step, stopped }),
      ]);
    });
  }

  /**
   * Exchanges the secret of an accepted server for a join token, single use and valid for 15
   * minutes. Asked again, as after a stop, it gives another one and ends the one before.
   */
  joinToken(secret: Secret, now = new Date()): Promise<IssueJoinTokenResult> {
    return this.withSecret(secret, async ({ server, pairing }) => {
      const { organizationId, pairingId, joinTokenId, nodeId } = server;
      if (nodeId !== null) throw joined();
      if (!installs(pairing, server, now)) throw unavailable();
      if (joinTokenId && !(await this.tokens.revoke(organizationId, joinTokenId))) throw joined();
      const issued = await this.issue.execute(
        { organizationId, pairingId, actor: SYSTEM_ACTOR },
        now,
      );
      await this.pairings.giveToken(server, issued.id);
      return issued;
    });
  }

  /**
   * Finds the server by its secret, then reads it again in its organization, under the lock of its
   * pairing: an administrator who refuses it at the same time goes before or after, never between.
   */
  private async withSecret<T>(
    secret: Secret,
    work: (found: { server: PairingCandidate; pairing: ServerPairing }) => Promise<T>,
  ): Promise<T> {
    if (!isWellFormedJoinToken(secret.expose())) throw unavailable();
    const secretHash = hashOf(secret.expose());
    return this.transaction.run(async () => {
      const named = await this.transaction.runEnrollment(secretHash, () =>
        this.pairings.findCandidateBySecret(secretHash),
      );
      if (!named) throw unavailable();
      const { organizationId, pairingId, id } = named;
      return this.transaction.runTenant(organizationId, async () => {
        const pairing = await this.pairings.lock(organizationId, pairingId);
        const servers = await this.pairings.candidates(organizationId, pairingId);
        const server = servers.find((one) => one.id === id);
        if (!pairing || !server) throw unavailable();
        return work({ server, pairing });
      });
    });
  }
}
