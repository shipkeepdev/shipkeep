import { Injectable } from '@angular/core';

import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type ServerProvider = Schema<'ServerProviderDto'>;
export type ServerOffers = Schema<'ServerOffersDto'>;
export type ServerOffer = Schema<'ServerOfferDto'>;
export type ServerOrder = Schema<'ServerOrderDto'>;
export type MonthlyPrice = Schema<'MonthlyPriceDto'>;

/** Where the owner makes keys, and sees what they pay for. */
export const HETZNER_CONSOLE = 'https://console.hetzner.com/';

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
  /** The last twenty orders, the newest first. */
  async orders(organizationId: string): Promise<readonly ServerOrder[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/server-orders', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** Values the browser request filter replaces; required by the generated types. */
  private browser(): { Origin: string; 'X-Shipkeep-CSRF': string } {
    return { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
  }
}
