import { ServiceUnavailableException } from '@nestjs/common';
import type { Secret } from '@shipkeep/domain';

import type {
  OrderResult,
  Removal,
  ServerOrder,
  ServerProvider,
} from '../modules/providers/application/ports';
import type { OrderedServer, ProviderPublicKey } from '../modules/providers/domain/hetzner-api';
import { refusal } from '../modules/providers/domain/refusal';
import type { Catalogue } from '../modules/providers/domain/server-offer';

/** Hetzner, as the control plane sees it; the client that calls it has its own spec. */
export class MemoryHetzner implements ServerProvider {
  /** What was bought, by the label it carries. */
  readonly servers = new Map<string, OrderedServer>();
  readonly sent: ServerOrder[] = [];
  readonly held: boolean[] = [];
  inTransaction: () => boolean = () => false;
  answer: 'created' | 'refused' | 'lost' | 'lost, and created' = 'created';
  /** How a deletion ends; `lost`: the server is gone, and the answer with it. */
  removal: 'deleted' | 'lost' | 'busy' | 'protected' = 'deleted';
  /** How many times a deletion was asked. */
  removals = 0;
  /** Whether the key opens the project where the servers are. */
  sees = true;
  monthly = { net: 899, gross: 1070 };
  available = true;
  down = false;
  forgotten = false;

  reset(): void {
    const { inTransaction, held } = this;
    Object.assign(this, new MemoryHetzner(), { inTransaction, held });
  }

  private asked<T>(value: T): Promise<T> {
    this.held.push(this.inTransaction());
    if (this.down) return Promise.reject(new ServiceUnavailableException());
    return this.forgotten ? Promise.reject(refusal('key_unknown')) : Promise.resolve(value);
  }
  tryKey(): Promise<undefined> {
    return this.asked(undefined);
  }
  catalogue(): Promise<Catalogue> {
    return this.asked({
      currency: 'EUR',
      places: [{ id: 'nbg1', city: 'Nuremberg', country: 'DE' }],
      offers: [
        {
          type: 'cx33',
          place: 'nbg1',
          processors: 4,
          dedicated: false,
          architecture: 'x86',
          memoryGb: 8,
          diskGb: 80,
          monthly: this.monthly,
          available: this.available,
        },
      ],
    });
  }
  publicKeys(): Promise<ProviderPublicKey[]> {
    return this.asked([]);
  }
  async order(key: Secret, order: ServerOrder): Promise<OrderResult> {
    await this.asked(key);
    this.sent.push(order);
    if (this.answer === 'refused') return { outcome: 'refused', reason: 'limit_reached' };
    if (this.answer !== 'lost')
      this.servers.set(order.id, {
        id: 42 + this.servers.size,
        orderId: order.id,
        address: '8.8.8.8',
        network: '2a01:4f8:c17::/64',
      });
    const server = this.servers.get(order.id);
    return this.answer === 'created' && server
      ? { outcome: 'ordered', server }
      : { outcome: 'unknown' };
  }
  findOrdered(_key: Secret, orderId: string): Promise<OrderedServer | undefined> {
    return this.asked(this.answer === 'lost, and created' ? undefined : this.servers.get(orderId));
  }
  async remove(key: Secret, serverId: number, orderId: string): Promise<Removal> {
    this.removals++;
    await this.asked(key);
    const server = [...this.servers.values()].find(({ id }) => id === serverId);
    if (!this.sees || !server) return 'absent';
    if (server.orderId !== orderId) return 'not_ours';
    if (this.removal === 'busy' || this.removal === 'protected') throw refusal(this.removal);
    this.servers.delete(orderId);
    if (this.removal === 'lost') throw new ServiceUnavailableException();
    return 'deleted';
  }
}
