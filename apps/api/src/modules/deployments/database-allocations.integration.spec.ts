import { create } from '@bufbuild/protobuf';
import { ContainerStatus_State, StateReportSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import {
  type AllocationRow,
  databaseAllocationRow,
  type DatabaseRow,
  databaseRow,
  insertRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { METRICS_TARGETS, type MetricsTargets } from '../observability/application/ports';

import { AllocationObservations } from './application/allocation-observations';
import {
  PIPELINE_STORE,
  type PipelineStore,
  PRIVATE_NETWORK_STORE,
  type PrivateNetworkStore,
} from './application/ports';

/**
 * A database's container is an allocation without an application or a release (ADR 0038, section
 * 2). Whatever reads a server's allocations counts it, and never takes it for a replica.
 */
describe('the allocation of a database with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let database: DatabaseRow;
  let allocation: AllocationRow;
  let applicationId: string;
  const REPLICA = 'sk-web-0123456789ab-r1-0';
  const run = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' }, ready: false });
    database = databaseRow(fixture);
    await insertRow(admin, 'databases', database);
    allocation = databaseAllocationRow(database, nodeId);
    await insertRow(admin, 'allocations', allocation);
    // A replica of an application beside it, on the same server.
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'web',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    applicationId = (created.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const releaseId = (queued.body as { release: { id: string } }).release.id;
    await run(() =>
      fixture.app.get<PipelineStore>(PIPELINE_STORE).place(
        fixture.organizationId,
        applicationId,
        releaseId,
        [
          {
            index: 0,
            nodeId,
            container: REPLICA,
            port: 80,
            route: { hosts: [], tls: 'auto' },
            cpuMillis: 500,
            memoryBytes: 2 ** 29,
          },
        ],
        new Date(),
      ),
    );
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  /** The server reports the database's container running, and nothing else. */
  const reportsRunning = () =>
    fixture.app.get(AllocationObservations).record(
      { organizationId: fixture.organizationId, nodeId, serial: '' },
      create(StateReportSchema, {
        containers: [
          {
            containerId: 'f'.repeat(64),
            name: allocation.container,
            state: ContainerStatus_State.RUNNING,
          },
        ],
      }),
    );

  it('reserves its room on the server, without being an application of it', async () => {
    const load = await run(() =>
      fixture.app.get<PipelineStore>(PIPELINE_STORE).load(fixture.organizationId),
    );
    expect(load.get(nodeId)).toEqual({
      cpuMillis: 1500,
      memoryBytes: 2 ** 30 + 2 ** 29,
      applications: [applicationId],
    });
  });

  it('keeps the environment on its ordinary network there, as a container of it', async () => {
    const networks = await run(() =>
      fixture.app
        .get<PipelineStore>(PIPELINE_STORE)
        .environmentNetworks(fixture.organizationId, fixture.environmentId, applicationId),
    );
    expect(networks.get(nodeId)).toMatchObject({ plainNeighbour: true });
  });

  it('is observed as its own container, audited for its database', async () => {
    await reportsRunning();
    const { rows } = await admin.query(
      'SELECT state FROM allocation_observations WHERE allocation_id = $1',
      [allocation.id],
    );
    expect(rows).toEqual([{ state: 'running' }]);
    expect((await admin.query('SELECT 1 FROM unmatched_containers')).rowCount).toBe(0);
    const events = await auditLog().findMany({
      where: { action: 'allocation.observed', targetId: allocation.id },
    });
    expect(events.map((event) => event.metadata)).toEqual([
      {
        databaseId: database.id,
        environmentId: fixture.environmentId,
        nodeId,
        container: allocation.container,
        from: null,
        to: 'running',
        stopReason: null,
      },
    ]);
  });

  it('is no replica on the server’s page, and labels its metrics and logs itself', async () => {
    const page = await fixture.get(`${fixture.root}/nodes/${nodeId}/replicas`).expect(200);
    expect((page.body as { items: { container: string }[] }).items).toEqual([
      expect.objectContaining({ container: REPLICA }),
    ]);
    const targets = await run(() =>
      fixture.app
        .get<MetricsTargets>(METRICS_TARGETS)
        .onNode(fixture.organizationId, nodeId, [allocation.container, REPLICA], []),
    );
    expect(targets.containers).toHaveLength(2);
    expect(targets.containers).toContainEqual(
      expect.objectContaining({ container: REPLICA, applicationId }),
    );
    expect(targets.containers).toContainEqual({
      container: allocation.container,
      replica: 0,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
      databaseId: database.id,
    });
  });

  it('keeps its /27, and answers to its name on the private network', async () => {
    // It answers to its name only while its server sees it run.
    await reportsRunning();
    // Alone in the environment: the /27 stays for the database.
    await admin.query('DELETE FROM applications WHERE id = $1', [applicationId]);
    await insertRow(admin, 'environment_subnets', {
      organization_id: fixture.organizationId,
      node_id: nodeId,
      subnet_index: 0,
      project_id: fixture.projectId,
      environment_id: fixture.environmentId,
    });
    await insertRow(admin, 'container_addresses', {
      organization_id: fixture.organizationId,
      node_id: nodeId,
      subnet_index: 0,
      host: 2,
      allocation_id: allocation.id,
    });
    const store = fixture.app.get<PrivateNetworkStore>(PRIVATE_NETWORK_STORE);
    expect(await run(() => store.placed(fixture.organizationId))).toEqual([
      { nodeId, environmentId: fixture.environmentId },
    ]);
    expect(await run(() => store.addresses(fixture.organizationId))).toEqual([
      { nodeId, index: 0, host: 2, name: 'billing-db', placed: true, serving: true },
    ]);
  });

  it('takes room and an address for the container a restore runs beside it, without its name', async () => {
    const beside = databaseAllocationRow(database, nodeId, {
      container: `${allocation.container}-beside`,
      state: 'beside',
    });
    await insertRow(admin, 'allocations', beside);
    await insertRow(admin, 'container_addresses', {
      organization_id: fixture.organizationId,
      node_id: nodeId,
      subnet_index: 0,
      host: 3,
      allocation_id: beside.id,
    });
    await fixture.app.get(AllocationObservations).record(
      { organizationId: fixture.organizationId, nodeId, serial: '' },
      create(StateReportSchema, {
        containers: [allocation.container, beside.container].map((name, index) => ({
          containerId: String(index).repeat(64),
          name,
          state: ContainerStatus_State.RUNNING,
        })),
      }),
    );
    // Known, whether it fills its volume or waits to go: nobody is told of an untracked container.
    expect((await admin.query('SELECT 1 FROM unmatched_containers')).rowCount).toBe(0);
    const store = fixture.app.get<PrivateNetworkStore>(PRIVATE_NETWORK_STORE);
    const held = async () =>
      (await run(() => store.addresses(fixture.organizationId)))
        .sort((a, b) => a.host - b.host)
        .map(({ placed, serving }) => ({ placed, serving }));
    expect(await held()).toEqual([
      { placed: true, serving: true },
      { placed: true, serving: false },
    ]);
    const load = async () =>
      (
        await run(() => fixture.app.get<PipelineStore>(PIPELINE_STORE).load(fixture.organizationId))
      ).get(nodeId);
    expect(await load()).toMatchObject({ cpuMillis: 2000, memoryBytes: 2 * 2 ** 30 });
    await admin.query("UPDATE allocations SET state = 'leaving' WHERE id = $1", [beside.id]);
    expect(await load()).toMatchObject({ cpuMillis: 2000 });
    await admin.query("UPDATE allocations SET state = 'stopped' WHERE id = $1", [beside.id]);
    expect(await load()).toMatchObject({ cpuMillis: 1000 });
    expect((await held())[1]).toEqual({ placed: false, serving: false });
  });
});
