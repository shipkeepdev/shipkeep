import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, InvalidInputError, type Secret, SYSTEM_ACTOR } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import { QuotaRefusals } from '../../quotas/application/quota-refusals';
import { QuotaExceededError } from '../../quotas/domain/quota';
import { nodeEnrolled } from '../domain/events';
import {
  evaluateJoinToken,
  hashJoinToken,
  isWellFormedJoinToken,
  JoinTokenRejectedError,
  type JoinTokenRecord,
} from '../domain/join-token';
import {
  assertNodeName,
  type NodeFacts,
  nodeNameFromHostname,
  sanitizeFacts,
} from '../domain/node';
import { isWireGuardPublicKey } from '../domain/wireguard';

import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
  CONFIRMATION_KEY_PROVIDER,
  type ConfirmationKeyProvider,
  FLEET_TRANSACTION,
  type FleetTransaction,
  type IssuedCertificate,
  JOIN_TOKEN_STORE,
  type JoinTokenStore,
  NODE_STORE,
  type NodeStore,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './ports';
import { WireGuardAddresses } from './wireguard-addresses';

export interface EnrollNodeCommand {
  joinToken: Secret;
  csrPem: string;
  facts: Readonly<Record<string, unknown>>;
  agentVersion: string;
  /** Explicit node name; defaults to the hostname fact. */
  name?: string;
  ip?: string;
  /** The public key of the node's WireGuard interface (ADR 0033); empty from agents before it. */
  wireguardPublicKey?: string;
  /**
   * The node's networks in private space, from its facts (ADR 0037): its organization's range,
   * when this node gives it one, overlaps none of them if it can. None from agents before them.
   */
  privatePrefixes?: readonly string[];
}

export interface EnrollNodeResult {
  nodeId: string;
  organizationId: string;
  certificatePem: string;
  certificateNotAfter: Date;
  caPem: string;
  leaseEpoch: number;
  confirmationPublicKeyPem: string;
  /** Its address in the organization's WireGuard range (ADR 0033). */
  wireguardIp: string;
}

/** First lease epoch of a node (ADR 0008). */
const INITIAL_LEASE_EPOCH = 1;
const MAX_CSR_BYTES = 8 * 1024;

/**
 * Enrolls a node: validates the join token, signs its CSR, records the node and its certificate,
 * consumes the token and emits the audit event (SPEC section 3.2, ARCHITECTURE flow 1). A node past
 * its organization's quota of servers, or of an organization whose DPA waits for an owner, is
 * refused, its token left unused (ADR 0037, sections 6 and 9).
 */
@Injectable()
export class EnrollNode {
  constructor(
    @Inject(JOIN_TOKEN_STORE) private readonly tokens: JoinTokenStore,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(CERTIFICATE_AUTHORITY) private readonly ca: CertificateAuthority,
    @Inject(CONFIRMATION_KEY_PROVIDER) private readonly confirmation: ConfirmationKeyProvider,
    private readonly events: DomainEventBus,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly wireguard: WireGuardAddresses,
    private readonly quotas: OrganizationQuotas,
    private readonly refusals: QuotaRefusals,
    private readonly legal: LegalAcceptances,
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: Pick<ServerPairingStore, 'byToken'>,
  ) {}

  async execute(command: EnrollNodeCommand, now = new Date()): Promise<EnrollNodeResult> {
    // Before any transaction: a malformed request costs no database work (#346).
    this.validate(command);
    try {
      return await this.transaction.run(() => this.enroll(command, now));
    } catch (error: unknown) {
      // The enrollment rolled back; its refusal is audited on its own, once an hour.
      if (error instanceof QuotaExceededError)
        await this.refusals.record(error.refusal, SYSTEM_ACTOR, now);
      throw error;
    }
  }

  /** Refuses a request that cannot enroll whatever the database holds. Touches nothing. */
  validate(command: Pick<EnrollNodeCommand, 'joinToken' | 'csrPem' | 'wireguardPublicKey'>): void {
    if (!isWellFormedJoinToken(command.joinToken.expose()))
      throw new JoinTokenRejectedError('malformed');
    if (Buffer.byteLength(command.csrPem, 'utf8') > MAX_CSR_BYTES) {
      throw new InvalidInputError('csr_too_large', 'certificate request exceeds the size limit');
    }
    if (command.wireguardPublicKey && !isWireGuardPublicKey(command.wireguardPublicKey)) {
      throw new InvalidInputError(
        'wireguard_public_key_invalid',
        'the WireGuard public key is not 32 bytes in base64',
      );
    }
  }

  private async enroll(command: EnrollNodeCommand, now: Date): Promise<EnrollNodeResult> {
    const tokenHash = hashJoinToken(command.joinToken.expose());
    // Only this token's row is visible until its organization is known (ADR 0015).
    const record = await this.transaction.runEnrollment(tokenHash, () =>
      this.tokens.findByHash(tokenHash),
    );
    const verdict = evaluateJoinToken(command.joinToken.expose(), record, now);
    if (!verdict.ok) throw new JoinTokenRejectedError(verdict.reason);
    const token = verdict.record;
    const nodeId = uuidv7();
    // The CA verifies the CSR signature and ignores every name it carries. It touches no table,
    // so its rejections reach the caller unchanged instead of as a storage failure.
    const issued = await this.ca.issueNodeCertificate(command.csrPem, {
      organizationId: token.organizationId,
      nodeId,
    });
    return this.transaction.runTenant(token.organizationId, () =>
      this.register(command, token, nodeId, issued, now),
    );
  }

  /** Every write of an enrollment runs in the token's organization. */
  private async register(
    command: EnrollNodeCommand,
    token: JoinTokenRecord,
    nodeId: string,
    issued: IssuedCertificate,
    now: Date,
  ): Promise<EnrollNodeResult> {
    const organizationId = token.organizationId;
    // Enrollments of one organization pass this one at a time: two cannot take its last place.
    await this.quotas.assertServer(organizationId, true);
    // A new server is new work: refused while the organization's DPA waits for an owner, from a
    // token issued before the hold too, which stays unused (ADR 0037, section 9).
    await this.legal.requireOrganization(organizationId);

    const facts = sanitizeFacts(command.facts);
    // A server an administrator accepted has the name and the address they gave it (ADR 0043).
    const accepted = await this.pairings.byToken(organizationId, token.id);
    const name = accepted?.name ?? this.resolveName(command.name, facts);
    const publicAddress = accepted?.publicAddress ?? null;
    if (await this.nodes.findByName(organizationId, name)) {
      throw new ConflictError('node_name_taken', `a node named ${name} already exists`, { name });
    }

    const wireguardIp = await this.wireguard.nextAddress(
      organizationId,
      nodeId,
      command.privatePrefixes,
    );
    await this.nodes.insert({
      id: nodeId,
      organizationId,
      name,
      status: 'enrolling',
      labels: {},
      facts: { ...facts, agent_version: command.agentVersion.slice(0, 64) },
      publicAddresses: publicAddress === null ? [] : [publicAddress],
      leaseEpoch: INITIAL_LEASE_EPOCH,
      createdAt: now,
      lastHeartbeatAt: null,
      wireguardIp,
      wireguardPublicKey: command.wireguardPublicKey || null,
    });
    await this.nodes.insertCertificate({
      id: uuidv7(),
      organizationId,
      nodeId,
      serial: issued.serial,
      notBefore: issued.notBefore,
      notAfter: issued.notAfter,
      revokedAt: null,
    });
    // Consuming last and atomically means a token can never enroll two nodes.
    if (!(await this.tokens.consume(token.id, nodeId, now))) {
      throw new JoinTokenRejectedError('used');
    }

    await this.events.publish([
      nodeEnrolled({
        organizationId,
        nodeId,
        name,
        tokenId: token.id,
        certificateSerial: issued.serial,
        certificateNotAfter: issued.notAfter,
        ...(command.ip ? { ip: command.ip } : {}),
        wireguardIp,
        ...(accepted ? { accepted: { pairingId: accepted.pairingId, publicAddress } } : {}),
      }),
    ]);

    return {
      nodeId,
      organizationId,
      certificatePem: issued.certificatePem,
      certificateNotAfter: issued.notAfter,
      caPem: await this.ca.caCertificatePem(),
      leaseEpoch: INITIAL_LEASE_EPOCH,
      confirmationPublicKeyPem: await this.confirmation.publicKeyPem(),
      wireguardIp,
    };
  }

  private resolveName(explicit: string | undefined, facts: NodeFacts): string {
    if (explicit !== undefined) {
      assertNodeName(explicit);
      return explicit;
    }
    const hostname = facts['hostname'];
    const derived = typeof hostname === 'string' ? nodeNameFromHostname(hostname) : undefined;
    return derived ?? `node-${uuidv7().slice(-8)}`;
  }
}
