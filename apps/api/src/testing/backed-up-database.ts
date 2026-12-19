import { Secret } from '@shipkeep/domain';
import type { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import {
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  type BackupStore,
  type BackupTargetStore,
} from '../modules/backups/application/ports';
import type { DatabaseBackup } from '../modules/backups/domain/backup';

import { databaseAllocationRow, databaseRow, insertRow } from './database-rows';
import { enrollTestNode } from './enroll-test-node';
import type { TenantHttpFixture } from './tenant-http';

/** A running database of the fixture's environment, on a server of its own. Returns its id. */
export async function runningDatabase(
  fixture: TenantHttpFixture,
  admin: Client,
  name = 'orders-db',
): Promise<string> {
  const nodeId = await enrollTestNode(fixture, {
    name: `${name}-server`,
    facts: { hostname: `${name}-server`, agent_version: 'dev' },
  });
  const database = databaseRow(fixture, { name });
  await insertRow(admin, 'databases', database);
  await insertRow(admin, 'allocations', databaseAllocationRow(database, nodeId));
  const now = new Date();
  await insertRow(admin, 'volumes', {
    id: uuidv7(),
    organization_id: fixture.organizationId,
    project_id: fixture.projectId,
    environment_id: fixture.environmentId,
    database_id: database.id,
    node_id: nodeId,
    name: 'data',
    docker_name: `sk-vol-${database.id.slice(-12)}-data`,
    size_bytes: 1,
    created_at: now,
    updated_at: now,
  });
  return database.id;
}

/** A backup target of the fixture's organization, which no storage was asked about. */
export async function storedTarget(
  fixture: TenantHttpFixture,
  changes: Partial<Parameters<BackupTargetStore['insert']>[1]> = {},
): Promise<string> {
  const target = await fixture.database.runTenant(fixture.organizationId, () =>
    fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE).insert(
      fixture.organizationId,
      {
        name: 'backups-par',
        endpoint: 'https://s3.example.com',
        region: 'fr-par',
        bucket: 'acme-backups',
        prefix: 'shipkeep/',
        pathStyle: true,
        retention: 'shipkeep',
        isDefault: true,
        ...changes,
      },
      {
        credentials: {
          accessKeyId: 'FAKEKEY',
          secretAccessKey: new Secret('sk_test_fake_backup_secret'),
        },
        keys: {
          recipient: `age1pq1${'q'.repeat(1952)}`,
          identity: new Secret('AGE-SECRET-KEY-PQ-1FAKE'),
        },
      },
      new Date(),
    ),
  );
  return target.id;
}

/** A good backup of 33 MiB of that database, in the target. */
export async function storedBackup(
  fixture: TenantHttpFixture,
  targetId: string,
  changes: Partial<DatabaseBackup> = {},
): Promise<DatabaseBackup> {
  const at = new Date();
  const { organizationId, projectId, environmentId } = fixture;
  const backup: DatabaseBackup = {
    subject: 'database',
    applicationId: null,
    applicationName: null,
    volumeId: null,
    volumeName: null,
    pause: false,
    id: uuidv7(),
    organizationId,
    projectId,
    environmentId,
    databaseId: null,
    databaseName: 'orders-db',
    engine: 'postgresql',
    major: '18',
    cpuMillis: 1000,
    memoryBytes: 2 ** 30,
    diskBytes: 10 * 2 ** 30,
    targetId,
    endpoint: 'https://s3.example.com',
    bucket: 'acme-backups',
    objectKey: 'shipkeep/databases/orders-db/archive.dump.age',
    state: 'succeeded',
    failure: null,
    attempt: 1,
    cancelledAt: null,
    retryAt: null,
    operationId: null,
    actionId: null,
    uploadId: 'upload-1',
    partSizeBytes: 16 * 2 ** 20,
    sizeBytes: 33 * 2 ** 20,
    sha256: 'b'.repeat(64),
    parts: 3,
    tables: 12,
    createdAt: at,
    updatedAt: at,
    endedAt: at,
    scheduled: false,
    scheduleId: null,
    deletedAt: null,
    ...changes,
  };
  await fixture.database.runTenant(organizationId, () =>
    fixture.app.get<BackupStore>(BACKUP_STORE).insert(backup, new Secret('c'.repeat(64))),
  );
  return backup;
}
