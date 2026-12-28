import { create } from '@bufbuild/protobuf';
import { StateReportSchema } from '@shipkeep/proto-ts';

import type { NodeStatus } from '../domain/node';

import { MemoryNodeStore } from './fakes.spec-helpers';
import { NodeDisk } from './node-disk';
import type { FleetTransaction } from './ports';
import { StateReports } from './state-reports';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const GIB = 2n ** 30n;
const identity = { organizationId: ORG, nodeId: NODE, serial: '01' };

function setup(status: NodeStatus = 'ready') {
  const nodes = new MemoryNodeStore();
  nodes.nodes.push({
    id: NODE,
    organizationId: ORG,
    name: 'edge-1',
    status,
    labels: {},
    facts: { hostname: 'edge-1', cpu_count: 2, disk_bytes: 1, disk_free_bytes: 1 },
    publicAddresses: [],
    leaseEpoch: 1,
    createdAt: new Date(0),
    lastHeartbeatAt: null,
  });
  const write = vi.spyOn(nodes, 'updateFacts');
  const transaction = {
    runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
  } as unknown as FleetTransaction;
  return {
    disk: new NodeDisk(nodes, transaction, new StateReports()),
    facts: () => nodes.nodes[0]?.facts,
    writes: () => write.mock.calls.length,
  };
}

describe('NodeDisk', () => {
  it('replaces the disk of the facts, and only it, when the measurement changed', async () => {
    const { disk, facts, writes } = setup();
    const report = create(StateReportSchema, {
      diskBytes: 100n * GIB,
      diskFreeBytes: 40n * GIB,
      buildDiskBytes: 20n * GIB,
      buildDiskUsedBytes: 3n * GIB,
    });
    await disk.record(identity, report);
    expect(facts()).toEqual({
      hostname: 'edge-1',
      cpu_count: 2,
      disk_bytes: 100 * 2 ** 30,
      disk_free_bytes: 40 * 2 ** 30,
      build_disk_bytes: 20 * 2 ** 30,
      build_disk_used_bytes: 3 * 2 ** 30,
    });
    await disk.record(identity, report);
    expect(writes()).toBe(1);
    // Builds that no longer take any of it are forgotten.
    await disk.record(
      identity,
      create(StateReportSchema, { diskBytes: 100n * GIB, diskFreeBytes: 40n * GIB }),
    );
    expect(facts()).toMatchObject({ build_disk_bytes: 0, build_disk_used_bytes: 0 });
  });

  it('keeps what it has when an agent says nothing, or what no disk is', async () => {
    const { disk, writes } = setup();
    for (const [diskBytes, diskFreeBytes, buildDiskBytes = 0n, buildDiskUsedBytes = 0n] of [
      [0n, 0n],
      [0n, 40n * GIB],
      [100n * GIB, 101n * GIB],
      [2n ** 64n - 1n, 1n],
      [100n * GIB, 40n * GIB, 101n * GIB],
      [100n * GIB, 40n * GIB, 20n * GIB, 21n * GIB],
    ] as const)
      await disk.record(
        identity,
        create(StateReportSchema, {
          diskBytes,
          diskFreeBytes,
          buildDiskBytes,
          buildDiskUsedBytes,
        }),
      );
    expect(writes()).toBe(0);
  });

  it('leaves a removed server, and one of another organization, alone', async () => {
    const { disk, writes } = setup('removed');
    const report = create(StateReportSchema, { diskBytes: GIB, diskFreeBytes: 1n });
    await disk.record(identity, report);
    await disk.record({ ...identity, organizationId: NODE }, report);
    expect(writes()).toBe(0);
  });
});
