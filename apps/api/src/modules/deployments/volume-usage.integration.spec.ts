import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { StateReportSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { NodeLiveness } from '../fleet/application/node-liveness';
import { StateReports } from '../fleet/application/state-reports';

const GIB = 2n ** 30n;

/** ADR 0038, M5.0d: what agents measure, kept with PostgreSQL and the restricted runtime role. */
describe('volume sizes and disks from state reports with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  async function volume(organizationId: string, nodeId: string, dockerName: string) {
    const [projectId, environmentId] =
      organizationId === fixture.organizationId
        ? [fixture.projectId, fixture.environmentId]
        : [uuidv7(), uuidv7()];
    if (organizationId !== fixture.organizationId) {
      await admin.query(
        `INSERT INTO projects (id, organization_id, name, slug, updated_at)
         VALUES ($1, $2, 'Other', 'other', now())`,
        [projectId, organizationId],
      );
      await admin.query(
        `INSERT INTO environments (id, organization_id, project_id, name, updated_at)
         VALUES ($1, $2, $3, 'production', now())`,
        [environmentId, organizationId, projectId],
      );
    }
    const id = uuidv7();
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id, name,
         docker_name, size_bytes, detached_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'uploads', $6, $7, now(), now(), '2026-12-01T00:00:00Z')`,
      [id, organizationId, projectId, environmentId, nodeId, dockerName, String(5n * GIB)],
    );
    return id;
  }
  const used = async (id: string) =>
    (
      await admin.query<{ used_bytes: string | null; measured_at: Date | null; updated_at: Date }>(
        'SELECT used_bytes, measured_at, updated_at FROM volumes WHERE id = $1',
        [id],
      )
    ).rows[0];

  it('keeps each server’s own volumes and disk, and nothing of another server or tenant', async () => {
    const enroll = (organizationId: string, hostname: string) =>
      enrollTestNode(
        { ...fixture, organizationId },
        { facts: { hostname, disk_bytes: 1000, disk_free_bytes: 900 }, ready: false },
      );
    const mine = await enroll(fixture.organizationId, 'edge-1');
    const neighbour = await enroll(fixture.organizationId, 'edge-2');
    const foreign = await enroll(fixture.foreignId, 'edge-3');
    // One name on every server: only the reporting one's is measured.
    const name = 'sk-vol-0123456789ab-uploads';
    const own = await volume(fixture.organizationId, mine, name);
    const others = [
      await volume(fixture.organizationId, neighbour, name),
      await volume(fixture.foreignId, foreign, name),
    ];
    const measured = new Date(Date.now() - 120_000);
    const report = (sizeBytes: bigint) =>
      create(StateReportSchema, {
        volumes: [
          { name, sizeBytes },
          { name: 'sk-vol-unknown', sizeBytes: 7n },
        ],
        observedAt: timestampFromDate(new Date()),
        volumesMeasuredAt: timestampFromDate(measured),
        diskBytes: 100n * GIB,
        diskFreeBytes: 40n * GIB,
      });
    const deliver = (sizeBytes: bigint) =>
      fixture.app
        .get(StateReports)
        .deliver(
          { organizationId: fixture.organizationId, nodeId: mine, serial: '' },
          report(sizeBytes),
        );
    await deliver(GIB);
    await deliver(GIB);
    const kept = await used(own);
    expect(kept.used_bytes).toBe(String(GIB));
    expect(Math.abs((kept.measured_at?.getTime() ?? 0) - measured.getTime())).toBeLessThan(5000);
    // What a person changes has its own time.
    expect(kept.updated_at.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    for (const other of others) expect((await used(other)).used_bytes).toBeNull();

    const facts = await admin.query<{ id: string; facts: Record<string, unknown> }>(
      'SELECT id, facts FROM nodes ORDER BY name',
    );
    expect(facts.rows.map(({ id, facts: { disk_free_bytes } }) => [id, disk_free_bytes])).toEqual([
      [mine, Number(40n * GIB)],
      [neighbour, 900],
      [foreign, 900],
    ]);

    // Past its size: said once, by the server that measured it.
    await deliver(6n * GIB);
    await deliver(6n * GIB);
    const events = await auditLog().findMany({ where: { action: 'volume.usage_level_changed' } });
    expect(
      events.map(({ actorKind, actorId, targetId, metadata }) => [
        actorKind,
        actorId,
        targetId,
        metadata,
      ]),
    ).toEqual([
      ['node', mine, own, expect.objectContaining({ from: 'ok', to: 'over', name: 'uploads' })],
    ]);
  });

  it('loses no other fact that commits while it writes the disk, or a hello its version', async () => {
    const { organizationId } = fixture;
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-4', agent_version: '0.1.0', disk_bytes: 1000, disk_free_bytes: 900 },
      ready: false,
    });
    const identity = { organizationId, nodeId, serial: '' };
    const facts = async () =>
      (
        await admin.query<{ facts: Record<string, unknown> }>(
          'SELECT facts FROM nodes WHERE id = $1',
          [nodeId],
        )
      ).rows[0].facts;
    /** Runs `work` while `change` is written and not committed, then commits it. */
    const during = async (change: object, work: () => Promise<void>) => {
      await admin.query('BEGIN');
      await admin.query('UPDATE nodes SET facts = facts || $2::jsonb WHERE id = $1', [
        nodeId,
        JSON.stringify(change),
      ]);
      const working = work();
      await vi.waitFor(async () => {
        const waiting = await admin.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`,
        );
        expect(waiting.rowCount).toBe(1);
      });
      await admin.query('COMMIT');
      await working;
    };

    const disk = create(StateReportSchema, { diskBytes: 100n * GIB, diskFreeBytes: 40n * GIB });
    await during({ agent_version: '0.2.0' }, () =>
      fixture.app.get(StateReports).deliver(identity, disk),
    );
    // A report that names no builds disk says that the server has none.
    const measured = {
      disk_bytes: Number(100n * GIB),
      disk_free_bytes: Number(40n * GIB),
      build_disk_bytes: 0,
      build_disk_used_bytes: 0,
    };
    expect(await facts()).toEqual({ hostname: 'edge-4', agent_version: '0.2.0', ...measured });

    // The other way around: the agent says its version while its disk is written.
    await during({ disk_free_bytes: 1 }, () =>
      fixture.app.get(NodeLiveness).hello(identity, '0.3.0'),
    );
    expect(await facts()).toEqual({
      hostname: 'edge-4',
      agent_version: '0.3.0',
      ...measured,
      disk_free_bytes: 1,
    });
  });
});
