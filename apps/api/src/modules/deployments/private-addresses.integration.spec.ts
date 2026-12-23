import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { PIPELINE_STORE, type PipelineStore } from './application/ports';
import { type EnvironmentSubnet, PrivateAddresses } from './application/private-addresses';

const BLOCK = '10.216.8.0/21';

/** ADR 0034: an environment's /27 on a server and its containers' addresses, in PostgreSQL. */
describe('private addresses with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const run = <T>(organizationId: string, work: () => Promise<T>) =>
    fixture.app.get(PrismaUnitOfWork).runTenant(organizationId, work);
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

  /** `count` replicas of a new application of the fixture's environment, placed on `nodeId`. */
  const placed = async (nodeId: string, name: string, count: number): Promise<string[]> => {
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
    await run(fixture.organizationId, () =>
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
    return (
      await sql('SELECT id FROM allocations WHERE application_id = $1 ORDER BY replica', [
        applicationId,
      ])
    ).map((row) => String(row['id']));
  };

  it('gives an environment one /27 and each container one address, at once too, and audits each', async () => {
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-private.example.com' },
      ready: false,
    });
    const addresses = fixture.app.get(PrivateAddresses);
    // This test's own events: whatever other tests of the database emitted is counted out.
    const assigned = async () =>
      (
        await auditLog().findMany({
          where: { action: { in: ['environment_subnet.assigned', 'container_address.assigned'] } },
        })
      ).map((event) => event.id);
    const earlier = new Set(await assigned());
    const subnetFor = () =>
      run(fixture.organizationId, () =>
        addresses.subnetFor({
          organizationId: fixture.organizationId,
          projectId: fixture.projectId,
          environmentId: fixture.environmentId,
          nodeId,
          block: BLOCK,
        }),
      );
    // Five placements of the same environment at once: one /27, under the organization's lock.
    const subnets = await Promise.all(Array.from({ length: 5 }, subnetFor));
    expect(new Set(subnets.map((subnet) => subnet.subnet))).toEqual(new Set(['10.216.8.0/27']));
    const [subnet] = subnets as [EnvironmentSubnet, ...EnvironmentSubnet[]];
    const allocations = await placed(nodeId, 'private-api', 3);
    const given = await Promise.all(
      allocations.map((allocationId) =>
        run(fixture.organizationId, () =>
          addresses.addressFor({
            organizationId: fixture.organizationId,
            allocationId,
            nodeId,
            subnet,
          }),
        ),
      ),
    );
    expect([...given].sort()).toEqual(['10.216.8.2', '10.216.8.3', '10.216.8.4']);
    // Asked again, the same address.
    const first = allocations[0];
    if (!first) throw new Error('no allocation');
    expect(
      await run(fixture.organizationId, () =>
        addresses.addressFor({
          organizationId: fixture.organizationId,
          allocationId: first,
          nodeId,
          subnet,
        }),
      ),
    ).toBe(given[0]);
    const events = (
      await auditLog().findMany({
        where: { action: { in: ['environment_subnet.assigned', 'container_address.assigned'] } },
      })
    ).filter((event) => !earlier.has(event.id));
    expect(events.map((event) => event.action).sort()).toEqual([
      'container_address.assigned',
      'container_address.assigned',
      'container_address.assigned',
      'environment_subnet.assigned',
    ]);
  });

  it('serves two placements over the same two servers, taken in opposite orders, at once', async () => {
    const one = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-cross-one.example.com' },
      ready: false,
    });
    const two = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-cross-two.example.com' },
      ready: false,
    });
    const other = (
      (
        await fixture
          .post(`${fixture.project}/environments`, 'owner', { name: 'crossing' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const addresses = fixture.app.get(PrivateAddresses);
    // Each placement, once it holds its first server, waits for the other to hold its own: with a
    // lock per server they then cross, and PostgreSQL aborts one. The wait is bounded, since with
    // one lock per organization the other placement waits for this one instead.
    const holding = [0, 1].map(() => {
      const gate: { reached: () => void; promise: Promise<void> } = {
        reached: () => undefined,
        promise: Promise.resolve(),
      };
      gate.promise = new Promise<void>((resolve) => {
        gate.reached = resolve;
      });
      return gate;
    });
    const placement = (self: number, environmentId: string, nodes: string[]) =>
      run(fixture.organizationId, async () => {
        const given: string[] = [];
        for (const [step, nodeId] of nodes.entries()) {
          given.push(
            (
              await addresses.subnetFor({
                organizationId: fixture.organizationId,
                projectId: fixture.projectId,
                environmentId,
                nodeId,
                block: BLOCK,
              })
            ).subnet,
          );
          if (step === 0) {
            holding[self]?.reached();
            await Promise.race([
              holding[1 - self]?.promise,
              new Promise((resolve) => setTimeout(resolve, 1_000)),
            ]);
          }
        }
        return given;
      });
    // Locks per server taken in these orders deadlocked (PostgreSQL aborts one of them).
    const [first, second] = await Promise.all([
      placement(0, fixture.environmentId, [one, two]),
      placement(1, other, [two, one]),
    ]);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
  });

  it('gives an allocation whose address was released a new one, and the released one to no one', async () => {
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-released.example.com' },
      ready: false,
    });
    const addresses = fixture.app.get(PrivateAddresses);
    const subnet = await run(fixture.organizationId, () =>
      addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        nodeId,
        block: BLOCK,
      }),
    );
    const [allocationId] = await placed(nodeId, 'released-api', 1);
    if (!allocationId) throw new Error('no allocation');
    const addressFor = () =>
      run(fixture.organizationId, () =>
        addresses.addressFor({
          organizationId: fixture.organizationId,
          allocationId,
          nodeId,
          subnet,
        }),
      );
    expect(await addressFor()).toBe('10.216.8.2');
    // The container stopped: its address is released, and the servers drop it.
    await sql('UPDATE container_addresses SET released_version = 7 WHERE allocation_id = $1', [
      allocationId,
    ]);
    expect(await addressFor()).toBe('10.216.8.3');
    expect(await addressFor()).toBe('10.216.8.3');
    expect(
      await sql(
        'SELECT host, released_version::text AS released FROM container_addresses WHERE allocation_id = $1 ORDER BY host',
        [allocationId],
      ),
    ).toEqual([
      { host: 2, released: '7' },
      { host: 3, released: null },
    ]);
  });

  it('keeps a /27 and an address after their environment and container go, and holds only the plan', async () => {
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-held.example.com' },
      ready: false,
    });
    const otherNode = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-held-other.example.com' },
      ready: false,
    });
    const leaving = (
      (
        await fixture
          .post(`${fixture.project}/environments`, 'owner', { name: 'leaving' })
          .expect(201)
      ).body as {
        id: string;
      }
    ).id;
    const addresses = fixture.app.get(PrivateAddresses);
    const subnet = await run(fixture.organizationId, () =>
      addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: leaving,
        nodeId,
        block: BLOCK,
      }),
    );
    const [allocationId] = await placed(nodeId, 'held-api', 1);
    if (!allocationId) throw new Error('no allocation');
    // The fixture's environment holds the address; the leaving one only its /27.
    const own = await run(fixture.organizationId, () =>
      addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        nodeId,
        block: BLOCK,
      }),
    );
    await run(fixture.organizationId, () =>
      addresses.addressFor({
        organizationId: fixture.organizationId,
        allocationId,
        nodeId,
        subnet: own,
      }),
    );

    // The environment and the allocation go: their rows stay, emptied, holding the /27 and the host.
    await sql('DELETE FROM environments WHERE id = $1', [leaving]);
    await sql('DELETE FROM allocations WHERE id = $1', [allocationId]);
    expect(
      await sql(
        'SELECT project_id, environment_id FROM environment_subnets WHERE node_id = $1 AND subnet_index = $2',
        [nodeId, subnet.index],
      ),
    ).toEqual([{ project_id: null, environment_id: null }]);
    expect(
      await sql('SELECT allocation_id, host FROM container_addresses WHERE node_id = $1', [nodeId]),
    ).toEqual([{ allocation_id: null, host: 2 }]);
    // So the next environment gets a /27 above both.
    const another = (
      (
        await fixture
          .post(`${fixture.project}/environments`, 'owner', { name: 'another' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const next = await run(fixture.organizationId, () =>
      addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: another,
        nodeId,
        block: BLOCK,
      }),
    );
    expect(next.index).toBe(2);

    // The database holds the plan, whatever writes there.
    const insert = (index: number, environmentId: string | null = null) =>
      sql(
        'INSERT INTO environment_subnets (organization_id, node_id, subnet_index, project_id, environment_id) VALUES ($1, $2, $3, $4, $5)',
        [
          fixture.organizationId,
          otherNode,
          index,
          environmentId ? fixture.projectId : null,
          environmentId,
        ],
      );
    await expect(insert(64)).rejects.toThrow(/environment_subnets_index_check/);
    await expect(insert(-1)).rejects.toThrow(/environment_subnets_index_check/);
    await insert(0, fixture.environmentId);
    await expect(insert(1, fixture.environmentId)).rejects.toThrow(/environment_subnets_held_key/);
    await expect(
      sql('UPDATE environment_subnets SET released_version = 0 WHERE node_id = $1', [otherNode]),
    ).rejects.toThrow(/environment_subnets_released_version_check/);
    await expect(
      sql(
        'INSERT INTO container_addresses (organization_id, node_id, subnet_index, host) VALUES ($1, $2, 0, 31)',
        [fixture.organizationId, otherNode],
      ),
    ).rejects.toThrow(/container_addresses_host_check/);
    // An address of a node's /27 for an allocation of another node.
    const [elsewhere] = await placed(nodeId, 'elsewhere-api', 1);
    await expect(
      sql(
        'INSERT INTO container_addresses (organization_id, node_id, subnet_index, host, allocation_id) VALUES ($1, $2, 0, 2, $3)',
        [fixture.organizationId, otherNode, elsewhere],
      ),
    ).rejects.toThrow(/container_addresses_allocation_fkey/);
    // A /27 that addresses still hold cannot go.
    await expect(
      sql('DELETE FROM environment_subnets WHERE node_id = $1', [nodeId]),
    ).rejects.toThrow(/container_addresses_subnet_fkey/);
    // A project without its environment, and a server the organization does not have.
    await expect(
      sql(
        'INSERT INTO environment_subnets (organization_id, node_id, subnet_index, project_id) VALUES ($1, $2, 5, $3)',
        [fixture.organizationId, otherNode, fixture.projectId],
      ),
    ).rejects.toThrow(/environment_subnets_environment_check/);
    await expect(
      sql(
        'INSERT INTO environment_subnets (organization_id, node_id, subnet_index) VALUES ($1, $2, 5)',
        [fixture.organizationId, '0190f5a8-7b1c-7e2d-8f3a-00000000dead'],
      ),
    ).rejects.toThrow(/environment_subnets_node_fkey/);
    // One unreleased address per allocation; a released one no longer counts.
    const [twice] = await placed(otherNode, 'twice-api', 1);
    const address = (host: number) =>
      sql(
        'INSERT INTO container_addresses (organization_id, node_id, subnet_index, host, allocation_id) VALUES ($1, $2, 0, $3, $4)',
        [fixture.organizationId, otherNode, host, twice],
      );
    await address(3);
    await expect(address(4)).rejects.toThrow(/container_addresses_allocation_id_key/);
    await expect(
      sql('UPDATE container_addresses SET released_version = 0 WHERE allocation_id = $1', [twice]),
    ).rejects.toThrow(/container_addresses_released_version_check/);
    await sql('UPDATE container_addresses SET released_version = 5 WHERE allocation_id = $1', [
      twice,
    ]);
    await address(4);
  });

  it('shows an organization its own rows only', async () => {
    // Rows of its own, whatever the other tests left.
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-isolated.example.com' },
      ready: false,
    });
    const addresses = fixture.app.get(PrivateAddresses);
    const subnet = await run(fixture.organizationId, () =>
      addresses.subnetFor({
        organizationId: fixture.organizationId,
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        nodeId,
        block: BLOCK,
      }),
    );
    const [allocationId] = await placed(nodeId, 'isolated-api', 1);
    if (!allocationId) throw new Error('no allocation');
    await run(fixture.organizationId, () =>
      addresses.addressFor({
        organizationId: fixture.organizationId,
        allocationId,
        nodeId,
        subnet,
      }),
    );
    const seen = await run(fixture.foreignId, () =>
      Promise.all([
        fixture.app.get(PrismaUnitOfWork).client.environmentSubnet.count(),
        fixture.app.get(PrismaUnitOfWork).client.containerAddress.count(),
      ]),
    );
    expect(seen).toEqual([0, 0]);
    // While the organization itself sees both.
    const own = await run(fixture.organizationId, () =>
      Promise.all([
        fixture.app.get(PrismaUnitOfWork).client.environmentSubnet.count({ where: { nodeId } }),
        fixture.app.get(PrismaUnitOfWork).client.containerAddress.count({ where: { nodeId } }),
      ]),
    );
    expect(own).toEqual([1, 1]);
  });
});
