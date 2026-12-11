import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { Secret } from '@shipkeep/domain';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';

import { applyMigrations } from '../../testing/apply-migrations';
import { POSTGRES_TEST_IMAGE } from '../../testing/postgres-image';
import { resetDatabase } from '../../testing/reset-database';
import { AppConfig } from '../../platform/config/app-config';
import type { ParsedConfig } from '../../platform/config/config.schema';
import { PrismaService } from '../../platform/prisma/prisma.service';

import { PrismaDatabaseSessions } from './infrastructure/prisma-database-sessions';

/** #626: the control plane's idle sessions, as `pg_stat_activity` shows them to its role. */
describe('idle PostgreSQL sessions with PostgreSQL', () => {
  let container: StartedPostgreSqlContainer | undefined;
  let admin: Client;
  let roleUrl = '';
  let prisma: PrismaService;
  let sessions: PrismaDatabaseSessions;
  const role = `shipkeep_sessions_${randomBytes(3).toString('hex')}`;

  beforeAll(async () => {
    if (!process.env['DATABASE_URL'])
      container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE).start();
    const url = container?.getConnectionUri() ?? process.env['DATABASE_URL'] ?? '';
    await resetDatabase(url);
    await applyMigrations(url, resolve(__dirname, '../../../prisma/migrations'));
    admin = new Client({ connectionString: url });
    await admin.connect();
    // A role of its own, so that only this test's sessions count. Generated fixture password.
    const password = randomBytes(24).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER PASSWORD '${password}'`);
    const login = new URL(url);
    login.username = role;
    login.password = password;
    roleUrl = login.toString();
    prisma = new PrismaService(
      new AppConfig(new ConfigService<ParsedConfig, true>({ DATABASE_URL: new Secret(roleUrl) })),
    );
    await prisma.onModuleInit();
    sessions = new PrismaDatabaseSessions(prisma);
  });
  afterAll(async () => {
    await prisma.onModuleDestroy();
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
    await container?.stop();
  });

  /** A session of the role left idle, as a control plane that lost its network leaves one. */
  const left = async (): Promise<Client> => {
    const client = new Client({ connectionString: roleUrl });
    await client.connect();
    await client.query('SELECT 1');
    return client;
  };

  it('counts the idle sessions that began before a start, and their age, and none after', async () => {
    const before = await left();
    await new Promise((settle) => setTimeout(settle, 1100));
    const start = new Date();
    const after = await left();
    try {
      const found = await sessions.idleBefore(start);
      expect(found).toEqual({ role, count: 1, oldestSeconds: expect.any(Number) as number });
      expect(found.oldestSeconds).toBeGreaterThanOrEqual(1);
      // Every idle session of the role, wherever it began: both, and this store's own pool.
      const idle = await sessions.idle();
      expect(idle.role).toBe(role);
      expect(idle.count).toBeGreaterThanOrEqual(2);
    } finally {
      await after.end();
    }
    // One that ends, as a drained session does, is no longer counted.
    await before.end();
    await new Promise((settle) => setTimeout(settle, 200));
    expect((await sessions.idleBefore(start)).count).toBe(0);
  });

  it('does not count a session busy in a query', async () => {
    const busy = new Client({ connectionString: roleUrl });
    await busy.connect();
    const sleeping = busy.query('SELECT pg_sleep(2)');
    await new Promise((settle) => setTimeout(settle, 300));
    try {
      expect((await sessions.idleBefore(new Date())).count).toBe(0);
    } finally {
      await sleeping;
      await busy.end();
    }
  });
});
