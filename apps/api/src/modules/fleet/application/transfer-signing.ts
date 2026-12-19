import { Inject, Injectable } from '@nestjs/common';
import { InvalidInputError, isTenantId, type Secret } from '@shipkeep/domain';

import type { NodeIdentity } from '../domain/node-identity';

import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  FLEET_TRANSACTION,
  type FleetTransaction,
} from './ports';

/** The actions that copy a database or a volume to or from a bucket (ADR 0038, section 6). */
const COPY_KINDS: ReadonlySet<string> = new Set([
  'backupVolume',
  'restoreVolume',
  'dumpDatabase',
  'restoreDatabase',
]);
/** The parts an S3 upload can have, how many are signed at once, and for how long. */
const MAX_PARTS = 10_000;
const MAX_PARTS_AT_ONCE = 32;
export const VALID_FOR_SECONDS = 15 * 60;

/** The parts to sign, of a copy that was found to be an unfinished action of that very node. */
export interface CopyToSign {
  readonly organizationId: string;
  readonly nodeId: string;
  readonly actionId: string;
  readonly kind: string;
  readonly firstPart: number;
  readonly count: number;
  readonly validForSeconds: number;
}
/** A URL that writes or reads one part: a secret until it expires. */
export interface SignedPart {
  readonly number: number;
  readonly url: Secret;
}
/** Signs the parts of the copies it started; null for an action it does not know. */
export interface TransferSigner {
  sign(copy: CopyToSign): Promise<readonly SignedPart[] | null>;
}

/**
 * The answer to SignTransfer: the URLs of the next parts of a running copy (ADR 0038, section 6).
 * Whatever is not an unfinished backup or restore of the calling node gets one answer, undefined,
 * so a node learns nothing of another's. The backups themselves belong to a context that depends on
 * fleet, so it registers its signer here, as for a node's Hello. Until one does, nothing is signed.
 */
@Injectable()
export class TransferSigning {
  private signer: TransferSigner | undefined;

  constructor(
    @Inject(AGENT_ACTION_STORE) private readonly actions: AgentActionStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
  ) {}

  use(signer: TransferSigner): void {
    if (this.signer) throw new Error('a transfer signer is registered already');
    this.signer = signer;
  }

  async sign(
    node: NodeIdentity,
    request: { readonly actionId: string; readonly firstPart: number; readonly count: number },
    now = new Date(),
  ): Promise<
    { readonly parts: readonly SignedPart[]; readonly validForSeconds: number } | undefined
  > {
    const { actionId, firstPart, count } = request;
    if (
      !isTenantId(actionId) ||
      !within(firstPart, MAX_PARTS) ||
      !within(count, MAX_PARTS_AT_ONCE) ||
      firstPart + count - 1 > MAX_PARTS
    )
      throw new InvalidInputError('invalid_transfer_parts', 'Invalid parts of a transfer.');
    const { signer } = this;
    if (!signer) return undefined;
    const { organizationId, nodeId } = node;
    const kind = await this.transaction.runTenant(organizationId, () =>
      this.actions.unfinishedKind(organizationId, nodeId, actionId, now),
    );
    if (kind === undefined || !COPY_KINDS.has(kind)) return undefined;
    const parts = await signer.sign({
      organizationId,
      nodeId,
      actionId,
      kind,
      firstPart,
      count,
      validForSeconds: VALID_FOR_SECONDS,
    });
    if (!parts) return undefined;
    if (parts.length !== count || parts.some((part, index) => part.number !== firstPart + index))
      throw new Error('the signer answered other parts than those asked for');
    return { parts, validForSeconds: VALID_FOR_SECONDS };
  }
}

function within(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}
