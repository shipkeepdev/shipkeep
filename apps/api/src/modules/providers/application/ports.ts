import type { Secret } from '@shipkeep/domain';

import type { OrderedServer, ProviderPublicKey } from '../domain/hetzner-api';
import type { Refusal } from '../domain/refusal';
import type { Catalogue } from '../domain/server-offer';
import type { ServerOrderRecord, ServerOrderResult } from '../domain/server-order';
import type { ConnectedProvider, ServerProviderName } from '../domain/server-provider';

/** An order as the provider receives it (ADR 0044). */
export interface ServerOrder {
  /** Its identifier here, carried by the server as a label. */
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly place: string;
  /** Public keys the provider already has, that open the server to its owner. */
  readonly publicKeys: readonly number[];
  /** Kept by the provider and readable on the server: it holds no secret. */
  readonly firstBoot: string;
}

/**
 * What became of an order. `unknown` is neither a success nor a refusal: the answer was lost, and
 * the server may exist. It is looked for by its label; the order is never sent again by itself.
 */
export type OrderResult =
  | { readonly outcome: 'ordered'; readonly server: OrderedServer }
  | { readonly outcome: 'refused'; readonly reason: Refusal }
  | { readonly outcome: 'unknown' };

/**
 * What became of a server to delete. `absent`: the key shows none with this identifier, because it is
 * deleted or in another project. `not_ours`: it does not carry the label of the order, and was left alone.
 */
export type Removal = 'deleted' | 'absent' | 'not_ours';

/**
 * A provider of servers, by its API and with an organization's key (ADR 0044). Except where it says
 * otherwise, a call throws when the provider refuses it or cannot be reached.
 */
export interface ServerProvider {
  /** Why the key cannot be used; undefined when it reads and writes. Buys and changes nothing. */
  tryKey(key: Secret): Promise<Refusal | undefined>;
  catalogue(key: Secret): Promise<Catalogue>;
  publicKeys(key: Secret): Promise<readonly ProviderPublicKey[]>;
  /** Sends the order once. A lost answer is an outcome of its own, never an error. */
  order(key: Secret, order: ServerOrder): Promise<OrderResult>;
  /** The server that carries this order as its label, if there is one. */
  findOrdered(key: Secret, orderId: string): Promise<OrderedServer | undefined>;
  /** Deletes the server of an order, found by both identifiers. */
  remove(key: Secret, serverId: number, orderId: string): Promise<Removal>;
}

/** The adapter of each provider. */
export const SERVER_PROVIDER_CLIENTS = Symbol('ServerProviderClients');
export type ServerProviderClients = Readonly<Record<ServerProviderName, ServerProvider>>;

export const PROVIDER_TRANSACTION = Symbol('ProviderTransaction');
export interface ProviderTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}

/** A provider and its key, as one read gave them. */
export interface OpenedProvider {
  readonly connected: ConnectedProvider;
  readonly key: Secret;
}

export const CONNECTED_PROVIDER_STORE = Symbol('ConnectedProviderStore');
/** The providers of an organization and their keys, inside its tenant transaction. */
export interface ConnectedProviderStore {
  list(organizationId: string): Promise<readonly ConnectedProvider[]>;
  find(organizationId: string, id: string): Promise<ConnectedProvider | undefined>;
  /** With the key of now, whichever one an order was sent with. */
  named(
    organizationId: string,
    provider: ServerProviderName,
  ): Promise<ConnectedProvider | undefined>;
  /**
   * With its key, decrypted for one use. One read gives both: a key that is replaced meanwhile never
   * passes for the one an order was sent with.
   */
  open(
    organizationId: string,
    which: Pick<ConnectedProvider, 'id'> | Pick<ConnectedProvider, 'provider'>,
  ): Promise<OpenedProvider | undefined>;
  /** Keeps a key that was tried, in the place of the one there was for this provider. */
  connect(
    organizationId: string,
    provider: ServerProviderName,
    key: Secret,
    now: Date,
  ): Promise<ConnectedProvider>;
  /** What was removed, or undefined when there was none. */
  remove(organizationId: string, id: string): Promise<ConnectedProvider | undefined>;
}

export const SERVER_ORDER_STORE = Symbol('ServerOrderStore');
/** The orders of an organization, inside its tenant transaction. */
export interface ServerOrderStore {
  /** Records an order about to be sent; refused while another one is. */
  insert(order: ServerOrderRecord): Promise<void>;
  find(organizationId: string, id: string): Promise<ServerOrderRecord | undefined>;
  /** The newest first; the one a server came from when `nodeId` names it. */
  list(
    organizationId: string,
    limit: number,
    nodeId?: string,
  ): Promise<readonly ServerOrderRecord[]>;
  /** The server of a pairing joined: the order it was opened for is its own. False without one. */
  joined(organizationId: string, pairingId: string, nodeId: string): Promise<boolean>;
  /** The orders whose server exists, as far as Shipkeep knows, the newest first. */
  standing(organizationId: string): Promise<readonly ServerOrderRecord[]>;
  /** The server of an order joined by another way than its own pairing. */
  became(order: Pick<ServerOrderRecord, 'organizationId' | 'id'>, nodeId: string): Promise<void>;
  /** Records a deletion about to be sent; false when one is under way or done. */
  deleting(order: Pick<ServerOrderRecord, 'organizationId' | 'id'>, now: Date): Promise<boolean>;
  /** What became of a deletion that is being sent: without a refusal, the server is gone. */
  deleted(
    order: Pick<ServerOrderRecord, 'organizationId' | 'id'>,
    refusal: string | null,
    now: Date,
  ): Promise<void>;
  /** What became of an order that is being sent; nothing for one that ended. */
  end(
    order: Pick<ServerOrderRecord, 'organizationId' | 'id'>,
    end:
      | ({ readonly state: 'created' } & ServerOrderResult)
      | { readonly state: 'refused'; readonly refusal: string }
      | { readonly state: 'unknown' },
    now: Date,
  ): Promise<void>;
}
