import { Client } from 'pg';

import { CONTROL_PLANE_HOST } from '../../platform/config/control-plane-host';
import { DOMAIN_RESOLVER, type DomainResolver } from '../../platform/net/domain-resolver';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { NodeConnections } from './application/node-connections';
import { NODE_STORE, type NodeStore } from './application/ports';
import { WEB_PORT_PROBE, type WebPortProbe } from './application/web-reach';

const PANEL = 'panel.shipkeep.example';
/** Answers by domain, whatever the random label under it; `undefined` is a failed lookup. */
const ANSWERS: Readonly<Record<string, readonly string[] | undefined>> = {
  'apps.example.com': ['8.8.8.8'],
  'half.example.com': ['8.8.8.8', '1.1.1.1'],
  'other.example.com': ['9.9.9.9'],
  'inside.example.com': ['10.0.0.5'],
  'none.example.com': [],
  'failed.example.com': undefined,
  // The third is the first again, as a record of the other family can hold it.
  [PANEL]: ['9.9.9.10', '10.0.0.5', '::ffff:9.9.9.10', '2606:4700:4700:0:0:0:0:1111'],
};
const asked: string[] = [];
const resolver: DomainResolver = {
  addresses: (hostname) => {
    asked.push(hostname);
    return Promise.resolve(ANSWERS[hostname] ?? ANSWERS[hostname.replace(/^[^.]+\./, '')]);
  },
};

/** Every connection the control plane would open, answered here instead of on the internet. */
const connected: string[] = [];
const probe: WebPortProbe = {
  probe: (address, port) => {
    connected.push(`${address} ${String(port)}`);
    return Promise.resolve(address === '8.8.8.8' && port === 443 ? 'silent' : 'refused');
  },
};

/** ADR 0039, section 3: the domain of a server's applications, its record, its public address. */
describe('the domain of a server over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let nodeId: string;
  let other: string;
  const root = (id = nodeId) => `${fixture.root}/nodes/${id}`;
  const set = (domain: unknown, actor: 'admin' | 'owner' | 'member' = 'admin', id = nodeId) =>
    fixture.post(`${root(id)}/application-domain`, actor, { domain });

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: DOMAIN_RESOLVER, value: resolver },
      { token: CONTROL_PLANE_HOST, value: PANEL },
      { token: WEB_PORT_PROBE, value: probe },
    ]);
    nodeId = await enrollTestNode(fixture, { name: 'edge-domain', facts: {} });
    other = await enrollTestNode(fixture, { name: 'edge-other', facts: {} });
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await fixture.close();
  });

  it('is set, changed and cleared by an administrator, and audited', async () => {
    const saved = await set('Apps.Example.com').expect(200);
    expect(saved.body).toMatchObject({ id: nodeId, applicationDomain: 'apps.example.com' });
    // The same domain records nothing more.
    await set('apps.example.com').expect(200);
    await set(null, 'owner').expect(200);
    const events = await auditLog().findMany({
      where: { action: 'fleet.node.application_domain_changed', targetId: nodeId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => [event.actorId, event.metadata])).toEqual([
      [
        fixture.actors.admin.id,
        { name: 'edge-domain', domain: 'apps.example.com', previous: null },
      ],
      [
        fixture.actors.owner.id,
        { name: 'edge-domain', domain: null, previous: 'apps.example.com' },
      ],
    ]);
  });

  it('refuses a bad name, the name of the control plane, and whoever may not manage servers', async () => {
    for (const [domain, code] of [
      ['*.apps.example.com', 'node_application_domain_invalid'],
      ['apps.example.com; rm -rf /', 'node_application_domain_invalid'],
      ['10.0.0.5', 'node_application_domain_invalid'],
      [PANEL, 'node_application_domain_reserved'],
      ['shipkeep.example', 'node_application_domain_reserved'],
    ] as const)
      for (const path of ['application-domain', 'application-domain/check'])
        await fixture
          .post(`${root()}/${path}`, 'admin', { domain })
          .expect(400)
          .expect((response) => {
            expect(response.body).toMatchObject({ code });
          });
    await fixture.prisma.identityThrottle.deleteMany();
    for (const body of [{}, { domain: 7 }, { domain: 'a'.repeat(254) }, { domain: ['a.example'] }])
      await fixture.post(`${root()}/application-domain`, 'admin', body).expect(400);
    await set('apps.example.com', 'member').expect(404);
    for (const path of ['application-domain', 'application-domain/check'])
      await fixture
        .post(`/api/v1/organizations/${fixture.foreignId}/nodes/${nodeId}/${path}`, 'owner', {
          domain: 'apps.example.com',
        })
        .expect(404);
    await fixture.get(`${root()}/suggested-addresses`, 'member').expect(404);
  });

  it('belongs to one server of the organization, until that server is removed', async () => {
    await set('apps.example.com').expect(200);
    await set('apps.example.com', 'admin', other)
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'node_application_domain_taken' });
        // Whose it is stays between those who read the servers.
        expect(JSON.stringify(response.body)).not.toContain(nodeId);
      });
    const database = new Client({ connectionString: fixture.databaseUrl });
    await database.connect();
    try {
      // The database bounds the name for any other writer.
      for (const domain of ['*.apps.example.com', 'UPPER.example.com', 'localhost'])
        await expect(
          database.query('UPDATE nodes SET application_domain=$1 WHERE id=$2', [domain, other]),
        ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await database.end();
    }
    const { organizationId } = fixture;
    await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(organizationId, () =>
        fixture.app.get<NodeStore>(NODE_STORE).remove(organizationId, nodeId, new Date()),
      );
    await set('apps.example.com', 'admin', other).expect(200);
    await set('apps.example.com').expect(404);
    nodeId = other;
  });

  it('checks a random name under the domain against the declared addresses', async () => {
    const check = async (domain: string) =>
      (await fixture.post(`${root()}/application-domain/check`, 'admin', { domain }).expect(200))
        .body as { hostname: string; status: string; addresses: string[]; match: string };
    expect(await check('apps.example.com')).toMatchObject({ status: 'public', match: 'unknown' });

    await fixture
      .post(`${root()}/public-addresses`, 'admin', { publicAddresses: ['8.8.8.8'] })
      .expect(200);
    const first = await check('Apps.example.com');
    expect(first).toEqual({
      hostname: expect.stringMatching(/^check-[0-9a-f]{12}\.apps\.example\.com$/) as string,
      status: 'public',
      addresses: ['8.8.8.8'],
      match: 'serving',
    });
    expect((await check('apps.example.com')).hostname).not.toBe(first.hostname);
    expect(asked).toContain(first.hostname);
    expect(await check('half.example.com')).toMatchObject({ match: 'partial' });
    expect(await check('other.example.com')).toMatchObject({ match: 'elsewhere' });
    expect(await check('none.example.com')).toMatchObject({ status: 'none', match: 'elsewhere' });
    expect(await check('failed.example.com')).toMatchObject({
      status: 'unknown',
      match: 'unknown',
    });
    // An answer about an internal name is said, never shown.
    expect(await check('inside.example.com')).toMatchObject({
      status: 'private',
      addresses: [],
      match: 'elsewhere',
    });
  });

  it('says whether the server answers from the internet, at its declared addresses only', async () => {
    const declare = (publicAddresses: string[]) =>
      fixture.post(`${root()}/public-addresses`, 'admin', { publicAddresses }).expect(200);
    const reach = async () =>
      (await fixture.post(`${root()}/reachability`, 'admin', {}).expect(200)).body as unknown;
    await declare([]);
    expect(await reach()).toEqual({ state: 'not_asked', reason: 'no_address', addresses: [] });
    expect(connected).toEqual([]);
    await declare(['1.1.1.1']);
    // Nothing listens on the server yet, and its firewalls are seen to be open.
    expect(await reach()).toEqual({
      state: 'reached',
      reason: null,
      addresses: [{ address: '1.1.1.1', http: 'refused', https: 'refused' }],
    });
    await declare(['8.8.8.8']);
    expect(await reach()).toMatchObject({
      state: 'closed',
      addresses: [{ address: '8.8.8.8', http: 'refused', https: 'silent' }],
    });
    expect(connected).toEqual(['1.1.1.1 80', '1.1.1.1 443', '8.8.8.8 80', '8.8.8.8 443']);

    await fixture.post(`${root()}/reachability`, 'member', {}).expect(404);
    await fixture
      .post(`/api/v1/organizations/${fixture.foreignId}/nodes/${nodeId}/reachability`, 'owner', {})
      .expect(404);
    // Its own limit, far under the one of the other requests.
    await fixture.prisma.identityThrottle.deleteMany();
    for (let i = 0; i < 30; i += 1) await reach();
    await fixture.post(`${root()}/reachability`, 'admin', {}).expect(429);
    await fixture.get(root(), 'admin').expect(200);
  });

  it('suggests a public address and declares nothing', async () => {
    const suggested = async () =>
      (await fixture.get(`${root()}/suggested-addresses`, 'admin').expect(200)).body as unknown;
    const connections = fixture.app.get(NodeConnections);
    expect(await suggested()).toEqual({ addresses: [], source: null });
    // A connection from the machine itself, or from a private network, says nothing.
    connections.seen(nodeId, '::ffff:172.18.0.1');
    expect(await suggested()).toEqual({ addresses: [], source: null });

    const database = new Client({ connectionString: fixture.databaseUrl });
    await database.connect();
    try {
      await database.query(
        `UPDATE nodes SET facts = facts || '{"role":"control-plane"}' WHERE id=$1`,
        [nodeId],
      );
    } finally {
      await database.end();
    }
    expect(await suggested()).toEqual({
      addresses: ['9.9.9.10', '2606:4700:4700::1111'],
      source: 'control_plane',
    });
    // From its own machine the control plane would cross none of the firewalls in front of it.
    const before = connected.length;
    const own = await fixture.post(`${root()}/reachability`, 'admin', {}).expect(200);
    expect(own.body).toEqual({ state: 'not_asked', reason: 'control_plane', addresses: [] });
    expect(connected).toHaveLength(before);
    connections.seen(nodeId, '::ffff:9.9.9.9');
    expect(await suggested()).toEqual({ addresses: ['9.9.9.9'], source: 'connection' });
    const node = await fixture.get(root(), 'admin').expect(200);
    expect(node.body).toMatchObject({ publicAddresses: ['8.8.8.8'] });
  });
});
