import { Inject, Injectable } from '@nestjs/common';
import { type Actor, ConflictError, SYSTEM_ACTOR } from '@shipkeep/domain';

import { AppConfig } from '../../../platform/config/app-config';
import { gatewayAddress } from '../../../platform/config/gateway-address';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { isPublicAddress } from '../../../platform/net/public-address';
import { serverPairingEnded } from '../domain/events';
import { firstBootScript, type PairingTarget } from '../domain/first-boot';
import { assertNodeName } from '../domain/node';
import { generatePairingReference, orderedAddresses, pairingOpen } from '../domain/server-pairing';

import { PairingLifecycle } from './pairing-lifecycle';
import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
  FLEET_TRANSACTION,
  type FleetTransaction,
  INSTALLER_SOURCE,
  type InstallerSource,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './ports';

/** The first-boot script of a pairing, by its reference. */
export type FirstBoot = (reference: string) => string;

export interface AwaitedServer {
  readonly pairingId: string;
  /** Kept by the provider and readable on the server: it holds no secret. */
  readonly firstBoot: string;
}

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
    @Inject(INSTALLER_SOURCE) private readonly installer: InstallerSource,
    @Inject(CERTIFICATE_AUTHORITY) private readonly ca: CertificateAuthority,
    private readonly config: AppConfig,
    private readonly lifecycle: PairingLifecycle,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * What a server runs when it starts. Read before anything is ordered: a panel without HTTPS, or
   * without a built installer, can give a new server nothing to run.
   */
  async firstBoot(): Promise<FirstBoot> {
    const pins = await this.installer.pins();
    const target: PairingTarget = {
      gatewayAddress: gatewayAddress(this.config),
      caFingerprint: await this.ca.caFingerprint(),
    };
    const { origin } = new URL(this.config.get('API_PUBLIC_URL'));
    const script = (reference: string) => {
      const text = pins && firstBootScript(origin, pins, target, reference);
      if (text === undefined)
        throw new ConflictError(
          'server_installer_unavailable',
          'This panel cannot install a server that it orders: it needs an https:// address and its built installer.',
        );
      return text;
    };
    script(generatePairingReference());
    return script;
  }

  /** Opens the pairing of a server about to be ordered, and keeps its name for it. */
  open(
    organizationId: string,
    name: string,
    firstBoot: FirstBoot,
    actor: Actor,
    now = new Date(),
  ): Promise<AwaitedServer> {
    assertNodeName(name);
    return this.transaction.runTenant(organizationId, async () => {
      const { id, reference } = await this.lifecycle.open(organizationId, name, actor, now);
      return { pairingId: id, firstBoot: firstBoot(reference.expose()) };
    });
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
