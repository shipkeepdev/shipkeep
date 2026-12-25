import type { MonthlyPrice } from './server-offer';
import type { ServerProviderName } from './server-provider';

/**
 * What became of an order (ADR 0044):
 * - `sending`: recorded, and the provider's answer is not known;
 * - `created`: the provider created the server, and bills it;
 * - `refused`: no server was created, and nothing was bought;
 * - `unknown`: the answer was lost, and the key that could tell is gone or refused.
 */
export type ServerOrderState = 'sending' | 'created' | 'refused' | 'unknown';

/**
 * Where the deletion of an ordered server stands, at its provider:
 * - `sending`: confirmed, and the provider's answer is not known;
 * - `done`: it exists no more;
 * - `refused`: it was left alone, or nobody can tell. It may be asked again.
 */
export type ServerDeletionState = 'sending' | 'done' | 'refused';

export interface ServerOrderRecord {
  /** The label its server carries at the provider. */
  readonly id: string;
  readonly organizationId: string;
  readonly provider: ServerProviderName;
  /** The key it was sent with; null once an owner removed it. */
  readonly providerId: string | null;
  readonly keyVersion: number;
  /** What the server presents itself to; null once the pairing was deleted, after its hour. */
  readonly pairingId: string | null;
  readonly name: string;
  readonly type: string;
  readonly place: string;
  /** The city of the place, as the provider named it. */
  readonly city: string;
  readonly currency: string;
  /** What the owner confirmed. */
  readonly monthly: MonthlyPrice;
  readonly state: ServerOrderState;
  /** Why no server was created, by its code. */
  readonly refusal: string | null;
  /** The server's identifier at the provider. */
  readonly serverId: number | null;
  /** Its public IPv4 address, and the IPv6 network that is its own. */
  readonly address: string | null;
  readonly network: string | null;
  /** The server it became here, once it joined; that one may have been removed since. */
  readonly nodeId: string | null;
  /** Null while nobody asked to delete it at its provider. */
  readonly deletion: ServerDeletionState | null;
  /** Why it was not deleted, by its code. */
  readonly deletionRefusal: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What the operations of an order keep (ADR 0036): never the key, the script nor its reference. */
export interface ServerOrderIntent {
  readonly orderId: string;
}

/** The server that the provider created for an order. */
export interface ServerOrderResult {
  readonly serverId: number;
  readonly address: string | null;
  readonly network: string | null;
}

/** A server that is gone from its provider. */
export interface ServerDeletionResult {
  /** False when it had been deleted already, by somebody else or by an attempt that lost its answer. */
  readonly found: boolean;
}

/**
 * How long a server may still appear for an order whose answer was lost. Hetzner creates one in
 * seconds, and gives up on a request long before.
 */
export const ORDER_LOST_AFTER_MS = 10 * 60 * 1000;

const ORDER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function serverOrderIntent(value: unknown): ServerOrderIntent | undefined {
  const { orderId } = fields(value);
  return typeof orderId === 'string' && ORDER_ID.test(orderId) ? { orderId } : undefined;
}

export function serverOrderResult(value: unknown): ServerOrderResult | undefined {
  const { serverId, address, network } = fields(value);
  if (typeof serverId !== 'number' || !Number.isSafeInteger(serverId) || serverId <= 0)
    return undefined;
  if (!optionalText(address) || !optionalText(network)) return undefined;
  return { serverId, address, network };
}

export function serverDeletionResult(value: unknown): ServerDeletionResult | undefined {
  const { found } = fields(value);
  return typeof found === 'boolean' ? { found } : undefined;
}

function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function optionalText(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= 49);
}
