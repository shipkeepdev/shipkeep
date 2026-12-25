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
  /**
   * Deletes the server of an order, found by both identifiers. False when there is none: deleted
   * already, or a server that Shipkeep did not order.
   */
  remove(key: Secret, serverId: number, orderId: string): Promise<boolean>;
}

/** The adapter of each provider. */
export const SERVER_PROVIDER_CLIENTS = Symbol('ServerProviderClients');
export type ServerProviderClients = Readonly<Record<ServerProviderName, ServerProvider>>;

export const PROVIDER_TRANSACTION = Symbol('ProviderTransaction');
export interface ProviderTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}

export const CONNECTED_PROVIDER_STORE = Symbol('ConnectedProviderStore');
/** The providers of an organization and their keys, inside its tenant transaction. */
export interface ConnectedProviderStore {
  list(organizationId: string): Promise<readonly ConnectedProvider[]>;
  find(organizationId: string, id: string): Promise<ConnectedProvider | undefined>;
  /** The key, decrypted for one use. */
  key(organizationId: string, id: string): Promise<Secret | undefined>;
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
  /** The newest first. */
  list(organizationId: string, limit: number): Promise<readonly ServerOrderRecord[]>;
  /** What became of an order that is being sent; nothing for one that ended. */
  end(
    order: Pick<ServerOrderRecord, 'organizationId' | 'id'>,
    end:
      | ({ readonly state: 'created' } & Omit<ServerOrderResult, 'network'>)
      | { readonly state: 'refused'; readonly refusal: string }
      | { readonly state: 'unknown' },
    now: Date,
  ): Promise<void>;
}
