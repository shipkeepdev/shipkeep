import { Inject, Injectable } from '@nestjs/common';
import { type Actor, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { isPublicAddress } from '../../../platform/net/public-address';
import { serverPairingEnded } from '../domain/events';
import { assertNodeName } from '../domain/node';
import { orderedAddresses, pairingOpen } from '../domain/server-pairing';

import { type OpenedPairing, PairingLifecycle } from './pairing-lifecycle';
import {
  FLEET_TRANSACTION,
  type FleetTransaction,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './ports';

/**
 * What the order of a server needs of the fleet (ADR 0044): a pairing whose server is accepted by
 * the address its provider gave it, without a code. Each call joins the transaction of the order,
 * whose caller checked who asks.
 */
@Injectable()
export class OrderedServers {
  constructor(
    @Inject(SERVER_PAIRING_STORE) private readonly pairings: ServerPairingStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly lifecycle: PairingLifecycle,
    private readonly events: DomainEventBus,
  ) {}

  /** Opens the pairing of a server about to be ordered, and keeps its name for it. */
  open(
    organizationId: string,
    name: string,
    actor: Actor,
    now = new Date(),
  ): Promise<OpenedPairing> {
    assertNodeName(name);
    return this.transaction.runTenant(organizationId, () =>
      this.lifecycle.open(organizationId, name, actor, now),
    );
  }

  /** The provider created the server. It may have presented itself already. */
  created(
    organizationId: string,
    pairingId: string,
    given: { readonly ipv4: string | null; readonly ipv6: string | null },
    now = new Date(),
  ): Promise<void> {
    return this.transaction.runTenant(organizationId, async () => {
      const pairing = await this.pairings.lock(organizationId, pairingId);
      if (!pairing || !pairingOpen(pairing, now)) return;
      const addresses = orderedAddresses(given, isPublicAddress);
      await this.pairings.expect(organizationId, pairingId, addresses);
      await this.lifecycle.acceptOrdered(
        { ...pairing, orderedAddresses: addresses },
        await this.pairings.candidates(organizationId, pairingId),
        now,
      );
    });
  }

  /** No server was created: its name is free again, and its command opens nothing. */
  notCreated(organizationId: string, pairingId: string, now = new Date()): Promise<void> {
    return this.transaction.runTenant(organizationId, async () => {
      const pairing = await this.pairings.lock(organizationId, pairingId);
      if (!pairing || !pairingOpen(pairing, now)) return;
      await this.pairings.end(organizationId, pairingId);
      await this.events.publish([
        serverPairingEnded({
          organizationId,
          pairingId,
          reason: 'not_created',
          actor: SYSTEM_ACTOR,
        }),
      ]);
    });
  }
}
