import { Inject, Injectable } from '@nestjs/common';
import { createEvent, NotFoundError, type Permission, type Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { ProviderPublicKey } from '../domain/hetzner-api';
import { refusal } from '../domain/refusal';
import type { Catalogue } from '../domain/server-offer';
import type { ConnectedProvider, ServerProviderName } from '../domain/server-provider';

import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_PROVIDER_CLIENTS,
  type ServerProviderClients,
} from './ports';

type Manage = Exclude<Permission, 'profile.read'>;

/** What the page needs to order a server. */
export interface ProviderOffers {
  readonly catalogue: Catalogue;
  readonly publicKeys: readonly ProviderPublicKey[];
}

/**
 * The providers an organization orders its servers from (ADR 0044). A key can spend the owner's
 * money, so connecting one takes an owner, with the password and the second factor. The provider is
 * always asked outside a transaction, after the permission was checked.
 */
@Injectable()
export class ConnectedProviders {
  constructor(
    @Inject(CONNECTED_PROVIDER_STORE) private readonly store: ConnectedProviderStore,
    @Inject(SERVER_PROVIDER_CLIENTS) private readonly clients: ServerProviderClients,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** For whoever adds servers: the page says which provider is connected, whoever may order. */
  list(context: SecurityContext, organizationId: string): Promise<readonly ConnectedProvider[]> {
    return this.scoped(context, 'node.manage', organizationId, () =>
      this.store.list(organizationId),
    );
  }

  /**
   * Tries a key, then keeps it in the place of the one there was. The trial comes before the
   * password and the second factor: a key that does not work costs no one-time code.
   */
  async connect(
    context: SecurityContext,
    organizationId: string,
    input: { readonly provider: ServerProviderName; readonly key: Secret },
    password: Secret,
    factor: MfaProofInput,
  ): Promise<ConnectedProvider> {
    const { provider, key } = input;
    await this.scoped(context, 'integration.manage', organizationId, () => Promise.resolve());
    const reason = await this.clients[provider].tryKey(key);
    if (reason) throw refusal(reason);
    return this.accounts.reauthenticated(context, password, factor, async () => {
      await this.access.require(context.userId, 'integration.manage', { organizationId });
      return this.transaction.runTenant(organizationId, async () => {
        const now = new Date();
        const connected = await this.store.connect(organizationId, provider, key, now);
        await this.audit('connected', context, organizationId, connected, now);
        return connected;
      });
    });
  }

  /** Forgets a key. The servers ordered with it stay at the provider, and go on costing. */
  remove(context: SecurityContext, organizationId: string, id: string): Promise<void> {
    return this.scoped(context, 'integration.manage', organizationId, async () => {
      const removed = await this.store.remove(organizationId, id);
      if (!removed) throw new NotFoundError('resource');
      await this.audit('removed', context, organizationId, removed, new Date());
    });
  }

  /** What the provider sells now, with its prices, and the public keys the owner has there. */
  async offers(
    context: SecurityContext,
    organizationId: string,
    id: string,
  ): Promise<ProviderOffers> {
    const { connected, key } = await this.forOrders(context, organizationId, id);
    const client = this.clients[connected.provider];
    const [catalogue, publicKeys] = await Promise.all([
      client.catalogue(key),
      client.publicKeys(key),
    ]);
    return { catalogue, publicKeys };
  }

  /** The provider and its key, for whoever may spend the owner's money. */
  forOrders(
    context: SecurityContext,
    organizationId: string,
    id: string,
  ): Promise<{ readonly connected: ConnectedProvider; readonly key: Secret }> {
    return this.scoped(context, 'billing.manage', organizationId, async () => {
      const connected = await this.store.find(organizationId, id);
      const key = connected && (await this.store.key(organizationId, id));
      if (!key) throw new NotFoundError('resource');
      return { connected, key };
    });
  }

  private scoped<T>(
    context: SecurityContext,
    permission: Manage,
    organizationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, permission, { organizationId });
      return this.transaction.runTenant(organizationId, work);
    });
  }

  private audit(
    action: 'connected' | 'removed',
    context: SecurityContext,
    organizationId: string,
    { id, provider, version }: ConnectedProvider,
    now: Date,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `server_provider.${action}`,
        organizationId,
        actor: resourceActor(context),
        target: { type: 'server_provider', id },
        payload: { provider, version },
        occurredAt: now,
      }),
    ]);
  }
}
