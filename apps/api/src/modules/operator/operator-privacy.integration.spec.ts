import { PassThrough } from 'node:stream';

import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { type OperatorCommand, runOperatorCommand } from '../../operator';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { OBSERVABILITY_ERASER, type ObservabilityEraser } from '../observability/application/ports';
import { PurgeRunner } from '../privacy/application/purge-runner';
import { REGISTRY_STORAGE, type RegistryStorage } from '../registries/application/ports';

const emptyRegistry: RegistryStorage = {
  repositories: () => Promise.resolve([]),
  tags: () => Promise.resolve([]),
  deleteTag: () => Promise.resolve(false),
  manifest: () => Promise.resolve(undefined),
  keepTag: () => Promise.resolve('gone'),
};
const eraser: ObservabilityEraser = {
  deleteMetrics: () => Promise.resolve('deleted'),
  deleteLogs: () => Promise.resolve('deleted'),
};
const GIB = 1024 ** 3;

/**
 * ADR 0037, sections 5 and 8: the operator exports, deletes and limits accounts and organizations,
 * and records the backups a purge waits for, as the command line runs them, against PostgreSQL
 * with the restricted runtime role.
 */
describe('the operator exports, deletes and limits, against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  /** The owner's connection: it reads past row security, to check what the commands wrote. */
  let admin: Client;

  const run = async (command: OperatorCommand): Promise<string> => {
    const output = new PassThrough();
    await runOperatorCommand(fixture.app, command, undefined, output, new PassThrough());
    const written: unknown = output.read();
    return Buffer.isBuffer(written) ? written.toString() : '';
  };
  /** Records a backup's start, as backup.sh does: the run's id, from what the command said. */
  const backup = async (): Promise<string> => {
    const said = await run({ action: 'backup-started' });
    const id = /^Backup run ([0-9a-f-]{36}) started at \S+Z\.\n$/.exec(said)?.at(1);
    if (!id) throw new Error(`unexpected answer: ${said}`);
    return id;
  };
  const rows = async <T extends object>(sql: string, values: unknown[] = []) =>
    (await admin.query<T & Record<string, unknown>>(sql, values)).rows;
  const audited = (organizationId: string | null, action: string) =>
    rows<{ actor_kind: string; target_id: string; metadata: Record<string, unknown> }>(
      `SELECT actor_kind, target_id, metadata FROM audit_events
       WHERE organization_id IS NOT DISTINCT FROM $1 AND action = $2 ORDER BY id`,
      [organizationId, action],
    );
  const byOperator = async () =>
    (
      await rows<{ n: number }>(
        'SELECT count(*)::int AS n FROM audit_events WHERE actor_kind = $1',
        ['operator'],
      )
    )[0]?.n;
  /** Makes the audit store refuse one action, as a full disk would, for the time of `work`. */
  const refusingAudit = async (action: string, work: () => Promise<void>) => {
    await admin.query(
      `ALTER TABLE audit_events ADD CONSTRAINT refuse_one CHECK (action <> '${action}') NOT VALID`,
    );
    try {
      await work();
    } finally {
      await admin.query('ALTER TABLE audit_events DROP CONSTRAINT refuse_one');
    }
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: REGISTRY_STORAGE, value: emptyRegistry },
      { token: OBSERVABILITY_ERASER, value: eraser },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  it('exports an account and an organization, each audited as the operator’s', async () => {
    const member = fixture.actors.member;
    const document = JSON.parse(await run({ action: 'account-export', email: member.email })) as {
      format: string;
      account: { id: string; email: string };
      memberships: { organizationId: string }[];
      sessions: unknown[];
    };
    expect(document).toMatchObject({
      format: 'shipkeep.account-export',
      account: { id: member.id, email: member.email },
      memberships: [{ organizationId: fixture.organizationId }],
    });
    expect(document.sessions).toHaveLength(1);
    expect(await audited(null, 'identity.exported')).toEqual([
      { actor_kind: 'operator', target_id: member.id, metadata: {} },
    ]);

    const records = (await run({ action: 'organization-export', id: fixture.organizationId }))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; organizationId?: string });
    expect(records[0]).toMatchObject({
      type: 'export',
      format: 'shipkeep.organization-export',
      organizationId: fixture.organizationId,
    });
    expect(records.map((record) => record.type)).toEqual(
      expect.arrayContaining(['organization', 'member', 'project', 'environment']),
    );
    // The operator answers a request: no hour to wait between two exports.
    await run({ action: 'organization-export', id: fixture.organizationId });
    expect(await audited(fixture.organizationId, 'organization.exported')).toEqual([
      { actor_kind: 'operator', target_id: fixture.organizationId, metadata: {} },
      { actor_kind: 'operator', target_id: fixture.organizationId, metadata: {} },
    ]);
  });

  it('sets an account’s limit and an organization’s quota, which the checks then read', async () => {
    const owner = fixture.actors.owner;
    expect(
      await run({ action: 'account-limit', email: owner.email.toUpperCase(), organizations: 1 }),
    ).toBe(`Organizations ${owner.email} may own: 1, its own (before: the installation's).\n`);
    // It owns two: it keeps them, and may create none more.
    expect(
      (await fixture.get('/api/v1/account/organization-allowance').expect(200)).body,
    ).toMatchObject({ owned: 2, limit: 1, remaining: 0 });
    expect(
      await run({ action: 'account-limit', email: owner.email, organizations: 'default' }),
    ).toBe(`Organizations ${owner.email} may own: unlimited, the installation's (before: 1).\n`);
    expect(await audited(null, 'identity.organization_limit_changed')).toEqual([
      { actor_kind: 'operator', target_id: owner.id, metadata: { override: 1, previous: null } },
      { actor_kind: 'operator', target_id: owner.id, metadata: { override: null, previous: 1 } },
    ]);

    const organizationId = fixture.organizationId;
    expect(
      await run({
        action: 'organization-quota',
        id: organizationId,
        quota: 'registry',
        value: 5 * GIB,
      }),
    ).toBe(
      `Quota registry of tenant (${organizationId}): ${String(5 * GIB)}, its own (before: the installation's).\n`,
    );
    await run({ action: 'organization-quota', id: organizationId, quota: 'servers', value: 0 });
    const usage = (await fixture.get(`${fixture.root}/usage`).expect(200)).body as {
      quotas: { quota: string; limit: number | null }[];
    };
    expect(usage.quotas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quota: 'registry', limit: 5 * GIB }),
        expect.objectContaining({ quota: 'servers', limit: 0 }),
      ]),
    );
    // No new server: a join token is refused at the quota.
    expect(
      (
        await fixture
          .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
          .expect(409)
      ).body,
    ).toMatchObject({ code: 'quota_exceeded', details: { quota: 'servers', limit: 0 } });
    expect(
      await run({
        action: 'organization-quota',
        id: organizationId,
        quota: 'servers',
        value: 'default',
      }),
    ).toBe(
      `Quota servers of tenant (${organizationId}): unlimited, the installation's (before: 0).\n`,
    );
    expect(await audited(organizationId, 'organization.quota_changed')).toEqual([
      {
        actor_kind: 'operator',
        target_id: organizationId,
        metadata: { quota: 'registry', override: 5 * GIB, previous: null },
      },
      {
        actor_kind: 'operator',
        target_id: organizationId,
        metadata: { quota: 'servers', override: 0, previous: null },
      },
      {
        actor_kind: 'operator',
        target_id: organizationId,
        metadata: { quota: 'servers', override: null, previous: 0 },
      },
    ]);
  });

  it('refuses an unknown account or organization, and changes nothing', async () => {
    const before = await byOperator();
    const nobody = 'nobody@example.com';
    for (const command of [
      { action: 'account-export', email: nobody },
      { action: 'account-delete', email: nobody, immediately: false },
      { action: 'account-limit', email: nobody, organizations: 2 },
    ] as const)
      await expect(run(command), command.action).rejects.toMatchObject({
        code: 'Account_not_found',
      });
    const unknown = uuidv7();
    for (const command of [
      { action: 'organization-export', id: unknown },
      { action: 'organization-delete', id: unknown, confirm: 'tenant', immediately: true },
      { action: 'organization-quota', id: unknown, quota: 'logs', value: GIB },
    ] as const)
      await expect(run(command), command.action).rejects.toMatchObject({
        code: 'Organization_not_found',
      });
    expect(await byOperator()).toEqual(before);
  });

  it('changes nothing, and writes nothing, when the audit store fails', async () => {
    await refusingAudit('organization.quota_changed', async () => {
      await expect(
        run({
          action: 'organization-quota',
          id: fixture.organizationId,
          quota: 'logs',
          value: GIB,
        }),
      ).rejects.toThrow();
    });
    expect(
      await rows('SELECT log_bytes_per_day FROM organization_quotas WHERE organization_id = $1', [
        fixture.organizationId,
      ]),
    ).toEqual([{ log_bytes_per_day: null }]);
    await refusingAudit('identity.organization_limit_changed', async () => {
      await expect(
        run({ action: 'account-limit', email: fixture.actors.admin.email, organizations: 0 }),
      ).rejects.toThrow();
    });
    expect(
      await rows('SELECT count(*)::int AS n FROM account_limits WHERE user_id = $1', [
        fixture.actors.admin.id,
      ]),
    ).toEqual([{ n: 0 }]);
    const output = new PassThrough();
    await refusingAudit('identity.exported', async () => {
      await expect(
        runOperatorCommand(
          fixture.app,
          { action: 'account-export', email: fixture.actors.admin.email },
          undefined,
          output,
          new PassThrough(),
        ),
      ).rejects.toThrow();
    });
    expect(output.read()).toBeNull();
  });

  it('deletes an account, refused while it alone owns an organization, and purges it at the next backup with --now', async () => {
    const purges = fixture.app.get(PurgeRunner);
    // A backup this installation already has: a purge now waits for one taken after its request.
    const first = await backup();
    expect(await run({ action: 'backup-succeeded', run: first })).toMatch(
      new RegExp(`^Backup run ${first} succeeded; it started at \\S+Z\\.\\n$`),
    );

    const owner = fixture.actors.owner;
    await expect(
      run({ action: 'account-delete', email: owner.email, immediately: true }),
    ).rejects.toMatchObject({ code: 'account_sole_owner' });
    expect(await rows('SELECT status FROM users WHERE id = $1', [owner.id])).toEqual([
      { status: 'active' },
    ]);

    // Another account, which owns nothing.
    const outsider = fixture.actors.outsider;
    expect(await run({ action: 'account-delete', email: outsider.email, immediately: true })).toBe(
      `Account deletion requested: ${outsider.email}. Its sessions, API tokens and links have ended. ` +
        'Its purge is due now: it runs within the hour after the next backup that succeeds, or within the hour on an installation where no backup ever succeeded.\n',
    );
    const deleting = (
      await rows<{ purge_at: Date; deletion_requested_at: Date }>(
        'SELECT status, purge_at, deletion_requested_at FROM users WHERE id = $1',
        [outsider.id],
      )
    ).at(0);
    expect(deleting).toMatchObject({ status: 'deleting' });
    expect(deleting?.purge_at).toEqual(deleting?.deletion_requested_at);
    expect(
      await rows(
        'SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
        [outsider.id],
      ),
    ).toEqual([{ n: 0 }]);
    expect(await audited(null, 'identity.deletion_requested')).toEqual([
      {
        actor_kind: 'operator',
        target_id: outsider.id,
        metadata: { purgeAt: deleting?.purge_at.toISOString() },
      },
    ]);
    // A second request finds it deleting already.
    await expect(
      run({ action: 'account-delete', email: outsider.email, immediately: true }),
    ).rejects.toMatchObject({ code: 'account_not_active' });

    // Due, it waits for a backup that began after the request, and succeeded.
    expect(await purges.run()).toMatchObject({ purged: 0, waiting: 1 });
    const after = await backup();
    expect(await purges.run()).toMatchObject({ purged: 0, waiting: 1 });
    await run({ action: 'backup-succeeded', run: after });
    expect(await purges.run()).toMatchObject({ purged: 1 });
    expect(await rows('SELECT id FROM users WHERE id = $1', [outsider.id])).toEqual([]);

    // Each run is an event of no organization, by the operator; a run marks its success once.
    await expect(run({ action: 'backup-succeeded', run: after })).rejects.toMatchObject({
      code: 'backup_run_unknown',
    });
    for (const action of ['backup.started', 'backup.succeeded'])
      expect((await audited(null, action)).map((event) => event.actor_kind)).toEqual([
        'operator',
        'operator',
      ]);
  });

  it('deletes an organization with its servers once its slug is typed again, in one transaction', async () => {
    const organizationId = fixture.foreignId;
    const nodeId = uuidv7();
    await admin.query(
      `INSERT INTO nodes (id, organization_id, name, status, labels, facts, lease_epoch, created_at)
       VALUES ($1, $2, 'edge-1', 'ready', '{}', '{}', 1, now())`,
      [nodeId, organizationId],
    );
    await admin.query(
      "INSERT INTO node_certificates (id, organization_id, node_id, serial, not_before, not_after) VALUES ($1, $2, $3, 'serial-edge-1', now(), now() + interval '1 day')",
      [uuidv7(), organizationId, nodeId],
    );
    const unchanged = async () => {
      expect(await rows('SELECT status FROM nodes WHERE id = $1', [nodeId])).toEqual([
        { status: 'ready' },
      ]);
      expect(
        await rows('SELECT purge_at FROM organizations WHERE id = $1', [organizationId]),
      ).toEqual([{ purge_at: null }]);
      expect(await audited(organizationId, 'fleet.node.removed')).toEqual([]);
    };

    // Another organization's slug: refused before anything changes.
    await expect(
      run({
        action: 'organization-delete',
        id: organizationId,
        confirm: 'tenant',
        immediately: false,
      }),
    ).rejects.toMatchObject({ code: 'confirmation_mismatch' });
    await unchanged();
    // A deletion that cannot be audited removes no server either.
    await refusingAudit('organization.deletion_requested', async () => {
      await expect(
        run({
          action: 'organization-delete',
          id: organizationId,
          confirm: 'foreign',
          immediately: true,
        }),
      ).rejects.toThrow();
    });
    await unchanged();

    expect(
      await run({
        action: 'organization-delete',
        id: organizationId,
        confirm: 'foreign',
        immediately: true,
      }),
    ).toBe(
      `Organization deletion requested: foreign (${organizationId}). Its queued deployments are cancelled, and only its owners can still read it. ` +
        `Servers removed: edge-1 (${nodeId}); their applications keep running there. ` +
        'Its purge is due now: it runs within the hour after the next backup that succeeds, or within the hour on an installation where no backup ever succeeded.\n',
    );
    expect(await rows('SELECT status FROM nodes WHERE id = $1', [nodeId])).toEqual([
      { status: 'removed' },
    ]);
    expect(
      await rows(
        'SELECT revoked_at IS NOT NULL AS revoked FROM node_certificates WHERE node_id = $1',
        [nodeId],
      ),
    ).toEqual([{ revoked: true }]);
    expect(await audited(organizationId, 'fleet.node.removed')).toEqual([
      {
        actor_kind: 'operator',
        target_id: nodeId,
        metadata: { name: 'edge-1', confirmationId: null, volumes: [] },
      },
    ]);
    const [requested] = await audited(organizationId, 'organization.deletion_requested');
    expect(requested).toMatchObject({ actor_kind: 'operator', target_id: organizationId });
    // Asked again, it is being deleted already.
    await expect(
      run({
        action: 'organization-delete',
        id: organizationId,
        confirm: 'foreign',
        immediately: true,
      }),
    ).rejects.toMatchObject({ code: 'organization_deleting' });

    // Its purge waits for a backup taken after the request, touching nothing until then, then runs.
    const purges = fixture.app.get(PurgeRunner);
    expect((await purges.run()).organizations).toEqual({ purged: 0, waiting: 0, failed: 0 });
    await run({ action: 'backup-succeeded', run: await backup() });
    expect((await purges.run()).organizations.purged).toBe(1);
    expect(await rows('SELECT id FROM organizations WHERE id = $1', [organizationId])).toEqual([]);
    // The other organization goes on.
    await fixture.get(fixture.root).expect(200);
  });
});
