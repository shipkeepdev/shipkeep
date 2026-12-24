import { PassThrough } from 'node:stream';

import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { type OperatorCommand, runOperatorCommand } from '../../operator';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AppConfig } from '../../platform/config/app-config';
import {
  allowOperatorScope,
  OperatorScopeRefused,
  PrismaUnitOfWork,
} from '../../platform/prisma/prisma-unit-of-work';
import { AgentActions } from '../fleet/application/agent-actions';
import { SessionCommands } from '../identity/application/session-commands';
import { hashToken } from '../identity/infrastructure/identity-secrets';

import { OperatorReports } from './application/operator-reports';

/**
 * ADR 0037, sections 5 and 7: the operator's suspensions and reports, run as the command line runs
 * them, against PostgreSQL with the restricted runtime role, and seen through HTTP.
 */
describe('the operator suspends and reports, against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  /** The owner's connection: it reads past row security, to check what the commands wrote. */
  let admin: Client;
  const token = 'A'.repeat(43);
  const bearer = `Bearer ${token}`;
  let applicationPath: string;
  let nodeId: string;

  const run = async (command: OperatorCommand): Promise<string> => {
    const output = new PassThrough();
    await runOperatorCommand(fixture.app, command, undefined, output, new PassThrough());
    const written: unknown = output.read();
    return Buffer.isBuffer(written) ? written.toString() : '';
  };
  const rows = async <T extends object>(sql: string, values: unknown[] = []) =>
    (await admin.query<T & Record<string, unknown>>(sql, values)).rows;
  const audited = (organizationId: string | null, action: string) =>
    rows<{ actor_kind: string; metadata: Record<string, unknown> }>(
      `SELECT actor_kind, metadata FROM audit_events
       WHERE organization_id IS NOT DISTINCT FROM $1 AND action = $2 ORDER BY id`,
      [organizationId, action],
    );
  const project = (actor: 'owner' | 'admin', slug: string) =>
    fixture.post(`${fixture.root}/projects`, actor, { name: slug, slug });
  const signIn = (email: string, password: Secret) =>
    fixture
      .http()
      .post('/api/v1/auth/login')
      .set('Origin', new URL(fixture.app.get(AppConfig).get('API_PUBLIC_URL')).origin)
      .send({ email, password: password.expose() });

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    // An API token of the owner, for this organization: created as the API stores one.
    await fixture.prisma.apiToken.create({
      data: {
        id: uuidv7(),
        userId: fixture.actors.owner.id,
        name: 'CI',
        tokenHash: hashToken('api', new Secret(token)),
        scopes: [
          { permission: 'organization.read', organizationId: fixture.organizationId },
          { permission: 'project.create', organizationId: fixture.organizationId },
        ],
        securityVersion: 2,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'billing',
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    applicationPath = `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
    nodeId = uuidv7();
    await admin.query(
      `INSERT INTO nodes (id, organization_id, name, status, labels, facts, lease_epoch, created_at)
       VALUES ($1, $2, 'edge-1', 'ready', '{}', '{}', 1, now())`,
      [nodeId, fixture.organizationId],
    );
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('reads across organizations only in the command line process', async () => {
    const reports = fixture.app.get(OperatorReports);
    await expect(reports.usage()).rejects.toBeInstanceOf(OperatorScopeRefused);
    allowOperatorScope();
    const usage = await reports.usage();
    expect(usage.map((row) => row.slug).sort()).toEqual(['foreign', 'tenant']);
    // The operator's scope reads organizations, memberships and system events: nothing else, and
    // it writes nothing.
    const database = fixture.app.get(PrismaUnitOfWork);
    const seen = await database.runOperator(async () => ({
      projects: await database.client.project.count(),
      memberships: await database.client.membership.count(),
      events: await database.client.auditEvent.count({
        where: { organizationId: { not: null } },
      }),
      renamed: (await database.client.organization.updateMany({ data: { name: 'Taken over' } }))
        .count,
    }));
    expect(seen).toMatchObject({ projects: 0, events: 0, renamed: 0 });
    expect(seen.memberships).toBeGreaterThan(0);
  });

  it('suspends an organization: reads go on, every change is refused, and nothing runs anew', async () => {
    const deployed = await fixture.post(`${applicationPath}/deployments`, 'owner', {}).expect(201);
    const deploymentId = (deployed.body as { deployment: { id: string } }).deployment.id;

    expect(
      await run({ action: 'organization-suspend', id: fixture.organizationId, reason: 'terms' }),
    ).toBe(
      `Organization suspended: tenant (${fixture.organizationId}) (terms). Its queued deployments are cancelled; what runs keeps running.\n`,
    );
    expect(
      await rows('SELECT suspension_reason FROM organizations WHERE id = $1', [
        fixture.organizationId,
      ]),
    ).toEqual([{ suspension_reason: 'terms' }]);
    expect(await audited(fixture.organizationId, 'organization.suspended')).toEqual([
      { actor_kind: 'operator', metadata: { reason: 'terms', account: null } },
    ]);
    // Its queued deployment is cancelled, by the operator.
    expect(
      await rows('SELECT state, error FROM deployments WHERE id = $1', [deploymentId]),
    ).toEqual([{ state: 'cancelled', error: 'Cancelled: the organization is suspended.' }]);
    expect(
      (await audited(fixture.organizationId, 'deployment.cancelled')).map(
        (event) => event.actor_kind,
      ),
    ).toEqual(['operator']);

    // Reads go on, and the organization says why it is suspended.
    const read = await fixture.get(fixture.root).expect(200);
    expect(read.body).toMatchObject({ slug: 'tenant', suspensionReason: 'terms' });
    await fixture.get(fixture.project, 'admin').expect(200);
    await fixture.http().get(fixture.root).set('Authorization', bearer).expect(200);
    // Every change is refused, for a session and an API token alike.
    const refused = await project('owner', 'refused').expect(409);
    expect(refused.body).toMatchObject({
      code: 'organization_suspended',
      details: { reason: 'terms' },
    });
    await fixture
      .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
      .expect(409);
    await fixture.post(`${applicationPath}/deployments`, 'owner', {}).expect(409);
    await fixture
      .http()
      .post(`${fixture.root}/projects`)
      .set('Authorization', bearer)
      .send({ name: 'refused', slug: 'refused' })
      .expect(409);
    // Its agents get no new action.
    await expect(
      fixture.app.get(AgentActions).enqueue({
        organizationId: fixture.organizationId,
        nodeId,
        idempotencyKey: 'collect-facts',
        action: { case: 'collectFacts', value: { $typeName: 'shipkeep.agent.v1.CollectFacts' } },
        deadline: new Date(Date.now() + 60_000),
        actor: { kind: 'system' },
      }),
    ).rejects.toMatchObject({ code: 'organization_suspended' });
    // The other organization of the same owner goes on.
    await fixture
      .post(`/api/v1/organizations/${fixture.foreignId}/projects`, 'owner', {
        name: 'elsewhere',
        slug: 'elsewhere',
      })
      .expect(201);

    expect(await run({ action: 'organization-unsuspend', id: fixture.organizationId })).toBe(
      `Organization unsuspended: tenant (${fixture.organizationId}).\n`,
    );
    expect(await audited(fixture.organizationId, 'organization.unsuspended')).toEqual([
      { actor_kind: 'operator', metadata: { account: null, suspended: false } },
    ]);
    await project('owner', 'resumed').expect(201);
    expect((await fixture.get(fixture.root).expect(200)).body).toMatchObject({
      suspensionReason: null,
    });
  });

  it('suspends an account with the organizations it alone owns, and gives back the same session and token', async () => {
    const owner = fixture.actors.owner;
    // An organization the owner shares with another owner is not its alone.
    const shared = uuidv7();
    await admin.query('BEGIN');
    await admin.query(
      "INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, 'Shared', 'shared', now())",
      [shared],
    );
    for (const user of [owner.id, fixture.actors.admin.id])
      await admin.query(
        "INSERT INTO memberships (id, organization_id, user_id, org_role, updated_at) VALUES ($1, $2, $3, 'owner', now())",
        [uuidv7(), shared, user],
      );
    await admin.query('COMMIT');
    const session = await fixture.app.get(SessionCommands).login({
      email: owner.email,
      password: fixture.password,
      ip: '127.0.0.1',
      userAgent: 'test',
    });

    const said = await run({ action: 'account-suspend', email: owner.email, reason: 'abuse' });
    expect(said).toContain(`Account suspended: ${owner.email} (abuse).`);
    expect(said).toContain(`tenant (${fixture.organizationId})`);
    expect(said).toContain(`foreign (${fixture.foreignId})`);
    expect(said).not.toContain('shared');
    expect(
      await rows(
        'SELECT slug, suspension_reason, suspended_with_account FROM organizations ORDER BY slug',
      ),
    ).toEqual([
      { slug: 'foreign', suspension_reason: null, suspended_with_account: owner.id },
      { slug: 'shared', suspension_reason: null, suspended_with_account: null },
      { slug: 'tenant', suspension_reason: null, suspended_with_account: owner.id },
    ]);
    const before = await rows<{ security_version: number }>(
      'SELECT status, suspension_reason, security_version FROM users WHERE id = $1',
      [owner.id],
    );
    expect(before).toEqual([
      { status: 'suspended', suspension_reason: 'abuse', security_version: 2 },
    ]);
    // An account event, and one event in the log of each organization suspended with it.
    expect(await audited(null, 'identity.suspended')).toEqual([
      {
        actor_kind: 'operator',
        metadata: {
          reason: 'abuse',
          organizations: [fixture.organizationId, fixture.foreignId].sort(),
        },
      },
    ]);
    expect(await audited(fixture.foreignId, 'organization.suspended')).toEqual([
      { actor_kind: 'operator', metadata: { reason: 'abuse', account: owner.id } },
    ]);

    // Its session and its API token are refused.
    await expect(fixture.app.get(SessionCommands).authenticate(session.token)).rejects.toThrow(
      'Authentication failed.',
    );
    await fixture.http().get(fixture.root).set('Authorization', bearer).expect(401);
    // Sign-in says it is suspended, and why, after the right password only.
    const suspended = await signIn(owner.email, fixture.password).expect(403);
    expect(suspended.body).toMatchObject({
      code: 'account_suspended',
      details: { reason: 'abuse' },
    });
    // A wrong password learns nothing (the sign-in throttle answers a second HTTP attempt).
    await expect(
      fixture.app.get(SessionCommands).login({
        email: owner.email,
        password: new Secret('not the password at all'),
        ip: '127.0.0.1',
        userAgent: 'test',
      }),
    ).rejects.toThrow('Authentication failed.');
    // Its members read the organization it alone owns, and change nothing.
    expect((await fixture.get(fixture.root, 'admin').expect(200)).body).toMatchObject({
      suspensionReason: 'abuse',
    });
    expect((await project('admin', 'refused-too').expect(409)).body).toMatchObject({
      code: 'organization_suspended',
      details: { reason: 'abuse' },
    });
    // The organization shared with another owner goes on.
    await fixture
      .post(`/api/v1/organizations/${shared}/projects`, 'admin', { name: 'ok', slug: 'ok' })
      .expect(201);

    // `audit system` prints the account's event as JSON Lines.
    const system = (await run({ action: 'audit-system' }))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string; actorKind: string; targetId: string });
    expect(system).toContainEqual(
      expect.objectContaining({
        action: 'identity.suspended',
        actorKind: 'operator',
        targetId: owner.id,
      }),
    );
    expect(system.map((event) => event.action)).not.toContain('organization.suspended');

    expect(await run({ action: 'account-unsuspend', email: owner.email })).toContain(
      `Account unsuspended: ${owner.email}.`,
    );
    // The same session and the same token work again: the security version never moved.
    await expect(
      fixture.app.get(SessionCommands).authenticate(session.token),
    ).resolves.toBeDefined();
    await fixture.http().get(fixture.root).set('Authorization', bearer).expect(200);
    expect(
      await rows('SELECT status, suspension_reason, security_version FROM users WHERE id = $1', [
        owner.id,
      ]),
    ).toEqual([{ status: 'active', suspension_reason: null, security_version: 2 }]);
    expect(
      await rows(
        'SELECT suspended_with_account FROM organizations WHERE suspended_with_account IS NOT NULL',
      ),
    ).toEqual([]);
    await project('admin', 'after').expect(201);
    expect(await audited(null, 'identity.unsuspended')).toHaveLength(1);
  });

  it('changes nothing when the audit store fails', async () => {
    // A constraint that refuses this one event: the audit store fails as a full disk would.
    await admin.query(
      "ALTER TABLE audit_events ADD CONSTRAINT refuse_suspension CHECK (action <> 'organization.suspended') NOT VALID",
    );
    try {
      await expect(
        run({ action: 'organization-suspend', id: fixture.organizationId, reason: 'legal' }),
      ).rejects.toThrow();
      await expect(
        run({ action: 'account-suspend', email: fixture.actors.owner.email, reason: 'legal' }),
      ).rejects.toThrow();
    } finally {
      await admin.query('ALTER TABLE audit_events DROP CONSTRAINT refuse_suspension');
    }
    expect(
      await rows(
        'SELECT slug FROM organizations WHERE suspension_reason IS NOT NULL OR suspended_with_account IS NOT NULL',
      ),
    ).toEqual([]);
    expect(await rows('SELECT status FROM users WHERE id = $1', [fixture.actors.owner.id])).toEqual(
      [{ status: 'active' }],
    );
  });

  it('refuses an unknown account or organization, and changes nothing', async () => {
    const count = () =>
      rows('SELECT count(*)::int AS n FROM audit_events WHERE actor_kind = $1', ['operator']);
    const before = await count();
    await expect(
      run({ action: 'account-suspend', email: 'nobody@example.com', reason: 'abuse' }),
    ).rejects.toMatchObject({ code: 'Account_not_found' });
    await expect(
      run({ action: 'organization-suspend', id: uuidv7(), reason: 'abuse' }),
    ).rejects.toMatchObject({ code: 'Organization_not_found' });
    await expect(
      run({ action: 'organization-unsuspend', id: fixture.organizationId }),
    ).rejects.toMatchObject({ code: 'organization_not_suspended' });
    expect(await count()).toEqual(before);
  });

  it('prints the system audit in time order, whatever order the ids were drawn in', async () => {
    // A command that waited for a lock records an earlier event under a later id.
    const drawnFirst = uuidv7();
    const drawnSecond = uuidv7();
    for (const [id, at] of [
      [drawnFirst, '2030-01-01T10:00:00.000Z'],
      [drawnSecond, '2030-01-01T09:00:00.000Z'],
    ])
      await admin.query(
        `INSERT INTO audit_events (id, organization_id, actor_kind, action, target_type, target_id, metadata, created_at)
         VALUES ($1::uuid, NULL, 'system', 'fixture.ordered', 'fixture', $1::text, '{}', $2)`,
        [id, at],
      );
    const printed = (
      await run({ action: 'audit-system', since: new Date('2030-01-01T09:00:00.000Z') })
    )
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { id: string }).id);
    expect(printed).toEqual([drawnSecond, drawnFirst]);
  });

  it('reports the usage of each organization, the heaviest first', async () => {
    let report = (await run({ action: 'usage-report', top: 2 })).trim().split('\n');
    expect(report[0]).toBe(
      'id\tslug\tsuspended\tservers\tregistry_bytes\tlog_bytes_today\tdeployments_24h\tquotas',
    );
    expect(report).toHaveLength(3);
    // The organization with a server and a deployment today comes first. Its images were never
    // measured, it sent no log today, and nothing limits it on this installation.
    expect(report[1]).toBe(`${fixture.organizationId}\ttenant\t-\t1\t-\t0\t1\t-`);

    // What the quotas stored (#621): read as they are, never measured for the report. The clock
    // stops at this instant for the stored day and the report, so that midnight UTC cannot fall
    // between them; only Date is faked, and the database keeps its own time.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    try {
      const today = new Date().toISOString().slice(0, 10);
      await admin.query(
        `INSERT INTO organization_usage (organization_id, registry_bytes, registry_measured_at, log_day, log_bytes, updated_at)
       VALUES ($1, 4096, now(), $3, 2048, now()), ($2, 8192, now(), '2000-01-01', 999, now())`,
        [fixture.organizationId, fixture.foreignId, today],
      );
      await admin.query(
        'INSERT INTO organization_quotas (organization_id, servers, registry_bytes, updated_at) VALUES ($1, 5, 1073741824, now())',
        [fixture.foreignId],
      );
      report = (await run({ action: 'usage-report' })).trim().split('\n');
      // The heaviest images first; a log count of another day is none today; its own limits marked.
      expect(report.slice(1, 3)).toEqual([
        `${fixture.foreignId}\tforeign\t-\t0\t8192\t0\t0\tservers=5*,registry=1073741824*`,
        `${fixture.organizationId}\ttenant\t-\t1\t4096\t2048\t1\t-`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports how far each organization went, from its audit log alone (#975)', async () => {
    const id = fixture.foreignId;
    const at = (minute: number) => new Date(Date.UTC(2031, 0, 1, 10, minute));
    const [{ created_at: createdAt } = { created_at: new Date() }] = await rows<{
      created_at: Date;
    }>('SELECT created_at FROM organizations WHERE id = $1', [id]);
    const created = (time: Date) =>
      admin.query('UPDATE organizations SET created_at = $2 WHERE id = $1', [id, time]);
    await created(at(0));
    try {
      const events: [number, string, object][] = [
        [3, 'fleet.join_token.issued', {}],
        [2, 'fleet.server_pairing.opened', {}],
        [34, 'fleet.node.ready', { from: 'enrolling' }],
        // A second server changes nothing: only the first of each step counts.
        [50, 'fleet.node.ready', { from: 'enrolling' }],
        [35, 'application.created', {}],
        [36, 'deployment.queued', {}],
        [37, 'deployment.advanced', { from: 'scheduling', to: 'starting' }],
        [38, 'deployment.failed', { from: 'starting' }],
        [39, 'deployment.queued', {}],
        [42, 'deployment.advanced', { from: 'draining', to: 'succeeded' }],
        [45, 'deployment.advanced', { from: 'draining', to: 'succeeded' }],
        [48, 'deployment.failed', { from: 'starting' }],
      ];
      for (const [minute, action, metadata] of events)
        await admin.query(
          `INSERT INTO audit_events
             (id, organization_id, actor_kind, action, target_type, target_id, metadata, created_at)
           VALUES ($1, $2, 'system', $3, 'test', 'x', $4, $5)`,
          [uuidv7(), id, action, JSON.stringify(metadata), at(minute)],
        );
      const lines = (await run({ action: 'journey-report' })).trim().split('\n');
      // The newest first; the organizations of the other tests come after, each on its line.
      expect(lines[1]).toBe(`${id}\tforeign\t2031-01-01T10:00:00.000Z\t2\t34\t35\t36\t42\t1`);
      expect(lines.length).toBeGreaterThan(2);
      const since = (await run({ action: 'journey-report', since: at(0) })).trim().split('\n');
      expect(since).toEqual(lines.slice(0, 2));
      expect(await run({ action: 'journey-report', since: at(1) })).toBe(`${lines[0] ?? ''}\n`);
    } finally {
      await admin.query("DELETE FROM audit_events WHERE target_type = 'test'");
      await created(createdAt);
    }
  });

  it('lets the owners of a suspended organization export it and ask for its deletion (ADR 0037)', async () => {
    const root = `/api/v1/organizations/${fixture.foreignId}`;
    await run({ action: 'organization-suspend', id: fixture.foreignId, reason: 'request' });
    try {
      await admin.query('DELETE FROM identity_throttles');
      // A confirmation for any other action is refused, before its target is even looked up.
      expect(
        (
          await fixture
            .post(`${root}/confirmations`, 'owner', {
              action: 'node.remove',
              target: uuidv7(),
              name: 'edge-1',
            })
            .expect(409)
        ).body,
      ).toMatchObject({ code: 'organization_suspended' });
      // Its export and the confirmation of its deletion are not.
      await fixture
        .post(`${root}/export`, 'owner', { password: fixture.password.expose() })
        .expect(200);
      const token = (
        (
          await fixture
            .post(`${root}/confirmations`, 'owner', {
              action: 'organization.delete',
              target: fixture.foreignId,
              name: 'foreign',
            })
            .expect(201)
        ).body as { token: string }
      ).token;
      await admin.query('DELETE FROM identity_throttles');
      await fixture
        .post(`${root}/delete`, 'owner', {
          password: fixture.password.expose(),
          confirmation: token,
        })
        .expect(202);
      await admin.query('DELETE FROM identity_throttles');
      await fixture
        .post(`${root}/deletion/cancel`, 'owner', { password: fixture.password.expose() })
        .expect(204);
    } finally {
      await run({ action: 'organization-unsuspend', id: fixture.foreignId });
    }
  });

  it('holds an account suspended beside another being deleted', async () => {
    // Both statuses pass the database's checks, whichever migration wrote them last.
    const [suspended, deleting] = [fixture.actors.member.id, fixture.actors.outsider.id];
    try {
      await admin.query(
        "UPDATE users SET status = 'suspended', suspension_reason = 'abuse', suspended_at = now() WHERE id = $1",
        [suspended],
      );
      await admin.query(
        `UPDATE users SET status = 'deleting', deletion_requested_at = now(),
           purge_at = now() + interval '7 days' WHERE id = $1`,
        [deleting],
      );
      expect(
        await rows('SELECT status FROM users WHERE id = ANY($1::uuid[]) ORDER BY status', [
          [suspended, deleting],
        ]),
      ).toEqual([{ status: 'deleting' }, { status: 'suspended' }]);
      // A deleting account is not suspended on top: its purge takes it anyway.
      await expect(
        run({ action: 'account-suspend', email: fixture.actors.outsider.email, reason: 'abuse' }),
      ).rejects.toMatchObject({ code: 'account_deleting' });
    } finally {
      await admin.query(
        `UPDATE users SET status = 'active', suspension_reason = NULL, suspended_at = NULL,
           deletion_requested_at = NULL, purge_at = NULL WHERE id = ANY($1::uuid[])`,
        [[suspended, deleting]],
      );
    }
  });
});
