import { ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';

import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  SERVER_PROVIDER_CLIENTS,
  type ServerProvider,
} from './application/ports';
import type { Refusal } from './domain/refusal';

/** Obviously fake values, of the length of a real key. */
const FIRST = `fake${'A'.repeat(56)}1111`;
const SECOND = `fake${'B'.repeat(56)}2222`;

/** Hetzner, as the commands see it; its client has its own spec. */
class FakeHetzner implements ServerProvider {
  readonly keys: string[] = [];
  /** Whether a transaction was open while the provider was asked. */
  readonly held: boolean[] = [];
  inTransaction: () => boolean = () => false;
  refuses: Refusal | undefined;
  down = false;

  private asked(key: Secret): void {
    this.held.push(this.inTransaction());
    this.keys.push(key.expose());
    if (this.down) throw new ServiceUnavailableException();
  }
  tryKey(key: Secret): Promise<Refusal | undefined> {
    this.asked(key);
    return Promise.resolve(this.refuses);
  }
  catalogue(key: Secret) {
    this.asked(key);
    return Promise.resolve({
      currency: 'EUR',
      places: [{ id: 'nbg1', city: 'Nuremberg', country: 'DE' }],
      offers: [
        {
          type: 'cx23',
          place: 'nbg1',
          processors: 2,
          dedicated: false,
          architecture: 'x86' as const,
          memoryGb: 4,
          diskGb: 40,
          monthly: { net: 649, gross: 773 },
          available: true,
        },
      ],
    });
  }
  publicKeys(key: Secret) {
    this.asked(key);
    return Promise.resolve([{ id: 7, name: 'laptop' }]);
  }
  order(): never {
    throw new Error('nothing is ordered here');
  }
  findOrdered(): never {
    throw new Error('nothing is ordered here');
  }
  remove(): never {
    throw new Error('nothing is ordered here');
  }
}

interface Connected {
  id: string;
  provider: string;
  keyHint: string;
}

/** ADR 0044: the key of a provider over HTTP, with PostgreSQL and the restricted runtime role. */
describe('server providers over HTTP', () => {
  const hetzner = new FakeHetzner();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const path = () => `${fixture.root}/server-providers`;
  const body = (key: string, changes: object = {}) => ({
    provider: 'hetzner',
    key,
    password: fixture.password.expose(),
    ...changes,
  });
  const connect = async (key: string): Promise<Connected> => {
    // The attempts with a password are counted for each account; the limit has its own tests.
    await fixture.prisma.identityThrottle.deleteMany();
    return (await fixture.post(path(), 'owner', body(key)).expect(201)).body as Connected;
  };
  const listed = async (actor: TenantActor = 'owner') =>
    ((await fixture.get(path(), actor).expect(200)).body as { items: Connected[] }).items;
  const stored = <T>(work: (store: ConnectedProviderStore) => Promise<T>) =>
    fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        work(fixture.app.get<ConnectedProviderStore>(CONNECTED_PROVIDER_STORE)),
      );

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: SERVER_PROVIDER_CLIENTS, value: { hetzner } }]);
    const database = fixture.app.get(PrismaUnitOfWork);
    hetzner.inTransaction = () => database.inTransaction();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterEach(() => {
    // A provider is never waited for with a transaction open.
    expect(hetzner.held).not.toContain(true);
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM server_providers');
    await fixture.prisma.identityThrottle.deleteMany();
    hetzner.keys.length = 0;
    hetzner.held.length = 0;
    hetzner.refuses = undefined;
    hetzner.down = false;
  });

  it('tries a key, then keeps it encrypted, and never shows it again', async () => {
    const connected = await connect(FIRST);
    expect(connected).toEqual({
      id: connected.id,
      provider: 'hetzner',
      keyHint: '1111',
      triedAt: expect.any(String),
      createdAt: expect.any(String),
    });
    expect(hetzner.keys).toEqual([FIRST]);
    expect(hetzner.held).toEqual([false]);
    // An administrator, who adds servers, sees that it is connected.
    expect(await listed('admin')).toEqual([connected]);

    const events = await auditLog().findMany({ where: { action: 'server_provider.connected' } });
    expect(events.at(-1)).toMatchObject({
      organizationId: fixture.organizationId,
      targetId: connected.id,
      metadata: { provider: 'hetzner', version: 1 },
    });
    const rows = await admin.query<{ row: string }>(
      'SELECT row_to_json(t)::text AS row FROM server_providers t',
    );
    const row = rows.rows[0]?.row ?? '';
    expect(row).toContain('"key_hint":"1111"');
    const everywhere = [row, JSON.stringify([await listed(), events])];
    for (const place of everywhere) {
      expect(place).not.toContain(FIRST);
      expect(place).not.toContain(Buffer.from(FIRST).toString('hex'));
    }
    expect(
      (
        await stored((store) => store.open(fixture.organizationId, { id: connected.id }))
      )?.key.expose(),
    ).toBe(FIRST);
  });

  it.each<[Refusal, string]>([
    ['key_unknown', 'provider_key_unknown'],
    ['key_reads_only', 'provider_key_reads_only'],
  ])('keeps no key that the provider refuses (%s)', async (reason, code) => {
    hetzner.refuses = reason;
    const refused = await fixture.post(path(), 'owner', body(FIRST)).expect(409);
    expect(refused.body).toMatchObject({ code });
    expect(JSON.stringify(refused.body)).not.toContain(FIRST);
    expect(await listed()).toEqual([]);
  });

  it('keeps nothing while the provider does not answer', async () => {
    hetzner.down = true;
    await fixture.post(path(), 'owner', body(FIRST)).expect(503);
    expect(await listed()).toEqual([]);
  });

  it('takes the password of the owner, after the key was tried', async () => {
    const wrong = { password: 'not the password at all' };
    await fixture.post(path(), 'owner', body(FIRST, wrong)).expect(401);
    expect(await listed()).toEqual([]);
  });

  it('puts another key in the place of the first, and a mixed row does not decrypt', async () => {
    const first = await connect(FIRST);
    const { rows } = await admin.query<{ key_enc: Buffer }>('SELECT key_enc FROM server_providers');
    const second = await connect(SECOND);
    expect(second).toMatchObject({ id: first.id, keyHint: '2222' });
    expect(await listed()).toEqual([second]);
    const open = () => stored((store) => store.open(fixture.organizationId, { id: first.id }));
    const opened = await open();
    expect(opened?.key.expose()).toBe(SECOND);
    expect(opened?.connected).toMatchObject({ id: first.id, version: 2 });
    // The first key put back under the second one's version.
    await admin.query('UPDATE server_providers SET key_enc = $1', [rows[0]?.key_enc]);
    await expect(open()).rejects.toMatchObject({ code: 'server_provider_unreadable' });
  });

  it('gives one row when two owners connect at the same time', async () => {
    const connected = await Promise.all(
      [FIRST, SECOND].map((key) =>
        stored((store) =>
          store.connect(fixture.organizationId, 'hetzner', new Secret(key), new Date()),
        ),
      ),
    );
    expect(connected.map(({ version }) => version).sort()).toEqual([1, 2]);
    const [last, ...others] = await listed();
    expect(others).toEqual([]);
    expect(last.keyHint).toBe(connected.find(({ version }) => version === 2)?.keyHint);
  });

  it('names the key that went when another one takes its place at the same time', async () => {
    const { id } = await connect(FIRST);
    const { organizationId } = fixture;
    const [removed, replaced] = await Promise.all([
      stored((store) => store.remove(organizationId, id)),
      stored((store) => store.connect(organizationId, 'hetzner', new Secret(SECOND), new Date())),
    ]);
    const left = await listed();
    // Whichever came first: what was removed is not what is left.
    expect(removed?.version).toBe(left.length ? 1 : 2);
    expect(left.map((one) => one.id)).toEqual(left.length ? [replaced.id] : []);
  });

  it('gives an owner what the provider sells, and the keys they have there', async () => {
    const { id } = await connect(FIRST);
    const { body: offers } = await fixture.get(`${path()}/${id}/offers`, 'owner').expect(200);
    expect(offers).toEqual({
      currency: 'EUR',
      places: [{ id: 'nbg1', city: 'Nuremberg', country: 'DE' }],
      offers: [
        {
          type: 'cx23',
          place: 'nbg1',
          processors: 2,
          dedicated: false,
          architecture: 'x86',
          memoryGb: 4,
          diskGb: 40,
          monthly: { net: 649, gross: 773 },
          available: true,
        },
      ],
      publicKeys: [{ id: 7, name: 'laptop' }],
    });
    expect(hetzner.keys).toEqual([FIRST, FIRST, FIRST]);
    // The bill is the owner's: an administrator does not order.
    await fixture.get(`${path()}/${id}/offers`, 'admin').expect(404);
  });

  it('forgets a key when an owner asks, and only then', async () => {
    const { id } = await connect(FIRST);
    await fixture.post(`${path()}/${id}/remove`, 'admin', {}).expect(404);
    expect(await listed()).toHaveLength(1);
    await fixture.post(`${path()}/${id}/remove`, 'owner', {}).expect(204);
    expect(await listed()).toEqual([]);
    await fixture.post(`${path()}/${id}/remove`, 'owner', {}).expect(404);
    await fixture.get(`${path()}/${id}/offers`, 'owner').expect(404);
    const events = await auditLog().findMany({ where: { action: 'server_provider.removed' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      targetId: id,
      metadata: { provider: 'hetzner', version: 1 },
    });
  });

  it('keeps the key of an organization out of the reach of another', async () => {
    const { id } = await connect(FIRST);
    const foreign = `/api/v1/organizations/${fixture.foreignId}/server-providers`;
    expect((await fixture.get(foreign, 'owner').expect(200)).body).toEqual({ items: [] });
    await fixture.get(`${foreign}/${id}/offers`, 'owner').expect(404);
    await fixture.post(`${foreign}/${id}/remove`, 'owner', {}).expect(404);
    const store = fixture.app.get<ConnectedProviderStore>(CONNECTED_PROVIDER_STORE);
    const seen = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.foreignId, () => store.open(fixture.organizationId, { id }));
    expect(seen).toBeUndefined();
    expect(await listed()).toHaveLength(1);
  });
});
