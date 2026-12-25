import { createHash, randomBytes } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { agentCsr, enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryHetzner } from '../../testing/memory-hetzner';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';
import { EnrollNode } from '../fleet/application/enroll-node';
import { PairingRequests } from '../fleet/application/pairing-requests';
import { INSTALLER_SOURCE } from '../fleet/application/ports';
import { ExternalOperations } from '../operations/application/external-operations';

import { SERVER_PROVIDER_CLIENTS } from './application/ports';

const FAKE_KEY = `fake${'A'.repeat(56)}1111`;
const OTHER_KEY = `fake${'B'.repeat(56)}2222`;
const ADDRESS = '8.8.8.8';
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

interface Order {
  id: string;
  name: string;
  state: string;
  nodeId: string | null;
  deletion: string | null;
  deletionRefusal: string | null;
}

/** ADR 0044, rule 7: an ordered server deleted at its provider, over HTTP and with PostgreSQL. */
describe('deleting an ordered server at its provider', () => {
  const hetzner = new MemoryHetzner();
  const publicUrl = process.env['API_PUBLIC_URL'];
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let app: INestApplication;
  let admin: Client;
  let provider: string;
  let count = 0;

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
  const order = async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    const answer = await fixture.post(
      `${fixture.root}/server-providers/${provider}/orders`,
      'owner',
      {
        name: `web-${String(++count)}`,
        type: 'cx33',
        place: 'nbg1',
        currency: 'EUR',
        monthly: { net: 899, gross: 1070 },
        publicKeys: [],
        password: fixture.password.expose(),
      },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    return answer.body as Order;
  };
  const ask = (action: string, target: string, name: string, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, { action, target, name });
  const confirm = async ({ id, name }: Order) =>
    ((await ask('provider_server.delete', id, name).expect(201)).body as { token: string }).token;
  const remove = (id: string, confirmation: string, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/server-orders/${id}/delete-server`, actor, { confirmation });
  const deleted = async (placed: Order) =>
    (await remove(placed.id, await confirm(placed)).expect(200)).body as Order;
  const refused = async (placed: Order, confirmation: string, code: string) => {
    const answer = await remove(placed.id, confirmation);
    expect([answer.status, (answer.body as { code: string }).code]).toEqual([409, code]);
  };
  const listed = async ({ id }: Order, query = '') =>
    (
      (await fixture.get(`${fixture.root}/server-orders${query}`, 'admin').expect(200)).body as {
        items: Order[];
      }
    ).items.find((one) => one.id === id);
  /** Recovery takes the deletion up. */
  const recover = async ({ id }: Order) => {
    const { rows } = await admin.query<{ id: string }>(
      `SELECT id FROM external_operations
       WHERE kind = 'server_deletion' AND intent->>'orderId' = $1 ORDER BY created_at DESC`,
      [id],
    );
    return app.get(ExternalOperations).run(fixture.organizationId, rows[0]?.id ?? '');
  };
  const audited = async ({ id }: Order) =>
    (
      await auditLog().findMany({
        where: { targetType: 'server_order', targetId: id },
        orderBy: { createdAt: 'asc' },
      })
    )
      .map(({ action, actorId }) => [action.replace('server_order.', ''), actorId])
      .slice(2);
  const confirmed = () => ['deletion_confirmed', fixture.actors.owner.id];
  /** The server runs its first-boot script; what it is told, and the token it is given. */
  const boot = async () => {
    const script = hetzner.sent.at(-1)?.firstBoot ?? '';
    const reference = / --pairing ([A-Za-z0-9_-]{22})\./.exec(script)?.[1] ?? '';
    const secret = new Secret(randomBytes(32).toString('base64url'));
    const requests = app.get(PairingRequests);
    await requests.present({
      reference: new Secret(reference),
      secretHash: createHash('sha256').update(secret.expose()).digest('hex'),
      facts,
      sourceAddress: ADDRESS,
    });
    const { value } = await requests.joinToken(secret);
    const enroll = async () =>
      app.get(EnrollNode).execute({
        joinToken: value,
        csrPem: await agentCsr(),
        facts: { hostname: 'web' },
        agentVersion: '0.1.0',
      });
    return { answer: () => requests.answer(secret), enroll };
  };
  const removeNode = async (nodeId: string, name: string) => {
    const { body } = await ask('node.remove', nodeId, name).expect(201);
    const { token: confirmation } = body as { token: string };
    await fixture
      .post(`${fixture.root}/nodes/${nodeId}/remove`, 'owner', { confirmation })
      .expect(204);
  };
  /** The same server, connected by hand: from an address, and with those an administrator declares. */
  const connectByHand = async (ip?: string, declared: string[] = []) => {
    const name = `hand-${String(++count)}`;
    const nodeId = await enrollTestNode(fixture, { name, facts: {}, ...(ip ? { ip } : {}) });
    await admin.query('UPDATE nodes SET public_addresses = $2 WHERE id = $1', [nodeId, declared]);
    return { nodeId, name };
  };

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
    try {
      // A provider is never waited for with a transaction open.
      expect(hetzner.held.length).toBeGreaterThan(5);
      expect(hetzner.held).not.toContain(true);
    } finally {
      await admin.end();
      await fixture.close();
    }
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM server_orders');
    await admin.query('DELETE FROM server_providers');
    await admin.query(`UPDATE nodes SET status = 'removed'`);
    hetzner.reset();
    provider = await connect(FAKE_KEY);
  });

  it('waits until the server left Shipkeep, then deletes it once', async () => {
    const placed = await order();
    const { nodeId } = await (await boot()).enroll();
    // The page of a server finds the order it came from, and only that one.
    expect(await listed(placed, `?nodeId=${nodeId}`)).toMatchObject({ nodeId, deletion: null });
    expect(await listed(placed, `?nodeId=${placed.id}`)).toBeUndefined();

    const confirmation = await confirm(placed);
    await refused(placed, confirmation, 'provider_server_connected');
    expect(hetzner.removals).toBe(0);
    await removeNode(nodeId, placed.name);
    // Removed here, it stays there and goes on costing: nothing deleted it on the way.
    expect(hetzner.servers.size).toBe(1);

    // What was refused did not spend the token.
    const { body } = await remove(placed.id, confirmation).expect(200);
    expect(body).toMatchObject({ state: 'created', nodeId, deletion: 'done' });
    expect(hetzner.servers.size).toBe(0);
    expect(await listed(placed)).toEqual(body);
    expect(await audited(placed)).toEqual([confirmed(), ['server_deleted', null]]);

    await ask('provider_server.delete', placed.id, placed.name).expect(404);
    await refused(placed, confirmation, 'provider_server_deleted');
    expect(hetzner.removals).toBe(1);
  });

  it('refuses while the same machine is connected under another request', async () => {
    const placed = await order();
    await connectByHand(undefined, [ADDRESS]);
    await refused(placed, await confirm(placed), 'provider_server_connected');
    expect(hetzner.servers.size).toBe(1);
  });

  it.each([
    ['its IPv4 address', `::ffff:${ADDRESS}`],
    ['its IPv6 network', '2a01:4f8:c17::1'],
  ])('knows a server connected by hand from %s, without a declared one', async (_, ip) => {
    const placed = await order();
    const byHand = await connectByHand(ip);
    expect(await listed(placed, `?nodeId=${byHand.nodeId}`)).toMatchObject({ id: placed.id });
    await refused(placed, await confirm(placed), 'provider_server_connected');
    await removeNode(byHand.nodeId, byHand.name);
    // Its own pairing never served, and does not serve any more.
    const { enroll } = await boot();
    expect(await deleted(placed)).toMatchObject({ deletion: 'done' });
    await expect(enroll()).rejects.toMatchObject({ code: 'join_token_rejected' });
  });

  it('knows a server that came back, and leaves the order of another one alone', async () => {
    const placed = await order();
    const { nodeId } = await (await boot()).enroll();
    await removeNode(nodeId, placed.name);
    await connectByHand('8.8.4.4');
    expect(await listed(placed)).toMatchObject({ nodeId });
    const back = await connectByHand(ADDRESS);
    expect(await listed(placed)).toMatchObject({ nodeId: back.nodeId });
    await refused(placed, await confirm(placed), 'provider_server_connected');

    // The provider gave its address to the next one, which has an order of its own.
    await removeNode(back.nodeId, back.name);
    const next = await order();
    const other = await connectByHand(ADDRESS);
    expect(await listed(next)).toMatchObject({ nodeId: other.nodeId });
    expect(await listed(placed)).toMatchObject({ nodeId: back.nodeId });
  });

  it('keeps a server that was still to join from ever joining', async () => {
    const ended = () =>
      auditLog().count({
        where: {
          action: 'fleet.server_pairing.ended',
          metadata: { path: ['reason'], equals: 'deleted' },
        },
      });
    const placed = await order();
    const { answer, enroll } = await boot();
    const before = await ended();
    expect(await deleted(placed)).toMatchObject({ deletion: 'done', nodeId: null });
    expect(await answer()).toMatchObject({ state: 'refused' });
    await expect(enroll()).rejects.toMatchObject({ code: 'join_token_rejected' });
    expect(await ended()).toBe(before + 1);
  });

  it.each([
    ['is busy', 'busy'],
    ['lost its answer', 'lost'],
  ] as const)('goes on until the provider answers, when it %s', async (_, removal) => {
    const placed = await order();
    hetzner.removal = removal;
    expect(await deleted(placed)).toMatchObject({ deletion: 'sending', deletionRefusal: null });
    await refused(placed, await confirm(placed), 'provider_server_deleting');
    hetzner.down = true;
    await expect(recover(placed)).rejects.toThrow();
    expect(await listed(placed)).toMatchObject({ deletion: 'sending' });
    Object.assign(hetzner, { removal: 'deleted', down: false });
    await recover(placed);
    expect(await listed(placed)).toMatchObject({ deletion: 'done' });
    expect(hetzner.servers.size).toBe(0);
    expect(await audited(placed)).toEqual([confirmed(), ['server_deleted', null]]);
  });

  it('says why the server is still there, and may be asked again', async () => {
    const placed = await order();
    hetzner.removal = 'protected';
    expect(await deleted(placed)).toMatchObject({
      deletion: 'refused',
      deletionRefusal: 'provider_protected',
    });
    hetzner.forgotten = true;
    expect(await deleted(placed)).toMatchObject({ deletionRefusal: 'provider_key_unknown' });
    Object.assign(hetzner, { removal: 'deleted', forgotten: false });
    expect(await deleted(placed)).toMatchObject({ deletion: 'done', deletionRefusal: null });
    expect(await audited(placed)).toEqual([
      confirmed(),
      ['deletion_refused', null],
      confirmed(),
      ['deletion_refused', null],
      confirmed(),
      ['server_deleted', null],
    ]);
  });

  it('leaves alone a server that lost the label of its order', async () => {
    const placed = await order();
    const [server] = hetzner.servers.values();
    hetzner.servers.set(placed.id, { ...server, orderId: null });
    expect(await deleted(placed)).toMatchObject({ deletionRefusal: 'provider_server_not_ours' });
    expect(hetzner.servers.size).toBe(1);
  });

  it('never says that a server is gone because another key does not show it', async () => {
    const [placed] = [await order()];
    await connect(OTHER_KEY);
    hetzner.sees = false;
    expect(await deleted(placed)).toMatchObject({
      deletion: 'refused',
      deletionRefusal: 'provider_server_unseen',
    });
    // Another key of the same project does.
    hetzner.sees = true;
    expect(await deleted(placed)).toMatchObject({ deletion: 'done' });
  });

  it('says that it is gone when the key it was ordered with shows it no more', async () => {
    const placed = await order();
    // In the console of the provider.
    hetzner.servers.clear();
    expect(await deleted(placed)).toMatchObject({ deletion: 'done' });
  });

  it('needs the provider to be connected', async () => {
    const placed = await order();
    const confirmation = await confirm(placed);
    const disconnect = () => admin.query('DELETE FROM server_providers');
    await disconnect();
    await refused(placed, confirmation, 'provider_not_connected');
    await connect(FAKE_KEY);
    hetzner.removal = 'busy';
    await remove(placed.id, confirmation).expect(200);
    await disconnect();
    await expect(recover(placed)).rejects.toMatchObject({ code: 'provider_not_connected' });
    expect(await listed(placed)).toMatchObject({ deletionRefusal: 'provider_not_connected' });
    expect(hetzner.servers.size).toBe(1);
  });

  it.each([
    ['by the address it came from', [ADDRESS]],
    ['by its declared address', [undefined, [ADDRESS]]],
  ] as const)('keeps a server connected again meanwhile, known %s', async (_, [ip, declared]) => {
    const placed = await order();
    hetzner.down = true;
    expect(await deleted(placed)).toMatchObject({ deletion: 'sending' });
    await connectByHand(ip, declared && [...declared]);
    hetzner.down = false;
    await expect(recover(placed)).rejects.toMatchObject({ code: 'provider_server_connected' });
    expect(await listed(placed)).toMatchObject({ deletionRefusal: 'provider_server_connected' });
    expect([hetzner.servers.size, hetzner.removals]).toEqual([1, 1]);
  });

  it('takes an owner, and a token for this very server', async () => {
    const [placed, other] = [await order(), await order()];
    for (const actor of ['admin', 'outsider'] as const)
      await ask('provider_server.delete', placed.id, placed.name, actor).expect(404);
    await ask('provider_server.delete', placed.id, other.name).expect(400);
    await ask('provider_server.delete', 'web-1', 'web-1').expect(404);
    const confirmation = await confirm(placed);
    await remove(placed.id, confirmation, 'admin').expect(404);
    await remove(other.id, confirmation).expect(400, /confirmation_rejected/);
    await remove(placed.id, 'x.y.z').expect(400, /confirmation_rejected/);
    await remove(placed.id, '').expect(400);
    await remove(placed.id, 'x'.repeat(2049)).expect(400);
    for (const id of ['1', '..%2F..%2Fnodes', `${placed.id}%20`])
      await remove(id, confirmation).expect(400);
    expect(hetzner.removals).toBe(0);
    // An order without a server has nothing to delete.
    hetzner.answer = 'refused';
    const none = await order();
    await ask('provider_server.delete', none.id, none.name).expect(404);
    await remove(none.id, confirmation).expect(404);
  });

  it('is asked once out of two at once', async () => {
    const placed = await order();
    const tokens = [await confirm(placed), await confirm(placed)];
    const answers = await Promise.all(tokens.map((token) => remove(placed.id, token)));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await audited(placed)).toEqual([confirmed(), ['server_deleted', null]]);
  });
});
