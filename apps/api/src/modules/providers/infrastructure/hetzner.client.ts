import { ServiceUnavailableException } from '@nestjs/common';
import { InvalidInputError, type Secret } from '@shipkeep/domain';

import { discard, readBounded } from '../../../platform/http/bounded-read';
import type { OrderResult, Removal, ServerOrder, ServerProvider } from '../application/ports';
import {
  catalogueOf,
  errorCodeOf,
  listPageOf,
  ORDER_LABEL,
  type OrderedServer,
  orderedServerOf,
  type ProviderPublicKey,
  publicKeyOf,
  serverOf,
} from '../domain/hetzner-api';
import { type Refusal, refusal, refusalOf } from '../domain/refusal';
import type { Catalogue } from '../domain/server-offer';

const API = 'https://api.hetzner.cloud/v1';
const TIMEOUT_MS = 10_000;
/** Hetzner creates the server before it answers. */
const ORDER_TIMEOUT_MS = 30_000;
/** Every type with its prices is a few hundred kilobytes. */
const MAX_ANSWER = 2 << 20;
/** What a page holds at most, and how many are read: more than the types, places or keys there are. */
const PAGE = 50;
const MAX_PAGES = 5;
/** Hetzner's keys are 64 letters and digits. Checked loosely: only what a header can carry. */
const KEY = /^[A-Za-z0-9]{32,256}$/;
const ORDER_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Cloud-init's own limit at Hetzner. */
const MAX_FIRST_BOOT = 32 * 1024;
const IMAGE = 'ubuntu-24.04';

/** One request, without following redirects; production uses `fetch`. */
export type HetznerFetch = (url: string, init: RequestInit) => Promise<Response>;

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/**
 * Hetzner Cloud (ADR 0044), from its published specification. Only `api.hetzner.cloud`, no
 * redirect, bounded answers, and Hetzner's text never repeated: it may quote the request. The calls
 * are the ones below and no others.
 */
export class HetznerClient implements ServerProvider {
  constructor(private readonly send: HetznerFetch = (url, init) => fetch(url, init)) {}

  /**
   * Hetzner has no call that tells what a key may do. A public key without a name and without a key
   * can never be created: a key that writes is told that the input is invalid, one that reads is
   * told that it may not.
   */
  async tryKey(key: Secret): Promise<Refusal | undefined> {
    if (!KEY.test(key.expose())) return 'key_unknown';
    const { status, body } = await this.call(key, 'POST', '/ssh_keys', {
      name: '',
      public_key: '',
    });
    if (status === 422 && errorCodeOf(body) === 'invalid_input') return undefined;
    const reason = refusalOf(status, errorCodeOf(body));
    if (reason === 'key_unknown' || reason === 'key_reads_only') return reason;
    throw unavailable();
  }

  async catalogue(key: Secret): Promise<Catalogue> {
    const [places, types, pricing] = await Promise.all([
      this.list(key, '/locations', 'locations'),
      this.list(key, '/server_types', 'server_types'),
      this.read(key, '/pricing'),
    ]);
    const catalogue = catalogueOf(places, types, pricing.body);
    if (!catalogue) throw unavailable();
    return catalogue;
  }

  async publicKeys(key: Secret): Promise<readonly ProviderPublicKey[]> {
    const keys = await this.list(key, '/ssh_keys', 'ssh_keys');
    return keys.flatMap((raw) => publicKeyOf(raw) ?? []);
  }

  async order(key: Secret, order: ServerOrder): Promise<OrderResult> {
    if (!ORDER_ID.test(order.id) || Buffer.byteLength(order.firstBoot) > MAX_FIRST_BOOT)
      throw new InvalidInputError('order_invalid', 'This order cannot be sent.');
    let answer: Answer;
    try {
      answer = await this.call(
        key,
        'POST',
        '/servers',
        {
          name: order.name,
          server_type: order.type,
          location: order.place,
          image: IMAGE,
          ssh_keys: order.publicKeys,
          user_data: order.firstBoot,
          labels: { [ORDER_LABEL]: order.id },
          start_after_create: true,
          public_net: { enable_ipv4: true, enable_ipv6: true },
        },
        ORDER_TIMEOUT_MS,
      );
    } catch {
      return { outcome: 'unknown' };
    }
    const { status, body } = answer;
    const server = status === 201 ? serverOf(body) : undefined;
    if (server) return { outcome: 'ordered', server };
    const reason = refusalOf(status, errorCodeOf(body));
    return reason ? { outcome: 'refused', reason } : { outcome: 'unknown' };
  }

  async findOrdered(key: Secret, orderId: string): Promise<OrderedServer | undefined> {
    if (!ORDER_ID.test(orderId)) return undefined;
    const label = encodeURIComponent(`${ORDER_LABEL}=${orderId}`);
    const page = listPageOf(
      (await this.read(key, `/servers?label_selector=${label}`)).body,
      'servers',
    );
    if (!page) throw unavailable();
    // The label is read again: a selector that was ignored would give any server of the project.
    return page.items.map(orderedServerOf).find((server) => server?.orderId === orderId);
  }

  async remove(key: Secret, serverId: number, orderId: string): Promise<Removal> {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) return 'absent';
    const path = `/servers/${String(serverId)}`;
    const found = await this.call(key, 'GET', path);
    if (found.status === 404) return 'absent';
    const server = found.status === 200 ? serverOf(found.body) : undefined;
    if (!server) throw this.failure(found);
    if (server.id !== serverId || server.orderId !== orderId) return 'not_ours';
    const removed = await this.call(key, 'DELETE', path);
    if (removed.status !== 200 && removed.status !== 404) throw this.failure(removed);
    return 'deleted';
  }

  private async list(key: Secret, path: string, name: string): Promise<readonly unknown[]> {
    const items: unknown[] = [];
    let next: number | null = 1;
    for (let pages = 0; next !== null && pages < MAX_PAGES; pages++) {
      const answer = await this.read(key, `${path}?page=${String(next)}&per_page=${String(PAGE)}`);
      const page = listPageOf(answer.body, name);
      if (!page) throw unavailable();
      items.push(...page.items);
      next = page.next;
    }
    return items;
  }

  private async read(key: Secret, path: string): Promise<Answer> {
    const answer = await this.call(key, 'GET', path);
    if (answer.status !== 200) throw this.failure(answer);
    return answer;
  }

  private failure({ status, body }: Answer): Error {
    const reason = refusalOf(status, errorCodeOf(body));
    return reason ? refusal(reason) : unavailable();
  }

  private async call(
    key: Secret,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: object,
    timeout = TIMEOUT_MS,
  ): Promise<Answer> {
    let response: Response;
    try {
      response = await this.send(`${API}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${key.expose()}`,
          'user-agent': 'shipkeep',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw unavailable();
    }
    if (response.status < 200 || (response.status >= 300 && response.status < 400)) {
      await discard(response);
      throw unavailable();
    }
    const text = await readBounded(response, MAX_ANSWER, unavailable);
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      // An error page of a proxy, or an answer that was cut: its status still says something.
      return { status: response.status, body: undefined };
    }
  }
}

function unavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException('Hetzner could not be reached. Try again in a moment.');
}
