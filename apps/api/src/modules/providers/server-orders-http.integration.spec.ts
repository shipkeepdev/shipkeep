import { createHash, randomBytes } from 'node:crypto';

import { type INestApplication, ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';
import { PairingRequests } from '../fleet/application/pairing-requests';
import { INSTALLER_SOURCE } from '../fleet/application/ports';
import { ExternalOperations } from '../operations/application/external-operations';

import {
  type OrderResult,
  SERVER_PROVIDER_CLIENTS,
  type ServerOrder,
  type ServerProvider,
} from './application/ports';
import { ServerOrders } from './application/server-orders';
import type { OrderedServer } from './domain/hetzner-api';
import { refusal } from './domain/refusal';

const FAKE_KEY = `fake${'A'.repeat(56)}1111`;
const OTHER_KEY = `fake${'B'.repeat(56)}2222`;
const pins = { installer: 'c'.repeat(64), amd64: 'a'.repeat(64), arm64: 'b'.repeat(64) };
const facts = {
  hostname: 'web-1',
  system: 'Ubuntu 24.04.4 LTS',
  architecture: 'x86_64',
  processors: 4,
  memoryBytes: 8_000_000_000,
  diskFreeBytes: 74_000_000_000,
  diskTotalBytes: 80_000_000_000,
};

/** Hetzner, as the orders see it; its client has its own spec. */
class FakeHetzner implements ServerProvider {
  /** What was bought, by the label it carries. */
  readonly servers = new Map<string, OrderedServer>();
  readonly sent: ServerOrder[] = [];
  readonly held: boolean[] = [];
  inTransaction: () => boolean = () => false;
  answer: 'created' | 'refused' | 'lost' | 'lost, and created' = 'created';
  monthly = { net: 899, gross: 1070 };
  available = true;
  down = false;
  forgotten = false;

  private asked<T>(value: T): Promise<T> {
    this.held.push(this.inTransaction());
    if (this.down) return Promise.reject(new ServiceUnavailableException());
    return this.forgotten ? Promise.reject(refusal('key_unknown')) : Promise.resolve(value);
  }
  tryKey() {
    return this.asked(undefined);
  }
  catalogue() {
    return this.asked({
      currency: 'EUR',
      places: [{ id: 'nbg1', city: 'Nuremberg', country: 'DE' }],
      offers: [
        {
          type: 'cx33',
          place: 'nbg1',
          processors: 4,
          dedicated: false,
          architecture: 'x86' as const,
          memoryGb: 8,
          diskGb: 80,
          monthly: this.monthly,
          available: this.available,
        },
      ],
    });
  }
  publicKeys() {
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
  findOrdered(_key: Secret, orderId: string) {
    return this.asked(this.answer === 'lost, and created' ? undefined : this.servers.get(orderId));
  }
  remove(): never {
    throw new Error('nothing is deleted here');
  }
}

interface Order {
  id: string;
  name: string;
  state: string;
  refusal: string | null;
  address: string | null;
  pairingId: string | null;
}

/** ADR 0044: an order over HTTP, with PostgreSQL and the restricted runtime role. */
describe('ordering a server over HTTP', () => {
  const hetzner = new FakeHetzner();
  const publicUrl = process.env['API_PUBLIC_URL'];
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let app: INestApplication;
  let admin: Client;
  let provider: string;
  let count = 0;
  const choice = (changes: object = {}) => ({
    name: `web-${String(++count)}`,
    type: 'cx33',
    place: 'nbg1',
    currency: 'EUR',
    monthly: { net: 899, gross: 1070 },
    publicKeys: [7],
    password: fixture.password.expose(),
    ...changes,
  });
  const connect = async (key: string) => {
    // The attempts with a password are counted for each account; the limit has its own tests.
    await fixture.prisma.identityThrottle.deleteMany();
    const connected = await fixture
      .post(`${fixture.root}/server-providers`, 'owner', {
        provider: 'hetzner',
        key,
        password: fixture.password.expose(),
      })
      .expect(201);
    return (connected.body as { id: string }).id;
  };
  const send = async (changes: object = {}, actor: TenantActor = 'owner') => {
    await fixture.prisma.identityThrottle.deleteMany();
    return fixture.post(
      `${fixture.root}/server-providers/${provider}/orders`,
      actor,
      choice(changes),
    );
  };
  const order = async (changes: object = {}) => {
    const answer = await send(changes);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    return answer.body as Order;
  };
  const listed = async (id: string) =>
    (
      (await fixture.get(`${fixture.root}/server-orders`, 'admin').expect(200)).body as {
        items: Order[];
      }
    ).items.find((one) => one.id === id);
  /** Recovery takes the order up, `minutes` after it was recorded. */
  const recover = async ({ id }: Order, minutes = 0) => {
    const { rows } = await admin.query<{ id: string }>(
      `UPDATE external_operations SET created_at = created_at - make_interval(mins => $2)
       WHERE intent->>'orderId' = $1 RETURNING id`,
      [id, minutes],
    );
    const { organizationId } = fixture;
    return app.get(ExternalOperations).run(organizationId, rows[0]?.id ?? '');
  };
  const audited = async (id: string) =>
    (
      await auditLog().findMany({
        where: { targetType: 'server_order', targetId: id },
        orderBy: { createdAt: 'asc' },
      })
    ).map(({ action, actorId }) => [action, actorId]);
  const confirmed = () => ['server_order.confirmed', fixture.actors.owner.id];

  beforeAll(async () => {
    process.env['API_PUBLIC_URL'] = 'https://panel.example.com';
    fixture = await tenantHttpFixture([
      { token: SERVER_PROVIDER_CLIENTS, value: { hetzner } },
      { token: INSTALLER_SOURCE, value: { pins: () => Promise.resolve(pins) } },
    ]);
    app = fixture.app;
    const database = app.get(PrismaUnitOfWork);
    hetzner.inTransaction = () => database.inTransaction();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    if (publicUrl === undefined) Reflect.deleteProperty(process.env, 'API_PUBLIC_URL');
    else process.env['API_PUBLIC_URL'] = publicUrl;
    // A provider is never waited for with a transaction open.
    expect(hetzner.held.length).toBeGreaterThan(5);
    expect(hetzner.held).not.toContain(true);
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM server_orders');
    await admin.query('DELETE FROM server_providers');
    await fixture.prisma.identityThrottle.deleteMany();
    Object.assign(hetzner, {
      answer: 'created',
      monthly: { net: 899, gross: 1070 },
      available: true,
      down: false,
      forgotten: false,
    });
    hetzner.sent.length = 0;
    hetzner.servers.clear();
    provider = await connect(FAKE_KEY);
  });

  it('sends the order once, then accepts the server that calls from its address', async () => {
    const placed = await order({ name: 'web-ordered' });
    expect(placed).toEqual({
      id: placed.id,
      provider: 'hetzner',
      name: 'web-ordered',
      type: 'cx33',
      place: 'nbg1',
      city: 'Nuremberg',
      currency: 'EUR',
      monthly: { net: 899, gross: 1070 },
      state: 'created',
      refusal: null,
      address: '8.8.8.8',
      pairingId: expect.any(String) as string,
      createdAt: expect.any(String) as string,
    });
    expect(await listed(placed.id)).toEqual(placed);
    expect(hetzner.sent).toHaveLength(1);
    const [{ firstBoot, ...sent }] = hetzner.sent;
    expect(sent).toEqual({
      id: placed.id,
      name: 'web-ordered',
      type: 'cx33',
      place: 'nbg1',
      publicKeys: [7],
    });
    expect(await audited(placed.id)).toEqual([confirmed(), ['server_order.created', null]]);

    // The server runs what it was given, and nobody types a code.
    const reference = / --pairing ([A-Za-z0-9_-]{22})\./.exec(firstBoot)?.[1] ?? '';
    const secret = randomBytes(32).toString('base64url');
    const requests = app.get(PairingRequests);
    await requests.present({
      reference: new Secret(reference),
      secretHash: createHash('sha256').update(secret).digest('hex'),
      facts,
      sourceAddress: '8.8.8.8',
    });
    expect(await requests.answer(new Secret(secret))).toEqual({
      state: 'confirmed',
      name: 'web-ordered',
    });
    const page = await fixture
      .get(`${fixture.root}/server-pairings/${placed.pairingId ?? ''}`, 'admin')
      .expect(200);
    expect(page.body).toMatchObject({ servers: [{ state: 'confirmed', name: 'web-ordered' }] });

    // Neither the key, nor the script or what it carries, is written with the order.
    const { rows } = await admin.query<{ kept: string }>(
      `SELECT coalesce(string_agg(o::text, ''), '') || (SELECT string_agg(e::text, '')
         FROM external_operations e WHERE e.kind = 'server_order') AS kept FROM server_orders o`,
    );
    const events = JSON.stringify(await auditLog().findMany());
    for (const secretText of [FAKE_KEY, reference, 'install.sh'])
      for (const kept of [rows[0]?.kept ?? '', events, JSON.stringify(placed)])
        expect(kept).not.toContain(secretText);
  });

  it('says why the provider refused, and gives the name back', async () => {
    hetzner.answer = 'refused';
    const placed = await order({ name: 'web-again' });
    expect(placed).toMatchObject({ state: 'refused', refusal: 'provider_limit_reached' });
    expect(await audited(placed.id)).toEqual([confirmed(), ['server_order.refused', null]]);
    hetzner.answer = 'created';
    expect(await order({ name: 'web-again' })).toMatchObject({ state: 'created' });
  });

  it('finds the server after a lost answer, and never orders another one', async () => {
    hetzner.answer = 'lost, and created';
    const placed = await order();
    expect(placed).toMatchObject({ state: 'sending', address: null });
    // Until it is known, nothing else is bought.
    const second = await send();
    expect([second.status, (second.body as { code: string }).code]).toEqual([
      409,
      'server_order_in_progress',
    ]);
    await expect(recover(placed)).rejects.toThrow('no server carries this order yet');
    hetzner.down = true;
    await expect(recover(placed, 11)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await listed(placed.id)).toMatchObject({ state: 'sending' });
    Object.assign(hetzner, { answer: 'created', down: false });
    await recover(placed);
    expect(await listed(placed.id)).toMatchObject({ state: 'created', address: '8.8.8.8' });
    expect(hetzner.sent).toHaveLength(1);
    expect(await audited(placed.id)).toEqual([confirmed(), ['server_order.created', null]]);
  });

  it('says that nothing was ordered when no server came of a lost answer', async () => {
    hetzner.answer = 'lost';
    const placed = await order({ name: 'web-lost' });
    await expect(recover(placed, 9)).rejects.toThrow('no server carries this order yet');
    await expect(recover(placed, 2)).rejects.toMatchObject({ code: 'provider_not_created' });
    expect(await listed(placed.id)).toMatchObject({
      state: 'refused',
      refusal: 'provider_not_created',
    });
    hetzner.answer = 'created';
    expect(await order({ name: 'web-lost' })).toMatchObject({ state: 'created' });
    expect(hetzner.sent).toHaveLength(2);
  });

  it.each([
    [
      'was removed',
      () => admin.query('DELETE FROM server_providers').then(() => connect(OTHER_KEY)),
    ],
    ['was replaced', () => connect(OTHER_KEY)],
    ['is refused', () => Promise.resolve((hetzner.forgotten = true))],
  ])('never says that nothing was ordered when the key %s', async (_, lose) => {
    hetzner.answer = 'lost';
    const placed = await order();
    await lose();
    await expect(recover(placed)).rejects.toThrow('no server carries this order yet');
    await recover(placed, 11);
    expect(await listed(placed.id)).toMatchObject({ state: 'unknown', refusal: null });
    expect(await audited(placed.id)).toEqual([confirmed(), ['server_order.unknown', null]]);
  });

  it('sends nothing when another attempt came first', async () => {
    // A process that stopped between the record and the sending: recovery looks, and buys nothing.
    hetzner.answer = 'lost';
    const placed = await order();
    await expect(recover(placed)).rejects.toThrow();
    await expect(recover(placed)).rejects.toThrow();
    expect(hetzner.sent).toHaveLength(1);
  });

  it('refuses a price that went up, and a type that is gone', async () => {
    const refused = async (changes: object, code: string) => {
      const answer = await send(changes);
      expect([answer.status, (answer.body as { code: string }).code]).toEqual([409, code]);
    };
    await refused({ monthly: { net: 898, gross: 1070 } }, 'server_price_changed');
    await refused({ monthly: { net: 899, gross: 1069 } }, 'server_price_changed');
    await refused({ currency: 'USD' }, 'server_price_changed');
    await refused({ type: 'cx99' }, 'provider_sold_out');
    await refused({ place: 'mars' }, 'provider_sold_out');
    hetzner.available = false;
    await refused({}, 'provider_sold_out');
    expect(hetzner.sent).toHaveLength(0);
    // A price that went down is the owner's gain.
    Object.assign(hetzner, { available: true, monthly: { net: 799, gross: 951 } });
    expect(await order()).toMatchObject({ monthly: { net: 799, gross: 951 } });
  });

  it('takes an owner with their password, and one order out of two at once', async () => {
    // An administrator adds servers, and spends nothing.
    expect((await send({}, 'admin')).status).toBe(404);
    expect((await send({}, 'outsider')).status).toBe(404);
    expect((await send({ password: 'not the password' })).status).toBe(401);
    expect(hetzner.sent).toHaveLength(0);
    // Below the route, whose limit lets one of the two through: both have the right password.
    const { id: userId, securityVersion } = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.owner.id },
    });
    const context = { userId, securityVersion, ip: '127.0.0.1', userAgent: 'test' };
    const buy = () => {
      const { password: _, ...chosen } = choice();
      const { organizationId, password } = fixture;
      return app.get(ServerOrders).order(context, organizationId, provider, chosen, password, {});
    };
    const answers = await Promise.allSettled([buy(), buy()]);
    expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(answers.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { code: 'server_order_in_progress' },
    });
    expect(hetzner.sent).toHaveLength(1);
  });

  it.each([
    { name: 'web 1; reboot' },
    { name: 'x' },
    { type: 'cx33&place=x' },
    { type: 'x'.repeat(64) },
    { place: '../servers' },
    { currency: 'eur' },
    { monthly: { net: '899', gross: 1070 } },
    { monthly: { net: 899 } },
    { monthly: { net: Number.MAX_SAFE_INTEGER, gross: 1070 } },
    { publicKeys: ['7'] },
    { publicKeys: [0] },
    { publicKeys: Array.from({ length: 21 }, (_, i) => i + 1) },
    { firstBoot: '#!/bin/bash\nreboot' },
  ])('does not take %j', async (changes) => {
    expect((await send(changes)).status).toBe(400);
    expect(hetzner.sent).toHaveLength(0);
  });
});
