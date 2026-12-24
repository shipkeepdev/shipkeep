import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, InvalidInputError, NotFoundError, Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { isPublicAddress } from '../../../platform/net/public-address';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import {
  serverPairingCodeRefused,
  serverPairingConfirmed,
  serverPairingEnded,
  serverPairingOpened,
} from '../domain/events';
import { hashJoinToken as hashOf, JOIN_TOKEN_TTL_MS } from '../domain/join-token';
import { assertNodeName } from '../domain/node';
import { nodePublicAddresses } from '../domain/node-address';
import {
  type CodeVerdict,
  generatePairingReference,
  PAIRING_TTL_MS,
  type PairingCandidate,
  resolveCode,
  type ServerPairing,
} from '../domain/server-pairing';

import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
  FLEET_TRANSACTION,
  type FleetTransaction,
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

export interface PairingView {
  readonly pairing: ServerPairing;
  readonly servers: readonly PairingCandidate[];
}

/**
 * What a typed code did. A wrong one is an answer, not an error: an error would roll back the count
 * of wrong codes for a request that carries an idempotency key.
 */
export type CodeResult<T> =
  | ({ readonly outcome: 'found' } & T)
  | { readonly outcome: 'wrong'; readonly attemptsLeft: number };

export interface ServerAcceptance {
  readonly code: string;
  readonly name: string;
  readonly publicAddress: string | null;
}

/** Read again once a lock is held: checking a password takes time, and a pairing ends on time. */
type Clock = () => Date;
const systemClock: Clock = () => new Date();

const closed = (): ConflictError =>
  new ConflictError(
    'pairing_closed',
    'This request to add a server is over. Start again to get a new command.',
  );

/**
 * The administrator's side of a pairing (ADR 0043): opening one, following it, designating the
 * server by the code of its terminal, and accepting or refusing it. Everything needs `node.manage`
 * and a session; accepting also needs the password and the second factor, as a join token does.
 */
@Injectable()
export class ServerPairings {
  constructor(
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
    @Inject(JOIN_TOKEN_STORE) private readonly tokens: JoinTokenStore,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(CERTIFICATE_AUTHORITY) private readonly ca: CertificateAuthority,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly quotas: OrganizationQuotas,
    private readonly events: DomainEventBus,
  ) {}

  /** Refused where one more server would be, so that nobody prepares a server for nothing. */
  async open(
    context: SecurityContext,
    organizationId: string,
    now = new Date(),
  ): Promise<OpenedPairing> {
    const id = uuidv7();
    const reference = new Secret(generatePairingReference());
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    await this.managed(context, organizationId, async () => {
      await this.quotas.assertServer(organizationId, false);
      // One accepted at the last minute still enrolls with the name it was given: its token
      // outlives its hour.
      await this.pairings.deleteOver(organizationId, new Date(now.getTime() - JOIN_TOKEN_TTL_MS));
      await this.pairings.insert({
        id,
        organizationId,
        referenceHash: hashOf(reference.expose()),
        state: 'open',
        wrongCodes: 0,
        createdAt: now,
        expiresAt,
      });
      const actor = resourceActor(context);
      await this.events.publish([
        serverPairingOpened({ organizationId, pairingId: id, expiresAt, actor }),
      ]);
    });
    return { id, reference, expiresAt, caFingerprint: await this.ca.caFingerprint() };
  }

  read(context: SecurityContext, organizationId: string, pairingId: string): Promise<PairingView> {
    return this.managed(context, organizationId, async () => {
      const pairing = await this.pairings.find(organizationId, pairingId);
      if (!pairing) throw new NotFoundError('resource');
      return { pairing, servers: await this.pairings.candidates(organizationId, pairingId) };
    });
  }

  /** Which server the code of a terminal designates. Five wrong codes end the pairing. */
  async designate(
    context: SecurityContext,
    organizationId: string,
    pairingId: string,
    code: string,
    clock: Clock = systemClock,
  ): Promise<CodeResult<{ readonly server: PairingCandidate }>> {
    const verdict = await this.managed(context, organizationId, async () => {
      const { verdict: read } = await this.resolve(organizationId, pairingId, code, clock);
      if (read.kind !== 'wrong') return read;
      const actor = resourceActor(context);
      const event = { organizationId, pairingId, actor };
      await this.pairings.countWrongCode(organizationId, pairingId);
      await this.events.publish([serverPairingCodeRefused({ ...event, attemptsLeft: read.left })]);
      if (read.left === 0) {
        await this.pairings.end(organizationId, pairingId);
        await this.events.publish([serverPairingEnded({ ...event, reason: 'wrong_codes' })]);
      }
      return read;
    });
    return verdict.kind === 'wrong'
      ? { outcome: 'wrong', attemptsLeft: verdict.left }
      : { outcome: 'found', server: designated(verdict) };
  }

  /**
   * Accepts the server the code designates, under a name and a public address. The code is read
   * first, on its own: a wrong one costs an attempt, and no one-time password. The hour to install
   * the server runs from the moment it is accepted, not from the one the password was sent.
   */
  async accept(
    context: SecurityContext,
    organizationId: string,
    pairingId: string,
    acceptance: ServerAcceptance,
    password: Secret,
    factor: MfaProofInput,
    clock: Clock = systemClock,
  ): Promise<CodeResult<{ readonly server: PairingCandidate; readonly expiresAt: Date }>> {
    const { code, name } = acceptance;
    assertNodeName(name);
    const [publicAddress = null] = nodePublicAddresses(
      acceptance.publicAddress === null ? [] : [acceptance.publicAddress],
      isPublicAddress,
    );
    const first = await this.designate(context, organizationId, pairingId, code, clock);
    if (first.outcome === 'wrong') return first;
    const accepted = await this.accounts.reauthenticated(
      context,
      password,
      factor,
      async () => {
        await this.access.require(context.userId, 'node.manage', { organizationId });
        return this.transaction.runTenant(organizationId, async () => {
          // Read again under the pairing's lock: it may have ended while the password was checked.
          const { verdict, now } = await this.resolve(organizationId, pairingId, code, clock);
          const found = designated(verdict);
          await this.quotas.assertServer(organizationId, false);
          // Two people may accept two servers at once: one of them gets the name.
          await this.pairings.lockNames(organizationId);
          if (
            (await this.nodes.findByName(organizationId, name)) ||
            (await this.pairings.nameAwaited(organizationId, name, now))
          )
            throw new ConflictError('node_name_taken', `a node named ${name} already exists`, {
              name,
            });
          const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
          await this.pairings.confirm({ ...found, name, publicAddress }, expiresAt);
          await this.events.publish([
            serverPairingConfirmed({
              organizationId,
              pairingId,
              serverId: found.id,
              name,
              publicAddress,
              sourceAddress: found.sourceAddress,
              facts: found.facts,
              actor: resourceActor(context),
            }),
          ]);
          const server = { ...found, state: 'confirmed' as const, name, publicAddress };
          return { server, expiresAt };
        });
      },
      clock(),
    );
    return { outcome: 'found', ...accepted };
  }

  /**
   * Refuses every server of a pairing and ends it. One accepted by mistake is refused too, until it
   * joins: its join token ends with it.
   */
  refuse(
    context: SecurityContext,
    organizationId: string,
    pairingId: string,
    now = new Date(),
  ): Promise<void> {
    return this.managed(context, organizationId, async () => {
      const pairing = await this.pairings.lock(organizationId, pairingId);
      if (!pairing) throw new NotFoundError('resource');
      for (const server of await this.pairings.candidates(organizationId, pairingId)) {
        const { joinTokenId, name } = server;
        // The token it was given would still let it in for its fifteen minutes.
        if (joinTokenId && !(await this.tokens.revoke(organizationId, joinTokenId)))
          throw new ConflictError(
            'pairing_joined',
            `${name ?? 'This server'} has already joined. Remove it from its own page.`,
          );
      }
      if (pairing.state === 'ended' || pairing.expiresAt.getTime() <= now.getTime()) return;
      await this.pairings.end(organizationId, pairingId);
      const actor = resourceActor(context);
      await this.events.publish([
        serverPairingEnded({ organizationId, pairingId, reason: 'refused', actor }),
      ]);
    });
  }

  private managed<T>(
    context: SecurityContext,
    organizationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'node.manage', { organizationId });
      return this.transaction.runTenant(organizationId, operation);
    });
  }

  /** Reads the code under the pairing's lock, at the time the lock was obtained. */
  private async resolve(
    organizationId: string,
    pairingId: string,
    code: string,
    clock: Clock,
  ): Promise<{ readonly verdict: CodeVerdict; readonly now: Date }> {
    const pairing = await this.pairings.lock(organizationId, pairingId);
    if (!pairing) throw new NotFoundError('resource');
    const servers = await this.pairings.candidates(organizationId, pairingId);
    const now = clock();
    return { verdict: resolveCode(pairing, servers, code, now), now };
  }
}

/** The server of a verdict; a refusal for a pairing that is over or a code that is not one. */
function designated(verdict: CodeVerdict): PairingCandidate {
  if (verdict.kind === 'found') return verdict.candidate;
  if (verdict.kind === 'unreadable')
    throw new InvalidInputError(
      'pairing_code_invalid',
      "The code is the six letters that the server's terminal shows.",
    );
  throw closed();
}
