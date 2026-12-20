import { type Database } from './database-api';

/** A running PostgreSQL that uses about half its disk, as the API answers it. */
export const DATABASE: Database = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
  name: 'pg-factures',
  engine: 'postgresql',
  major: '18',
  image: `postgres:18.7-trixie@sha256:${'d'.repeat(64)}`,
  cpuMillis: 1000,
  memoryBytes: 2 ** 30,
  diskBytes: 10 * 2 ** 30,
  state: 'running',
  failure: null,
  update: null,
  updateFailure: null,
  rotationFailure: null,
  rotationProblem: null,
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
  backup: { lastSucceededAt: null, underway: false, level: 'never', schedule: null },
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-19T10:00:00.000Z',
};
