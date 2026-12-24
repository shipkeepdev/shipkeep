import { Inject, Injectable } from '@nestjs/common';

import { isPublicAddress } from '../../../platform/net/public-address';
import type { AddressReach, PortState, WebPort } from '../domain/web-reach';

export const WEB_PORT_PROBE = Symbol('WebPortProbe');
/** Opens a connection to a port and closes it at once: nothing is sent, and nothing is read. */
export interface WebPortProbe {
  probe(address: string, port: WebPort): Promise<PortState>;
}

/** How long an answer serves the next request, so that an open page does not repeat the question. */
const KEPT_MS = 5_000;
/** Addresses asked at once by the whole control plane, two connections each. */
const MAX_ASKED = 64;

/**
 * Asks, from the control plane, whether addresses that administrators declared for their servers
 * answer on ports 80 and 443 (#973). Public addresses only, whoever declared them, and those two
 * ports only; its routes have a limit of their own (`reach`).
 */
@Injectable()
export class WebReach {
  private readonly kept = new Map<
    string,
    { readonly at: number; readonly reach: Promise<AddressReach> }
  >();
  private asked = 0;

  constructor(@Inject(WEB_PORT_PROBE) private readonly probe: WebPortProbe) {}

  of(addresses: readonly string[], now = Date.now()): Promise<AddressReach[]> {
    for (const [address, { at }] of this.kept) if (now - at >= KEPT_MS) this.kept.delete(address);
    return Promise.all([...new Set(addresses)].map((address) => this.one(address, now)));
  }

  private one(address: string, now: number): Promise<AddressReach> {
    const kept = this.kept.get(address);
    if (kept) return kept.reach;
    if (!isPublicAddress(address) || this.asked >= MAX_ASKED)
      return Promise.resolve({ address, http: 'unknown', https: 'unknown' });
    const reach = this.ask(address);
    this.kept.set(address, { at: now, reach });
    return reach;
  }

  private async ask(address: string): Promise<AddressReach> {
    this.asked += 1;
    try {
      const [http, https] = await Promise.all([
        this.probe.probe(address, 80),
        this.probe.probe(address, 443),
      ]);
      return { address, http, https };
    } finally {
      this.asked -= 1;
    }
  }
}
