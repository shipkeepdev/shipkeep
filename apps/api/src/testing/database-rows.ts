import type { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import type { TenantHttpFixture } from './tenant-http';

/** Inserts one row of `table`, its column names from the test alone. */
export async function insertRow(
  client: Client,
  table: string,
  row: Readonly<Record<string, unknown>>,
): Promise<void> {
  const columns = Object.keys(row);
  await client.query(
    `INSERT INTO ${table} (${columns.join(', ')})
     VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
    Object.values(row),
  );
}

/** A row by its column names, with the columns other rows refer to. */
export type DatabaseRow = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly organization_id: string;
};
export type AllocationRow = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly node_id: string;
  readonly container: string;
};

/** A managed database's row in the fixture's environment, as nothing creates one yet (M5.1d). */
export function databaseRow(
  fixture: Pick<TenantHttpFixture, 'organizationId' | 'projectId' | 'environmentId'>,
  overrides: Readonly<Record<string, unknown>> = {},
): DatabaseRow {
  const now = new Date();
  return {
    id: uuidv7(),
    organization_id: fixture.organizationId,
    project_id: fixture.projectId,
    environment_id: fixture.environmentId,
    name: 'billing-db',
    engine: 'postgresql',
    major: '18',
    image: `postgres:18.7-trixie@sha256:${'a'.repeat(64)}`,
    cpu_millis: 1000,
    memory_bytes: 2 ** 30,
    disk_bytes: 10 * 2 ** 30,
    state: 'running',
    operation: 1,
    operation_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

/** A backup of that database that succeeded, to a target since removed. */
export function backupRow(
  database: DatabaseRow,
  overrides: Readonly<Record<string, unknown>> = {},
): DatabaseRow {
  const now = new Date();
  return {
    id: uuidv7(),
    organization_id: database.organization_id,
    project_id: database['project_id'],
    environment_id: database['environment_id'],
    database_id: database.id,
    database_name: database['name'],
    engine: 'postgresql',
    major: '18',
    cpu_millis: 1000,
    memory_bytes: 2 ** 30,
    disk_bytes: 10 * 2 ** 30,
    endpoint: 'https://s3.example.com',
    bucket: 'acme-backups',
    object_key: 'shipkeep/databases/billing-db/archive.dump.age',
    state: 'succeeded',
    attempt: 1,
    upload_id: 'upload-1',
    secret_enc: Buffer.from('fake ciphertext of a backup'),
    part_size_bytes: 16 * 2 ** 20,
    size_bytes: 5,
    sha256: 'b'.repeat(64),
    parts: 1,
    created_at: now,
    updated_at: now,
    ended_at: now,
    ...overrides,
  };
}

/** That database's schedule, every day at 03:00. */
export function backupScheduleRow(
  database: DatabaseRow,
  overrides: Readonly<Record<string, unknown>> = {},
): DatabaseRow {
  const now = new Date();
  return {
    id: uuidv7(),
    organization_id: database.organization_id,
    project_id: database['project_id'],
    environment_id: database['environment_id'],
    database_id: database.id,
    cron: '0 3 * * *',
    keep: 14,
    created_at: now,
    set_at: now,
    ...overrides,
  };
}

/** The placed allocation of a database's container on a node. */
export function databaseAllocationRow(
  database: DatabaseRow,
  nodeId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): AllocationRow {
  const now = new Date();
  return {
    id: uuidv7(),
    organization_id: database.organization_id,
    database_id: database.id,
    node_id: nodeId,
    replica: 0,
    container: `sk-db-${database.id.slice(-12)}`,
    port: 5432,
    cpu_millis: 1000,
    memory_bytes: 2 ** 30,
    state: 'placed',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

/** A restore of that backup into a database, whose data comes now. */
export function restoreRow(
  backup: DatabaseRow,
  database: DatabaseRow,
  overrides: Readonly<Record<string, unknown>> = {},
): DatabaseRow {
  const now = new Date();
  return {
    id: uuidv7(),
    organization_id: database.organization_id,
    project_id: database['project_id'],
    environment_id: database['environment_id'],
    backup_id: backup.id,
    database_id: database.id,
    volume_name: 'data',
    in_place: false,
    state: 'restoring',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

/** A restore test of a backup that runs on that server. */
export function restoreTestRow(
  backup: DatabaseRow,
  nodeId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  const now = new Date();
  const name = `sk-test-${backup.id.slice(-12)}`;
  return {
    backup_id: backup.id,
    organization_id: backup.organization_id,
    database_id: backup['database_id'],
    node_id: nodeId,
    container: name,
    volume: name,
    cpu_millis: 1000,
    memory_bytes: 2 ** 30,
    disk_bytes: 2 ** 30,
    state: 'running',
    expected_tables: 12,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}
