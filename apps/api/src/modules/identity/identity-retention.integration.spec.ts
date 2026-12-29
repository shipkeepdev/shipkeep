import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { JobQueue } from '../../platform/jobs/job-queue';
import { integrationApp } from '../../testing/integration-app';

import { IdentityRetention } from './application/identity-retention';
import {
  IDENTITY_RETENTION_QUEUE,
  IdentityRetentionWorker,
} from './infrastructure/identity-retention-worker';

/** As the control plane runs: with the rights of the runtime role, and nothing more. */
describe('identity retention against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof integrationApp>>;
  let admin: Client;
  const now = new Date('2027-03-01T03:17:00.000Z');
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 3600 * 1000);
  let sequence = 0;
  const hash = () => String(++sequence).padStart(64, '0');

  beforeAll(async () => {
    fixture = await integrationApp([], { restrictedDatabase: true });
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM users');
  });

  const account = async (status: 'active' | 'pending', createdAt: Date) => {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO users (id, email, password_hash, status, email_verified_at, created_at, updated_at)
       VALUES ($1, $2, 'test-only-hash', $3, $4, $5, $5)`,
      [id, `${id}@example.com`, status, status === 'active' ? createdAt : null, createdAt],
    );
    return id;
  };
  const session = async (
    userId: string,
    times: { createdAt: Date; lastSeenAt?: Date; revokedAt?: Date },
  ) => {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO user_sessions (id, user_id, token_hash, csrf_hash, security_version, created_at,
         updated_at, last_seen_at, expires_at, revoked_at, ip, user_agent)
       VALUES ($1, $2, $3, $3, 0, $4, $4, $5, $6, $7, '192.0.2.1', 'test')`,
      [
        id,
        userId,
        hash(),
        times.createdAt,
        times.lastSeenAt ?? times.createdAt,
        new Date(times.createdAt.getTime() + 7 * 24 * 3600 * 1000),
        times.revokedAt ?? null,
      ],
    );
    return id;
  };
  const link = async (userId: string, createdAt: Date, usedAt: Date | null = null) => {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO identity_tokens (id, user_id, purpose, token_hash, security_version, expires_at,
         used_at, created_at, updated_at)
       VALUES ($1, $2, 'verify', $3, 0, $4, $5, $6, $6)`,
      [id, userId, hash(), new Date(createdAt.getTime() + 24 * 3600 * 1000), usedAt, createdAt],
    );
    return id;
  };
  const ids = async (table: 'users' | 'user_sessions' | 'identity_tokens') =>
    (await admin.query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).rows.map(
      (row) => row.id,
    );
  const run = () => fixture.app.get(IdentityRetention).run(now);

  it('deletes the sessions that ended more than 90 days ago, however they ended', async () => {
    const person = await account('active', ago(400));
    await session(person, { createdAt: ago(99) }); // expired 92 days ago
    await session(person, { createdAt: ago(95), revokedAt: ago(94) });
    await session(person, { createdAt: ago(92) }); // idle since 91.5 days, expired 85 days ago
    const kept = [
      await session(person, { createdAt: ago(92), lastSeenAt: ago(89) }),
      await session(person, { createdAt: ago(90), revokedAt: ago(89) }),
      await session(person, { createdAt: ago(1) }),
    ];
    expect(await run()).toEqual({ sessions: 3, links: 0, accounts: 0, failed: 0 });
    expect(await ids('user_sessions')).toEqual(kept.sort());
    expect(await ids('users')).toEqual([person]);
  });

  it('deletes the links that expired more than 30 days ago, used or not', async () => {
    const person = await account('active', ago(400));
    await link(person, ago(32));
    await link(person, ago(200), ago(199.9));
    const kept = await link(person, ago(30.5));
    expect(await run()).toMatchObject({ links: 2 });
    expect(await ids('identity_tokens')).toEqual([kept]);
  });

  it('deletes a sign-up nobody confirmed for 30 days, with what it had accepted', async () => {
    const forgotten = await account('pending', ago(31));
    await link(forgotten, ago(31));
    await admin.query(
      `INSERT INTO legal_acceptances (id, user_id, document, version, accepted_at)
       VALUES ($1, $2, 'terms', '1.0', $3)`,
      [uuidv7(), forgotten, ago(31)],
    );
    const recent = await account('pending', ago(29));
    const confirmed = await account('active', ago(400));
    // Old, but its owner asked for another link an hour ago: it can still be confirmed.
    const asking = await account('pending', ago(60));
    await link(asking, ago(1 / 24));

    expect(await run()).toEqual({ sessions: 0, links: 0, accounts: 1, failed: 0 });
    expect(await ids('users')).toEqual([recent, confirmed, asking].sort());
    expect(
      (await admin.query('SELECT 1 FROM legal_acceptances WHERE user_id = $1', [forgotten]))
        .rowCount,
    ).toBe(0);
    const events = await admin.query(
      `SELECT organization_id, actor_kind, actor_id, ip, target_id FROM audit_events
       WHERE action = 'identity.sign_up_expired'`,
    );
    expect(events.rows).toEqual([
      {
        organization_id: null,
        actor_kind: 'system',
        actor_id: null,
        ip: null,
        target_id: forgotten,
      },
    ]);
  });

  it('runs from its queue, every day', async () => {
    await account('pending', new Date(Date.now() - 31 * 24 * 3600 * 1000));
    await fixture.app.get(IdentityRetentionWorker).start();
    const schedules = await admin.query<{ cron: string }>(
      'SELECT cron FROM shipkeep_jobs.schedule WHERE name = $1',
      [IDENTITY_RETENTION_QUEUE],
    );
    expect(schedules.rows).toEqual([{ cron: '17 3 * * *' }]);

    // What the schedule sends, now.
    await fixture.app.get(JobQueue).send(IDENTITY_RETENTION_QUEUE, {});
    const deadline = Date.now() + 20_000;
    while ((await ids('users')).length > 0 && Date.now() < deadline)
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    expect(await ids('users')).toEqual([]);
  });
});
