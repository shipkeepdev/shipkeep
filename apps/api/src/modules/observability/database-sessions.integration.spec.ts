import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { Secret } from '@shipkeep/domain';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';

import { applyMigrations } from '../../testing/apply-migrations';
import { CONNECTION_NAME } from '../../platform/prisma/connection-name';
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
    const inTransaction = await left();
    await inTransaction.query('BEGIN');
    await inTransaction.query('SELECT 1');
    await new Promise((settle) => setTimeout(settle, 1100));
    const start = Date.now();
    // Past the few milliseconds between the uptime taken here and PostgreSQL's now().
    await new Promise((settle) => setTimeout(settle, 500));
    const after = await left();
    // Closed once each, whatever fails: a session left open would count in the next test.
    const open = [before, inTransaction, after];
    const uptime = () => (Date.now() - start) / 1000;
    try {
      // Idle in a transaction counts: a process that died in one leaves its session so.
      const found = await sessions.idleBefore(uptime());
      expect(found).toEqual({ role, count: 2, oldestSeconds: expect.any(Number) as number });
      expect(found.oldestSeconds).toBeGreaterThanOrEqual(1);
      // Every idle session of the role, wherever it began: these three, and this store's pool.
      const idle = await sessions.idle();
      expect(idle.role).toBe(role);
      expect(idle.count).toBeGreaterThanOrEqual(3);
      // One that ends, as a drained session does, is no longer counted.
      await Promise.all(open.splice(0, 2).map((client) => client.end()));
      await new Promise((settle) => setTimeout(settle, 200));
      expect((await sessions.idleBefore(uptime())).count).toBe(0);
    } finally {
      await Promise.all(open.map((client) => client.end()));
    }
  });

  it("never counts this process's own sessions, whatever the clocks say", async () => {
    // Two queries at once leave the pool two sessions: one stays idle while the next one reads.
    await Promise.all([
      prisma.$queryRaw`SELECT 1 AS one FROM pg_sleep(0.2)`,
      prisma.$queryRaw`SELECT 1 AS one FROM pg_sleep(0.2)`,
    ]);
    // Its pool's sessions carry its name.
    const named = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND application_name = $2',
      [role, CONNECTION_NAME],
    );
    expect(named.rows[0]?.n).toBeGreaterThanOrEqual(2);
    // A cutoff an hour ahead, as after a step of PostgreSQL's clock: only the stranger counts.
    const stranger = await left();
    try {
      expect((await sessions.idleBefore(-3600)).count).toBe(1);
    } finally {
      await stranger.end();
    }
  });

  it('does not count a session busy in a query', async () => {
    const busy = new Client({ connectionString: roleUrl });
    await busy.connect();
    const sleeping = busy.query('SELECT pg_sleep(2)');
    await new Promise((settle) => setTimeout(settle, 300));
    try {
      expect((await sessions.idleBefore(0)).count).toBe(0);
    } finally {
      await sleeping;
      await busy.end();
    }
  });
});
