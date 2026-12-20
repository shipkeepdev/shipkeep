import { type Backup, type Database, type Engine } from './database-api';

/** A running PostgreSQL that uses about half its disk, as the API answers it. */
export const DATABASE: Database = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
  name: 'pg-factures',
  engine: 'postgresql',
  major: '18',
  image: `postgres:18.7-trixie@sha256:${'d'.repeat(64)}`,
  cpuMillis: 1000,
  memoryBytes: 2 ** 30,
  dataMemoryBytes: null,
  diskBytes: 10 * 2 ** 30,
  state: 'running',
  failure: null,
  update: null,
  updateFailure: null,
  resizeFailure: null,
  rotationImmediate: false,
  rotationFailure: null,
  rotationProblem: null,
  rotationWaits: false,
  address: 'pg-factures.production.lumen.internal',
  port: 5432,
  server: { id: '0190f5a8-7b1c-7e2d-8f3a-0000000000d2', name: 'srv-par-1' },
  container: {
    name: 'sk-pg-factures-0000000000f1-db',
    state: 'running',
    stopReason: null,
    observedAt: '2026-12-19T10:05:00.000Z',
  },
  volume: {
    name: 'data',
    path: '/var/lib/postgresql',
    usedBytes: 4.6 * 2 ** 30,
    measuredAt: '2026-12-19T10:00:00.000Z',
    usage: 'ok',
  },
  backup: {
    lastSucceededAt: null,
    underway: false,
    level: 'never',
    schedule: null,
    restoreTests: { enabled: false, level: 'off', lastPassedAt: null, nextAt: null, last: null },
  },
  restore: null,
  formerServers: [],
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-19T10:00:00.000Z',
};

const engine = (
  id: Engine['id'],
  name: string,
  license: string,
  port: number,
  minMemoryBytes: number,
  ...majors: string[]
): Engine => ({
  id,
  name,
  license,
  port,
  minMemoryBytes,
  minDiskBytes: 2 ** 30,
  dataMemoryPercent: null,
  leastDiskPercent: null,
  versions: majors.map((major) => ({ major, version: `${major}.1` })),
});
/** What the control plane offers, as the API answers it. */
export const ENGINES: readonly Engine[] = [
  engine('postgresql', 'PostgreSQL', 'PostgreSQL License', 5432, 2 ** 28, '18', '17', '16'),
  engine('mysql', 'MySQL', 'GPL-2.0', 3306, 2 ** 29, '9.7', '8.4'),
  engine('mariadb', 'MariaDB', 'GPL-2.0', 3306, 2 ** 28, '12.3', '11.8'),
  {
    ...engine('redis', 'Redis', 'AGPL-3.0', 6379, 2 ** 29, '8.2'),
    dataMemoryPercent: 33,
    leastDiskPercent: 132,
  },
  {
    ...engine('mongodb', 'MongoDB', 'SSPL-1.0', 27017, 2 ** 30, '9.0', '8.0'),
    minDiskBytes: 5 * 2 ** 30,
  },
];

/** A backup that succeeded last night, as the API answers it. */
export const BACKUP: Backup = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1',
  subject: 'database',
  databaseId: DATABASE.id,
  databaseName: DATABASE.name,
  engine: 'postgresql',
  major: '18',
  applicationId: null,
  applicationName: null,
  volumeId: null,
  volumeName: null,
  pause: false,
  cpuMillis: DATABASE.cpuMillis,
  memoryBytes: DATABASE.memoryBytes,
  diskBytes: DATABASE.diskBytes,
  scheduled: true,
  restoreTest: null,
  state: 'succeeded',
  attempt: 1,
  failure: null,
  retryAt: null,
  destination: {
    targetId: '0190f5a8-7b1c-7e2d-8f3a-0000000000e2',
    retention: 'shipkeep',
    endpoint: 'https://s3.fr-par.scw.cloud',
    bucket: 'atelier-nord-backups',
    objectKey: 'databases/pg-factures/2026-12-19.dump.age',
  },
  sizeBytes: 2.1 * 2 ** 30,
  sha256: 'a'.repeat(64),
  createdAt: '2026-12-19T02:00:00.000Z',
  endedAt: '2026-12-19T02:01:48.000Z',
};

/** A restore of that backup into a new database, under way, as the API answers it. */
export const RESTORE: NonNullable<Database['restore']> = {
  backupId: BACKUP.id,
  inPlace: false,
  state: 'restoring',
  failure: null,
  applications: [],
  createdAt: '2026-12-19T10:00:00.000Z',
  endedAt: null,
};

/** A restore test of that backup that passed, as the API answers it. */
export const RESTORE_TEST: NonNullable<Backup['restoreTest']> = {
  backupId: BACKUP.id,
  state: 'passed',
  reason: null,
  message: null,
  expectedTables: 12,
  foundTables: 12,
  clearing: false,
  startedAt: '2026-12-19T02:02:00.000Z',
  endedAt: '2026-12-19T02:04:00.000Z',
};
