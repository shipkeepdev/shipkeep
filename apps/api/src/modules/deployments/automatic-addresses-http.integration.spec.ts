import { Client } from 'pg';

import { CONTROL_PLANE_HOST } from '../../platform/config/control-plane-host';
import { DOMAIN_RESOLVER, type DomainResolver } from '../../platform/net/domain-resolver';
import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { DeploymentPipeline } from './application/deployment-pipeline';

const resolver: DomainResolver = {
  addresses: (hostname) => Promise.resolve(hostname.startsWith('www.') ? [] : ['8.8.8.8']),
};

interface Item {
  readonly hostname: string;
  readonly automatic: boolean;
  readonly https: boolean;
  readonly status: string;
}

/** ADR 0039, section 3: `auto_domain` over HTTP, with the real pipeline and PostgreSQL. */
describe('the automatic addresses of an application', () => {
  // The node's heartbeat and the pipeline's clock: the node stays ready however long this takes.
  const NOW = new Date();
  const TEST_ADDRESS = 'storefront.8-8-8-8.sslip.io';
  const OWN_ADDRESS = 'storefront.apps.example.com';
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let nodeId: string;
  let admin: Client;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: DOMAIN_RESOLVER, value: resolver },
      { token: CONTROL_PLANE_HOST, value: 'panel.example.com' },
    ]);
    nodeId = await enrollTestNode(fixture, {
      facts: {
        hostname: 'edge-auto.example.com',
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: 2 ** 36,
        disk_total_bytes: 2 ** 40,
      },
      heartbeatAt: NOW,
    });
    await fixture
      .post(`${fixture.root}/nodes/${nodeId}/public-addresses`, 'admin', {
        publicAddresses: ['2001:4860:4860::8888', '8.8.8.8'],
      })
      .expect(200);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  const document = (name: string, fields: Record<string, unknown>) => ({
    version: 1,
    name,
    // Already pinned: no registry request in tests.
    build: { type: 'image', image: `ghcr.io/acme/web@sha256:${'c'.repeat(64)}` },
    run: { port: 3000 },
    ...fields,
  });
  const create = (
    name: string,
    fields: Record<string, unknown>,
    environment = fixture.environment,
  ) => fixture.post(`${environment}/applications`, 'owner', { config: document(name, fields) });
  async function application(
    name: string,
    fields: Record<string, unknown>,
    environment = fixture.environment,
  ) {
    const { id } = (await create(name, fields, environment).expect(201)).body as { id: string };
    const root = `${environment}/applications/${id}`;
    return {
      id,
      configure: async (next: Record<string, unknown>) => {
        const { configSha } = (await fixture.get(root, 'owner').expect(200)).body as {
          configSha: string;
        };
        await fixture
          .post(`${root}/config`, 'owner', {
            expectedConfigSha: configSha,
            config: document(name, next),
          })
          .expect(200);
      },
      /** Runs a deployment to its end; `failing` is the kind of action its server refuses. */
      deploy: async (failing = 'none') => {
        const { deployment } = (await fixture.post(`${root}/deployments`, 'owner', {}).expect(201))
          .body as { deployment: { id: string } };
        const pipeline = fixture.app.get(DeploymentPipeline);
        for (let round = 0; round < 20; round++) {
          const run = await pipeline.run(fixture.organizationId, deployment.id, () => NOW);
          const { rowCount } = await admin.query(
            `UPDATE agent_actions
             SET state = CASE WHEN kind = $2 THEN 'failed' ELSE 'succeeded' END,
                 result = $3::jsonb,
                 completed_at = now(), updated_at = now()
             WHERE deployment_id = $1 AND state = 'queued'`,
            [deployment.id, failing, JSON.stringify({ containerId: 'f'.repeat(64) })],
          );
          if (run === 'done' && !rowCount) break;
        }
        const { rows } = await admin.query<{ state: string; error: string | null }>(
          'SELECT state, error FROM deployments WHERE id = $1',
          [deployment.id],
        );
        return rows[0]?.error ?? rows[0]?.state;
      },
      addresses: async () =>
        (
          (await fixture.get(`${root}/domains`, 'owner').expect(200)).body as {
            items: Item[];
          }
        ).items.map(({ hostname, automatic, https }) => [
          hostname,
          automatic ? 'automatic' : 'listed',
          https ? 'https' : 'http',
        ]),
      events: async (action: string) =>
        (
          await auditLog().findMany({ where: { action, targetId: id }, orderBy: { id: 'asc' } })
        ).map((event) => (event.metadata as { hostname: string }).hostname),
    };
  }
  const setDomain = (domain: string | null) =>
    fixture
      .post(`${fixture.root}/nodes/${nodeId}/application-domain`, 'admin', { domain })
      .expect(200);

  it('follow the server and the configuration, and stay reserved while they are served', async () => {
    const shop = await application('storefront', { auto_domain: true });
    // Nothing runs: no address yet.
    expect(await shop.addresses()).toEqual([]);

    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([[TEST_ADDRESS, 'automatic', 'http']]);
    expect(await shop.events('domain.assigned')).toEqual([TEST_ADDRESS]);
    await create('rival', { domains: [TEST_ADDRESS] })
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'domain_taken', details: { hostname: TEST_ADDRESS } });
      });

    // The server gets a domain: what runs keeps its address until the next deployment.
    await setDomain('apps.example.com');
    expect(await shop.addresses()).toEqual([[TEST_ADDRESS, 'automatic', 'http']]);
    // Saving the configuration does not take the address either.
    await shop.configure({ auto_domain: true, env: { LOG_LEVEL: 'info' } });
    await create('rival', { domains: [TEST_ADDRESS] }).expect(409);

    // A deployment that fails leaves the old address where it was, still reserved.
    expect(await shop.deploy('createContainer')).toContain('failed');
    expect(await shop.addresses()).toEqual([[TEST_ADDRESS, 'automatic', 'http']]);
    await create('rival', { domains: [TEST_ADDRESS] }).expect(409);

    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([[OWN_ADDRESS, 'automatic', 'https']]);
    expect(await shop.events('domain.assigned')).toEqual([TEST_ADDRESS, OWN_ADDRESS]);
    // Nothing serves the test address any more: it is free.
    expect(await shop.events('domain.released')).toEqual([TEST_ADDRESS]);
    await create('rival', { domains: [TEST_ADDRESS] }).expect(201);

    // Listed as well, then no longer: it stays the application's while a deployment gives it.
    await shop.configure({ auto_domain: true, domains: ['www.example.com', OWN_ADDRESS] });
    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([
      ['www.example.com', 'listed', 'https'],
      [OWN_ADDRESS, 'listed', 'https'],
    ]);
    await shop.configure({ auto_domain: true, domains: ['www.example.com'] });
    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([
      ['www.example.com', 'listed', 'https'],
      [OWN_ADDRESS, 'automatic', 'https'],
    ]);

    // Without the field, the next deployment lets it go.
    await shop.configure({ domains: ['www.example.com'] });
    await create('second-rival', { domains: [OWN_ADDRESS] }).expect(409);
    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([['www.example.com', 'listed', 'https']]);
    await create('second-rival', { domains: [OWN_ADDRESS] }).expect(201);

    // The label is kept, and an address that another application has since is not taken from it.
    await shop.configure({ auto_domain: true });
    expect(await shop.deploy()).toBe('succeeded');
    expect(await shop.addresses()).toEqual([]);
  });

  it('never have the same label in one organization', async () => {
    await setDomain('two.example.com');
    const staging = (
      await fixture
        .post(fixture.environment.replace(/\/[^/]+$/, ''), 'owner', { name: 'twins' })
        .expect(201)
    ).body as { id: string };
    const other = fixture.environment.replace(/[^/]+$/, staging.id);
    const first = await application('twin', { auto_domain: true });
    const second = await application('twin', { auto_domain: true }, other);
    const panel = await application('panel', { auto_domain: true });
    for (const each of [first, second, panel]) expect(await each.deploy()).toBe('succeeded');
    expect(await first.addresses()).toEqual([['twin.two.example.com', 'automatic', 'https']]);
    const [[address = ''] = []] = await second.addresses();
    expect(address).toMatch(/^twin-[a-z0-9]{6}\.two\.example\.com$/);
    // The same at every deployment.
    expect(await second.deploy()).toBe('succeeded');
    expect(await second.addresses()).toEqual([[address, 'automatic', 'https']]);
    // The first label of the control plane's own name is never an application's.
    const [[own = ''] = []] = await panel.addresses();
    expect(own).toMatch(/^panel-[a-z0-9]{6}\.two\.example\.com$/);
  });
});
