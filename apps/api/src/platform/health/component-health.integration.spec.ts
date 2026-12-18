import { resolve } from 'node:path';

import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';

import { applyMigrations } from '../../testing/apply-migrations';
import { resetDatabase } from '../../testing/reset-database';
import type { AppConfig } from '../config/app-config';
import { JobQueue } from '../jobs/job-queue';
import { PrismaService } from '../prisma/prisma.service';

import { ComponentHealth } from './component-health';

/**
 * ADR 0037 with PostgreSQL and pg-boss: the database and the job queue of the components' health.
 * A job waiting more than five minutes past its time makes the queue fail; PostgreSQL out of
 * reach makes both fail. The other components are covered by component-health.spec.ts.
 */
describe('component health with PostgreSQL', () => {
  const databaseUrl = process.env['DATABASE_URL'] ?? '';
  const queue = 'health-probe-test';
  const settings = (url: string) =>
    ({
      get: (key: string) =>
        ({
          DATABASE_URL: new Secret(url),
          REGISTRY_URL: 'http://127.0.0.1:9',
          AGENT_GATEWAY_ADDR: '127.0.0.1:9',
        })[key],
    }) as unknown as AppConfig;
  let prisma: PrismaService;
  let jobs: JobQueue;
  let admin: Client;

  beforeAll(async () => {
    await resetDatabase(databaseUrl);
    await applyMigrations(databaseUrl, resolve(__dirname, '../../../prisma/migrations'));
    // pg-boss creates its tables in shipkeep_jobs when it starts, as the control plane's does.
    jobs = new JobQueue(settings(databaseUrl));
    await jobs.onModuleInit();
    await jobs.createQueue(queue);
    prisma = new PrismaService(settings(databaseUrl));
    await prisma.onModuleInit();
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin.end();
    await prisma.onModuleDestroy();
    await jobs.stop({ graceful: false });
  });

  beforeEach(async () => {
    await admin.query('DELETE FROM shipkeep_jobs.job WHERE name = $1', [queue]);
  });

  const states = async (client = prisma) =>
    new ComponentHealth(client, settings(databaseUrl)).check();
  /** A job of the test queue in `state`, due `minutes` ago (negative: later). */
  const job = async (state: string, minutes: number) => {
    const id = await jobs.send(queue, {});
    await admin.query(
      `UPDATE shipkeep_jobs.job SET state = $2::shipkeep_jobs.job_state,
         start_after = now() - make_interval(mins => $3) WHERE id = $1`,
      [id, state, minutes],
    );
  };

  it('says ok while no job waits more than five minutes past its time', async () => {
    expect(await states()).toMatchObject({ database: 'ok', jobQueue: 'ok' });
    await job('created', 4);
    // Planned for later, however long ago it was sent: not late.
    await job('created', -60);
    // Running, or done: not waiting.
    await job('active', 30);
    await job('completed', 30);
    expect(await states()).toMatchObject({ database: 'ok', jobQueue: 'ok' });
  });

  it('says failing once a job waits more than five minutes past its time', async () => {
    await job('created', 6);
    expect(await states()).toMatchObject({ database: 'ok', jobQueue: 'failing' });
  });

  it('counts a retry whose time has come as waiting', async () => {
    await job('retry', 6);
    expect(await states()).toMatchObject({ database: 'ok', jobQueue: 'failing' });
  });

  it('says failing for both when PostgreSQL is out of reach', async () => {
    // Nothing listens on port 9 of loopback: PostgreSQL stopped, as far as the control plane sees.
    const unreachable = new PrismaService(settings('postgresql://shipkeep:x@127.0.0.1:9/shipkeep'));
    try {
      expect(await states(unreachable)).toMatchObject({ database: 'failing', jobQueue: 'failing' });
    } finally {
      await unreachable.onModuleDestroy();
    }
  });
});
