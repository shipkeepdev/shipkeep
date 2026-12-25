import { Injectable } from '@angular/core';

import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

import type { FleetNode } from './fleet-api';

export type ServerProvider = Schema<'ServerProviderDto'>;
export type ServerOffers = Schema<'ServerOffersDto'>;
export type ServerOffer = Schema<'ServerOfferDto'>;
export type ServerOrder = Schema<'ServerOrderDto'>;
export type MonthlyPrice = Schema<'MonthlyPriceDto'>;

/** Where the owner makes keys, and sees what they pay for. */
export const HETZNER_CONSOLE = 'https://console.hetzner.com/';

/** It exists at its provider, as far as anybody knows, and costs. */
export function billed({ state, deletion }: ServerOrder): boolean {
  return state === 'created' && deletion !== 'done';
}

/** The providers an organization orders servers from, and its orders (ADR 0044). */
@Injectable({ providedIn: 'root' })
export class ServerOrdersApi extends WorkspaceApi {
  async providers(organizationId: string): Promise<readonly ServerProvider[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/server-providers', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** Tries the key, then keeps it in the place of the one there was. */
  connect(
    organizationId: string,
    body: Schema<'ConnectServerProviderDto'>,
  ): Promise<ServerProvider> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/server-providers', {
        body,
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** Forgets the key: the servers ordered with it stay at the provider. */
  async disconnect(organizationId: string, providerId: string): Promise<void> {
    await this.execute(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/server-providers/{providerId}/remove',
        { params: { path: { organizationId, providerId }, header: this.browser() } },
      ),
    );
  }
  /** What the provider sells now, and the public keys the owner has there. */
  offers(organizationId: string, providerId: string): Promise<ServerOffers> {
    return this.required(() =>
      this.client.GET(
        '/api/v1/organizations/{organizationId}/server-providers/{providerId}/offers',
        { params: { path: { organizationId, providerId } } },
      ),
    );
  }
  /** Spends money. A provider that refuses is an answer: the order says why. */
  order(
    organizationId: string,
    providerId: string,
    body: Schema<'OrderServerDto'>,
  ): Promise<ServerOrder> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/server-providers/{providerId}/orders',
        { body, params: { path: { organizationId, providerId }, header: this.browser() } },
      ),
    );
  }
  /** The last twenty orders, the newest first; or that of one server, however old. */
  async orders(organizationId: string, nodeId?: string): Promise<readonly ServerOrder[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/server-orders', {
          params: { path: { organizationId }, query: nodeId ? { nodeId } : {} },
        }),
      )
    ).items;
  }
  /**
   * The order that a server came from, while its provider bills it. One that enrolled from another
   * address, as through a proxy, is known by those declared for it.
   */
  async orderOf(
    organizationId: string,
    { id, publicAddresses }: Pick<FleetNode, 'id' | 'publicAddresses'>,
  ): Promise<ServerOrder | null> {
    const own = (await this.orders(organizationId, id)).find(billed);
    if (own || !publicAddresses.length) return own ?? null;
    const last = (await this.orders(organizationId)).filter(billed);
    return last.find(({ address }) => address && publicAddresses.includes(address)) ?? null;
  }
  /** Deletes an ordered server at its provider, with its disk, on its typed name (SPEC 3.6). */
  async deleteServer(
    organizationId: string,
    { id, name }: Pick<ServerOrder, 'id' | 'name'>,
  ): Promise<ServerOrder> {
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'provider_server.delete', target: id, name },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/server-orders/{orderId}/delete-server',
        {
          body: { confirmation: token },
          params: { path: { organizationId, orderId: id }, header: this.browser() },
        },
      ),
    );
  }
  /** Values the browser request filter replaces; required by the generated types. */
  private browser(): { Origin: string; 'X-Shipkeep-CSRF': string } {
    return { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
  }
}
