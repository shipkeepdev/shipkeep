import { randomBytes } from 'node:crypto';

import { fromBinary } from '@bufbuild/protobuf';
import { ActionRequestSchema, type ConfigurePrivateNetwork } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';
import { WireGuardMembership } from '../fleet/application/wireguard-membership';
import { containerBlockOf } from '../fleet/domain/wireguard';

import {
  PIPELINE_STORE,
  PRIVATE_NETWORK_STORE,
  type PipelineStore,
  type PrivateNetworkStore,
} from './application/ports';
import { PrivateAddresses } from './application/private-addresses';
import { PrivateNetworkSets } from './application/private-network-sets';
import { routedEnvironmentNetwork } from './domain/container-plan';

const POOL = '10.216.0.0/13';

/** ADR 0034: the private network set of each server, from what PostgreSQL holds. */
describe('private network sets with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const run = <T>(work: () => Promise<T>) =>
    fixture.app.get(PrismaUnitOfWork).runTenant(fixture.organizationId, work);
  const sql = async (text: string, values: readonly unknown[] = []) =>
    (await admin.query<Record<string, unknown>>(text, [...values])).rows;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  /** Waits until a statement of this database waits for the organization's advisory lock. */
  const waitingForTheLock = async (): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const waiting = Number(
        (
          await sql(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND wait_event = 'advisory' AND query ILIKE '%pg_advisory_xact_lock%'`,
          )
        ).at(0)?.['n'],
      );
      if (waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('nothing waits for the lock');
  };

  /** A server of the mesh: enrolled, then its Hello gives it a WireGuard key and address. */
  const server = async (name: string): Promise<{ id: string; address: string }> => {
    const id = await enrollTestNode(fixture, {
      facts: { hostname: `${name}.example.com` },
      ready: false,
    });
    await fixture.app
      .get(WireGuardMembership)
      .hello(
        { organizationId: fixture.organizationId, nodeId: id, serial: '0a' },
        randomBytes(32).toString('base64'),
      );
    const row = (await sql('SELECT host(wireguard_ip) AS ip FROM nodes WHERE id = $1', [id])).at(0);
    return { id, address: String(row?.['ip']) };
  };

  /** `count` replicas of a new application of the fixture's environment on `nodeId`, with addresses. */
  const replicas = async (
    nodeId: string,
    address: string,
    name: string,
    count: number,
  ): Promise<string[]> => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name,
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    const applicationId = (created.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const releaseId = (queued.body as { release: { id: string } }).release.id;
    const addresses = fixture.app.get(PrivateAddresses);
    await run(() =>
      fixture.app.get<PipelineStore>(PIPELINE_STORE).place(
        fixture.organizationId,
        applicationId,
        releaseId,
        Array.from({ length: count }, (_, index) => ({
          index,
          nodeId,
          container: `sk-${name}-0123456789ab-r1-${String(index)}`,
          port: 80,
          route: { hosts: [], tls: 'auto' },
          cpuMillis: 0,
          memoryBytes: 0,
        })),
        new Date(),
      ),
    );
    // Read once the placement committed: this connection does not see the transaction's rows.
    const rows = await sql(
      'SELECT id FROM allocations WHERE application_id = $1 ORDER BY replica',
      [applicationId],
    );
    return run(async () => {
      const subnet = await addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        nodeId,
        block: containerBlockOf(POOL, address),
      });
      for (const row of rows)
        await addresses.addressFor({
          organizationId: fixture.organizationId,
          allocationId: String(row['id']),
          nodeId,
          subnet,
        });
      return rows.map((row) => String(row['id']));
    });
  };

  const running = async (allocationIds: readonly string[]) => {
    for (const id of allocationIds)
      await sql(
        `INSERT INTO allocation_observations (allocation_id, organization_id, state, observed_at)
         VALUES ($1, $2, 'running', now())`,
        [id, fixture.organizationId],
      );
  };

  const setOf = async (nodeId: string, key: string): Promise<ConfigurePrivateNetwork> => {
    const store = fixture.app.get<AgentActionStore>(AGENT_ACTION_STORE);
    const action = await run(() => store.findByKey(fixture.organizationId, nodeId, key));
    if (!action) throw new Error(`no action ${key}`);
    const request = fromBinary(ActionRequestSchema, action.payload);
    if (request.action.case !== 'configurePrivateNetwork') throw new Error('not a set');
    return request.action.value;
  };

  const sentCount = async () =>
    Number(
      (
        await sql(
          "SELECT count(*)::int AS n FROM agent_actions WHERE organization_id = $1 AND kind = 'configurePrivateNetwork'",
          [fixture.organizationId],
        )
      )[0]?.['n'],
    );

  it('sends each server what its environments route and name, once, and audits it', async () => {
    const one = await server('private-one');
    const two = await server('private-two');
    const api = await replicas(one.id, one.address, 'net-api', 2);
    const web = await replicas(two.id, two.address, 'net-web', 1);
    await running([...api.slice(0, 1), ...web]);
    // Each address given queued the organization's run, in its own transaction.
    expect(
      (
        await sql(
          "SELECT count(*)::int AS runs FROM shipkeep_jobs.job WHERE name = 'private-network-sets' AND data->>'organizationId' = $1",
          [fixture.organizationId],
        )
      )[0]?.['runs'],
    ).toBeGreaterThan(0);

    const sets = fixture.app.get(PrivateNetworkSets);
    const at = new Date();
    const version = BigInt(at.getTime());
    expect(await sets.sync(fixture.organizationId, at)).toBe(version);
    const names = (
      await sql(
        'SELECT e.name AS env, p.slug AS project FROM environments e JOIN projects p ON p.id = e.project_id WHERE e.id = $1',
        [fixture.environmentId],
      )
    ).at(0);
    const zone = `${String(names?.['env'])}.${String(names?.['project'])}.internal`;
    const blockOne = containerBlockOf(POOL, one.address);
    const blockTwo = containerBlockOf(POOL, two.address);
    const first = await setOf(one.id, `pn:${String(version)}:${one.id}`);
    expect(first.version).toBe(version);
    expect(first.containerPool).toBe(POOL);
    expect(first.block).toBe(blockOne);
    const subnetOne = `${blockOne.split('/')[0] ?? ''}/27`;
    const subnetTwo = `${blockTwo.split('/')[0] ?? ''}/27`;
    const hostOf = (subnet: string, host: number) => subnet.replace(/\.0\/27$/, `.${String(host)}`);
    expect(
      first.environments.map((environment) => ({ ...environment, $typeName: undefined })),
    ).toEqual([
      expect.objectContaining({
        network: routedEnvironmentNetwork(fixture.environmentId),
        subnet: subnetOne,
        zone,
        remoteSubnets: [subnetTwo],
      }),
    ]);
    // Only replicas seen running are named, on both servers.
    expect(first.environments[0]?.names.map((name) => [name.label, [...name.addresses]])).toEqual([
      ['net-api', [hostOf(subnetOne, 2)]],
      ['net-web', [hostOf(subnetTwo, 2)]],
    ]);
    const second = await setOf(two.id, `pn:${String(version)}:${two.id}`);
    expect(second.environments[0]?.subnet).toBe(subnetTwo);
    expect(second.environments[0]?.remoteSubnets).toEqual([subnetOne]);
    expect(
      await sql(
        'SELECT version::text AS version, length(sets_digest) AS digest FROM private_networks WHERE organization_id = $1',
        [fixture.organizationId],
      ),
    ).toEqual([{ version: String(version), digest: 64 }]);
    expect(
      await sql(
        "SELECT metadata FROM audit_events WHERE organization_id = $1 AND action = 'private_network.sets_sent'",
        [fixture.organizationId],
      ),
    ).toEqual([{ metadata: { version: String(version), servers: 2 } }]);

    // The same sets again: nothing sent, no version spent.
    const sent = await sentCount();
    expect(await sets.sync(fixture.organizationId, new Date(at.getTime() + 1000))).toBe(version);
    expect(await sentCount()).toBe(sent);
    // A replica starts running: a new version, to both servers.
    await running(api.slice(1));
    const later = new Date(at.getTime() + 2000);
    expect(await sets.sync(fixture.organizationId, later)).toBe(BigInt(later.getTime()));
    expect(await sentCount()).toBe(sent + 2);
    const grown = await setOf(two.id, `pn:${String(later.getTime())}:${two.id}`);
    expect(grown.environments[0]?.names[0]?.addresses).toEqual([
      hostOf(subnetOne, 2),
      hostOf(subnetOne, 3),
    ]);

    // A Hello gets the current set, unless one is still on its way to the server.
    const identity = { organizationId: fixture.organizationId, nodeId: one.id, serial: '0a' };
    await sets.hello(identity, 0n, later);
    expect(await sentCount()).toBe(sent + 2);
    await sql(
      "UPDATE agent_actions SET state = 'succeeded' WHERE organization_id = $1 AND kind = 'configurePrivateNetwork'",
      [fixture.organizationId],
    );
    const hello = new Date(later.getTime() + 1000);
    await sets.hello(identity, BigInt(later.getTime()), hello);
    const again = await setOf(
      one.id,
      `pn:${String(later.getTime())}:${one.id}:${String(hello.getTime())}`,
    );
    expect(again.version).toBe(BigInt(later.getTime()));
  });

  // ADR 0034: what left waits for every server to hold a set without it, then is given again.
  it('releases the address of a stopped replica, and frees it once every server holds the set', async () => {
    const three = await server('private-three');
    const [kept, stopped] = await replicas(three.id, three.address, 'net-jobs', 2);
    if (!kept || !stopped) throw new Error('no replicas');
    const sets = fixture.app.get(PrivateNetworkSets);
    const first = new Date(Date.now() + 10_000);
    await sets.sync(fixture.organizationId, first);
    await sql("UPDATE allocations SET state = 'stopped' WHERE id = $1", [stopped]);
    const at = new Date(first.getTime() + 1000);
    const version = BigInt(at.getTime());
    expect(await sets.sync(fixture.organizationId, at)).toBe(version);
    const row = async () =>
      await sql(
        'SELECT host, released_version::text AS released FROM container_addresses WHERE node_id = $1 ORDER BY host',
        [three.id],
      );
    expect(await row()).toEqual([
      { host: 2, released: null },
      { host: 3, released: String(version) },
    ]);
    const block = containerBlockOf(POOL, three.address);
    const address = `${block.split('/')[0]?.replace(/\.0$/, '') ?? ''}.3`;
    expect(
      await sql(
        "SELECT metadata FROM audit_events WHERE organization_id = $1 AND action = 'container_address.released' AND target_id = $2",
        [fixture.organizationId, three.id],
      ),
    ).toEqual([{ metadata: { address, version: String(version) } }]);
    // Not every server holds it yet: the address waits.
    const later = new Date(at.getTime() + 1000);
    await sql(
      'UPDATE nodes SET private_network_version = $2 WHERE organization_id = $1 AND id <> $3',
      [fixture.organizationId, version, three.id],
    );
    expect(await sets.sync(fixture.organizationId, later)).toBe(version);
    expect(await row()).toHaveLength(2);
    // Every server holds a set this control plane sent: the address is deleted, and given again.
    await sql('UPDATE nodes SET private_network_version = $2 WHERE organization_id = $1', [
      fixture.organizationId,
      version,
    ]);
    expect(await sets.sync(fixture.organizationId, later)).toBe(version);
    expect(await row()).toEqual([{ host: 2, released: null }]);
    expect(
      await sql(
        "SELECT metadata FROM audit_events WHERE organization_id = $1 AND action = 'container_address.freed' AND target_id = $2",
        [fixture.organizationId, three.id],
      ),
    ).toEqual([{ metadata: { address } }]);
    const [again] = await replicas(three.id, three.address, 'net-cron', 1);
    if (!again) throw new Error('no replica');
    expect(await row()).toEqual([
      { host: 2, released: null },
      { host: 3, released: null },
    ]);
    // The environment leaves the server: its addresses, then its /27, go too.
    await sql("UPDATE allocations SET state = 'stopped' WHERE id = ANY($1::uuid[])", [
      [kept, again],
    ]);
    const gone = new Date(later.getTime() + 1000);
    const left = BigInt(gone.getTime());
    expect(await sets.sync(fixture.organizationId, gone)).toBe(left);
    const subnet = async () =>
      await sql(
        'SELECT released_version::text AS released FROM environment_subnets WHERE node_id = $1',
        [three.id],
      );
    expect(await subnet()).toEqual([{ released: String(left) }]);
    await sql('UPDATE nodes SET private_network_version = $2 WHERE organization_id = $1', [
      fixture.organizationId,
      left,
    ]);
    expect(await sets.sync(fixture.organizationId, gone)).toBe(left);
    expect(await row()).toEqual([]);
    expect(await subnet()).toEqual([]);
    expect(
      await sql(
        "SELECT metadata FROM audit_events WHERE organization_id = $1 AND action = 'environment_subnet.freed' AND target_id = $2",
        [fixture.organizationId, three.id],
      ),
    ).toEqual([{ metadata: { subnet: `${block.split('/')[0] ?? ''}/27` } }]);
  });

  // A deployment creates a routed network only once its server holds a set that names its /27.
  it("tells the pipeline each replica's address, and when its server's set names its /27", async () => {
    const four = await server('private-four');
    const [allocation] = await replicas(four.id, four.address, 'net-named', 1);
    if (!allocation) throw new Error('no replica');
    const pipeline = fixture.app.get<PipelineStore>(PIPELINE_STORE);
    const routed = () => run(() => pipeline.routedAddresses([allocation]));
    const expected = { wireguardIp: four.address, index: 0, host: 2, givenAt: expect.any(Date) };
    expect(await routed()).toEqual(new Map([[allocation, { ...expected, named: false }]]));
    const at = new Date(Date.now() + 60_000);
    const version = await fixture.app.get(PrivateNetworkSets).sync(fixture.organizationId, at);
    expect(
      await sql('SELECT named_version::text AS named FROM environment_subnets WHERE node_id = $1', [
        four.id,
      ]),
    ).toEqual([{ named: String(version) }]);
    // Named by a set, but not one the server holds yet.
    expect((await routed()).get(allocation)?.named).toBe(false);
    // A version this control plane never sent it, as after a restore, names nothing.
    await sql('UPDATE nodes SET private_network_version = $2 WHERE id = $1', [
      four.id,
      version + 1n,
    ]);
    expect((await routed()).get(allocation)?.named).toBe(false);
    await sql('UPDATE nodes SET private_network_version = $2 WHERE id = $1', [four.id, version]);
    expect(await routed()).toEqual(new Map([[allocation, { ...expected, named: true }]]));
    const names = (
      await sql(
        'SELECT e.name AS env, p.slug AS project FROM environments e JOIN projects p ON p.id = e.project_id WHERE e.id = $1',
        [fixture.environmentId],
      )
    ).at(0);
    expect(await run(() => pipeline.zone(fixture.environmentId))).toBe(
      `${String(names?.['env'])}.${String(names?.['project'])}.internal`,
    );
    await sql("UPDATE nodes SET private_network_unready = '' WHERE id = $1", [four.id]);
    const node = (await run(() => pipeline.nodes(fixture.organizationId))).find(
      (candidate) => candidate.id === four.id,
    );
    expect(node).toMatchObject({ wireguardIp: four.address, privateNetworkUnready: '' });
    expect(node?.wireguardPublicKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    // The sets of that version queued for the server, and whether the last was not applied.
    const store = fixture.app.get<PrivateNetworkStore>(PRIVATE_NETWORK_STORE);
    const attempts = () => run(() => store.attempts(fixture.organizationId, four.id, version));
    expect(await attempts()).toEqual({ count: 1, lastUnapplied: false });
    await sql(
      "UPDATE agent_actions SET state = 'failed' WHERE node_id = $1 AND kind = 'configurePrivateNetwork' AND idempotency_key = $2",
      [four.id, `pn:${String(version)}:${four.id}`],
    );
    expect(await attempts()).toEqual({ count: 1, lastUnapplied: true });
  });

  // A run reads only once a placement or change that holds the organization's lock has committed.
  it('makes a run wait for a change that holds the lock', async () => {
    // Its own server: a run with a member to send to spends a version.
    await server('private-lockwait');
    const unit = fixture.app.get(PrismaUnitOfWork);
    const store = fixture.app.get<PrivateNetworkStore>(PRIVATE_NETWORK_STORE);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const change = unit.runTenant(fixture.organizationId, async () => {
      await store.lock(fixture.organizationId);
      locked();
      await held;
    });
    await taken;
    let done = false;
    const sync = fixture.app
      .get(PrivateNetworkSets)
      .sync(fixture.organizationId)
      .then((version) => {
        done = true;
        return version;
      });
    try {
      await waitingForTheLock();
      expect(done).toBe(false);
    } finally {
      release();
      await change;
    }
    expect(await sync).toBeGreaterThan(0n);
  });

  it('keeps the names that make the zone of an environment holding a /27', async () => {
    const current = (
      await sql(
        'SELECT e.name AS env, p.name AS project, p.slug AS slug FROM environments e JOIN projects p ON p.id = e.project_id WHERE e.id = $1',
        [fixture.environmentId],
      )
    ).at(0);
    const env = String(current?.['env']);
    const project = { name: String(current?.['project']), slug: String(current?.['slug']) };
    // Its own /27 when the tests above gave it none.
    const held = Number(
      (
        await sql(
          'SELECT count(*)::int AS n FROM environment_subnets WHERE environment_id = $1 AND released_version IS NULL',
          [fixture.environmentId],
        )
      ).at(0)?.['n'],
    );
    if (held === 0) {
      const own = await server('private-rename');
      await sql(
        `INSERT INTO environment_subnets (organization_id, node_id, subnet_index, project_id, environment_id)
         VALUES ($1, $2, 0, $3, $4)`,
        [fixture.organizationId, own.id, fixture.projectId, fixture.environmentId],
      );
    }
    // The environment holds a /27: its name and its project's slug stay.
    const renamed = await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'renamed' })
      .expect(409);
    expect((renamed.body as { code: string }).code).toBe('name_in_private_network');
    await fixture
      .post(`${fixture.project}/settings`, 'owner', { ...project, slug: 'renamed' })
      .expect(409);
    // Other settings, and the same names, still change.
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: env, protected: false })
      .expect(200);
    await fixture.post(`${fixture.project}/settings`, 'owner', project).expect(200);
    // An environment without a /27 is renamed as before.
    const other = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
      .expect(201);
    await fixture
      .post(
        `${fixture.project}/environments/${(other.body as { id: string }).id}/settings`,
        'owner',
        {
          name: 'qa',
        },
      )
      .expect(200);
  });

  it('reads the name it replaces under the lock that gives /27s', async () => {
    const created = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'racing' })
      .expect(201);
    const environmentId = (created.body as { id: string }).id;
    const node = (await server('private-race')).id;
    // Another transaction holds the lock: it renames the environment and gives it a /27 there,
    // while an update that still says "racing" waits for the lock.
    const other = new Client({ connectionString: fixture.databaseUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(7315333, hashtext($1))', [
        fixture.organizationId,
      ]);
      const update = fixture
        .post(`${fixture.project}/environments/${environmentId}/settings`, 'owner', {
          name: 'racing',
        })
        .then((response) => response);
      await waitingForTheLock();
      await other.query('UPDATE environments SET name = $2 WHERE id = $1', [
        environmentId,
        'raced',
      ]);
      await other.query(
        `INSERT INTO environment_subnets (organization_id, node_id, subnet_index, project_id, environment_id)
         VALUES ($1, $2, 63, $3, $4)`,
        [fixture.organizationId, node, fixture.projectId, environmentId],
      );
      await other.query('COMMIT');
      // It reads "raced" once it holds the lock: writing "racing" back would change the zone.
      const response = await update;
      expect(response.status).toBe(409);
      expect((response.body as { code: string }).code).toBe('name_in_private_network');
    } finally {
      await other.end();
    }
    await sql('DELETE FROM environment_subnets WHERE environment_id = $1', [environmentId]);
  });

  // Last: its versions run ahead of the clock the tests above build theirs from.
  it('keeps the names of a replica that crashes in a loop, and drops them once it stays down', async () => {
    const crash = await server('private-crash');
    const [looping] = await replicas(crash.id, crash.address, 'net-crash', 1);
    if (!looping) throw new Error('no replica');
    await running([looping]);
    const sets = fixture.app.get(PrivateNetworkSets);
    const first = new Date(Date.now() + 20_000);
    const version = await sets.sync(fixture.organizationId, first);
    const sent = await sentCount();
    const observe = (state: string) =>
      sql('UPDATE allocation_observations SET state = $2 WHERE allocation_id = $1', [
        looping,
        state,
      ]);
    // Docker restarts it, again and again: no new set, no new action.
    for (const [index, state] of ['restarting', 'running', 'restarting'].entries()) {
      await observe(state);
      expect(
        await sets.sync(fixture.organizationId, new Date(first.getTime() + 1000 * (index + 1))),
      ).toBe(version);
    }
    expect(await sentCount()).toBe(sent);
    // Docker gave up: its name goes, at a new version.
    await observe('exited');
    const later = new Date(first.getTime() + 10_000);
    expect(await sets.sync(fixture.organizationId, later)).toBeGreaterThan(version);
    expect(await sentCount()).toBeGreaterThan(sent);
  });
});
