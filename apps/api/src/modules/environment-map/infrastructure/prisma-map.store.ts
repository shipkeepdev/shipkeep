import { Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { DEPLOYMENT_STATES, MAINTENANCE_CHANGES } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { APPLICATION_SOURCES } from '../../apps/domain/application';
import { OBSERVED_STATES } from '../../deployments/domain/observations';
import { NODE_STATUSES } from '../../fleet/domain/node';
import type {
  MapStore,
  MapTarget,
  StoredMapApplication,
  StoredMapServer,
} from '../application/ports';

interface ApplicationRow {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly stop: boolean | null;
  readonly maintenance: string | null;
  readonly release: number | null;
  readonly domains: ShipkeepConfig['domains'] | null;
  readonly databases: ShipkeepConfig['databases'] | null;
  readonly env: Record<string, string> | null;
  readonly asked: number | null;
  readonly last_id: string | null;
  readonly last_state: string;
  readonly last_stop: boolean;
  readonly last_maintenance: string | null;
  readonly last_recreate: boolean;
  readonly last_started_at: Date;
  readonly last_finished_at: Date | null;
  readonly replicas: { readonly serverId: string; readonly state: string | null }[] | null;
  readonly automatic: { readonly hostname: string; readonly https: boolean }[] | null;
}

@Injectable()
export class PrismaMapStore implements MapStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async applications(target: MapTarget, limit: number): Promise<StoredMapApplication[]> {
    // One statement, so one snapshot: the replicas are those of the release read with them.
    const rows = await this.database.client.$queryRaw<ApplicationRow[]>`
      SELECT app.id, app.name, app.source, serving.stop, serving.maintenance, serving.release,
        read.config -> 'domains' AS domains, read.config -> 'databases' AS databases,
        read.config -> 'env' AS env, read.config #> '{scale,replicas}' AS asked,
        last.id AS last_id, last.state AS last_state, last.plan_stop AS last_stop,
        last.plan_maintenance AS last_maintenance, last.plan_recreate AS last_recreate,
        last.started_at AS last_started_at, last.finished_at AS last_finished_at,
        placed.replicas, given.automatic
      FROM applications app
      LEFT JOIN LATERAL (
        SELECT d.plan_stop AS stop, d.plan_maintenance AS maintenance, r.config,
          -- After a stop nothing serves.
          CASE WHEN NOT d.plan_stop THEN r.id END AS release_id,
          CASE WHEN NOT d.plan_stop THEN r.number END AS release
        FROM deployments d
        JOIN releases r ON r.organization_id = d.organization_id AND r.id = d.release_id
        WHERE d.organization_id = app.organization_id AND d.application_id = app.id
          AND d.state = 'succeeded'
        ORDER BY d.finished_at DESC, d.id DESC LIMIT 1
      ) serving ON true
      CROSS JOIN LATERAL (
        SELECT CASE WHEN serving.release_id IS NULL THEN app.config ELSE serving.config END AS config
      ) read
      LEFT JOIN LATERAL (
        SELECT d.* FROM deployments d
        WHERE d.organization_id = app.organization_id AND d.application_id = app.id
        ORDER BY d.started_at DESC, d.id DESC LIMIT 1
      ) last ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object('serverId', a.node_id, 'state', o.state) ORDER BY a.replica
        ) AS replicas
        FROM allocations a
        LEFT JOIN allocation_observations o
          ON o.organization_id = a.organization_id AND o.allocation_id = a.id
        WHERE a.organization_id = app.organization_id AND a.application_id = app.id
          AND a.release_id = serving.release_id AND a.state = 'placed'
      ) placed ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object('hostname', address.name, 'https', address.https) ORDER BY address.name
        ) AS automatic
        FROM (
          SELECT host.name, bool_and(a.route_tls = 'auto') AS https
          FROM allocations a CROSS JOIN LATERAL unnest(a.route_hosts) AS host(name)
          WHERE a.organization_id = app.organization_id AND a.application_id = app.id
            AND a.release_id = serving.release_id AND a.state = 'placed'
            -- Null without domains.
            AND ((read.config -> 'domains') ? host.name) IS NOT TRUE
          GROUP BY host.name
        ) address
      ) given ON true
      WHERE app.organization_id = ${target.organizationId}::uuid
        AND app.project_id = ${target.projectId}::uuid
        AND app.environment_id = ${target.environmentId}::uuid
      ORDER BY app.name
      LIMIT ${limit}`;
    return rows.map(application);
  }

  async servers(organizationId: string, ids: readonly string[]): Promise<StoredMapServer[]> {
    const rows = await this.database.client.node.findMany({
      where: { organizationId, id: { in: [...ids] } },
      select: { id: true, name: true, status: true, lastHeartbeatAt: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({ ...row, status: known(NODE_STATUSES, row.status) }));
  }
}

function application(row: ApplicationRow): StoredMapApplication {
  return {
    id: row.id,
    name: row.name,
    source: known(APPLICATION_SOURCES, row.source),
    serving:
      row.stop === null ? null : { stop: row.stop, maintenance: maintenance(row.maintenance) },
    release: row.release,
    asked: row.asked ?? 1,
    domains: row.domains ?? [],
    databases: row.databases ?? [],
    env: row.env ?? {},
    deployment:
      row.last_id === null
        ? null
        : {
            id: row.last_id,
            state: known(DEPLOYMENT_STATES, row.last_state),
            stop: row.last_stop,
            maintenance: maintenance(row.last_maintenance),
            recreate: row.last_recreate,
            startedAt: row.last_started_at,
            finishedAt: row.last_finished_at,
          },
    replicas: (row.replicas ?? []).map(({ serverId, state }) => ({
      serverId,
      state: state === null ? null : known(OBSERVED_STATES, state),
    })),
    automatic: row.automatic ?? [],
  };
}

const maintenance = (value: string | null) =>
  value === null ? null : known(MAINTENANCE_CHANGES, value);

/** A CHECK of the table keeps these values to the list: another one is a defect, not a case. */
function known<T extends string>(values: readonly T[], value: string): T {
  const found = values.find((candidate) => candidate === value);
  if (found === undefined) throw new Error('Unknown value in the storage of a map.');
  return found;
}
