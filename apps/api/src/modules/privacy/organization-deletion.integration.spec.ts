import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { agentCsr, enrollTestNode } from '../../testing/enroll-test-node';
import { auditLog } from '../../testing/audit-log';
import {
  backupRow,
  backupScheduleRow,
  databaseAllocationRow,
  databaseRow,
  insertRow,
  restoreRow,
  restoreTestRow,
} from '../../testing/database-rows';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { ConfirmationCommands } from '../confirmations/application/confirmation-commands';
import { EnrollNode } from '../fleet/application/enroll-node';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { ApiTokenCommands } from '../identity/application/api-token-commands';
import { OBSERVABILITY_ERASER, type ObservabilityEraser } from '../observability/application/ports';
import {
  type KeptTag,
  REGISTRY_STORAGE,
  type RegistryStorage,
} from '../registries/application/ports';

import { AccountDeletion } from './application/account-deletion';
import { OrganizationDeletion } from './application/organization-deletion';
import { PurgeRunner } from './application/purge-runner';
import { PurgeWorker } from './infrastructure/purge-worker';

/** The installation's registry, as the purge reads and prunes it. */
class FakeRegistry implements RegistryStorage {
  readonly repositoriesHeld = new Map<string, Set<string>>();
  readonly deleted: string[] = [];
  repositories(last: string | undefined, limit: number): Promise<string[]> {
    const names = [...this.repositoriesHeld.keys()].sort();
    return Promise.resolve(
      names.filter((name) => last === undefined || name > last).slice(0, limit),
    );
  }
  tags(repository: string): Promise<string[]> {
    return Promise.resolve([...(this.repositoriesHeld.get(repository) ?? [])].sort());
  }
  deleteTag(repository: string, tag: string): Promise<boolean> {
    const tags = this.repositoriesHeld.get(repository);
    if (!tags?.delete(tag)) return Promise.resolve(false);
    this.deleted.push(`${repository}:${tag}`);
    return Promise.resolve(true);
  }
  manifest(): Promise<unknown> {
    return Promise.resolve(undefined);
  }
  keepTag(): Promise<KeptTag> {
    return Promise.resolve('gone');
  }
}

/** VictoriaMetrics and VictoriaLogs, as the purge erases from them. */
class FakeEraser implements ObservabilityEraser {
  metricsFailures = 0;
  logsRunning = 0;
  readonly calls: string[] = [];
  deleteMetrics(organizationId: string): Promise<'deleted'> {
    this.calls.push(`metrics:${organizationId}`);
    if (this.metricsFailures > 0) {
      this.metricsFailures--;
      return Promise.reject(new Error('VictoriaMetrics is down'));
    }
    return Promise.resolve('deleted');
  }
  deleteLogs(organizationId: string): Promise<'deleted' | 'running'> {
    this.calls.push(`logs:${organizationId}`);
    if (this.logsRunning > 0) {
      this.logsRunning--;
      return Promise.resolve('running');
    }
    return Promise.resolve('deleted');
  }
}

/**
 * Deleting an organization (ADR 0037, section 8, #255) against PostgreSQL, through the restricted
 * runtime login: the request and its refusals, what changes at once, the cancellation, and the
 * purge, its steps outside PostgreSQL first.
 */
describe('organization deletion against PostgreSQL', () => {
  const registry = new FakeRegistry();
  const eraser = new FakeEraser();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const DAY = 24 * 3600 * 1000;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: REGISTRY_STORAGE, value: registry },
      { token: OBSERVABILITY_ERASER, value: eraser },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_throttles');
  });

  const confirm = (slug = 'tenant', actor: 'owner' | 'admin' = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'organization.delete',
      target: fixture.organizationId,
      name: slug,
    });
  /** Asks for the deletion with a fresh confirmation; answers the response, checked for `status`. */
  const remove = async (status: number, password = fixture.password.expose()) => {
    const token = ((await confirm().expect(201)).body as { token: string }).token;
    await admin.query('DELETE FROM identity_throttles');
    return fixture
      .post(`${fixture.root}/delete`, 'owner', { password, confirmation: token })
      .expect(status);
  };
  const state = async () =>
    (
      await admin.query<{ purge_at: Date | null; deletion_requested_at: Date | null }>(
        'SELECT purge_at, deletion_requested_at FROM organizations WHERE id = $1',
        [fixture.organizationId],
      )
    ).rows.at(0);
  const application = async (name: string, deployment: 'queued' | 'building') => {
    const applicationId = uuidv7();
    const releaseId = uuidv7();
    const deploymentId = uuidv7();
    const sha = 'b'.repeat(64);
    await admin.query(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source,
         config, config_sha, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'image', '{}', $6, now(), now())`,
      [applicationId, fixture.organizationId, fixture.projectId, fixture.environmentId, name, sha],
    );
    await admin.query(
      `INSERT INTO releases (id, organization_id, application_id, number, image, config,
         config_sha, created_at)
       VALUES ($1, $2, $3, 1, 'example.com/app:1', '{}', $4, now())`,
      [releaseId, fixture.organizationId, applicationId, sha],
    );
    await admin.query(
      `INSERT INTO deployments (id, organization_id, application_id, release_id, state, plan_build,
         plan_release, trigger, started_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, false, true, 'manual', now(), now())`,
      [deploymentId, fixture.organizationId, applicationId, releaseId, deployment],
    );
    registry.repositoriesHeld.set(
      `${fixture.organizationId}/${applicationId}`,
      new Set([`r1-${name}`, `r2-${name}`]),
    );
    return { applicationId, deploymentId };
  };

  it('lets only an owner ask, with the slug typed and the password', async () => {
    await confirm('tenant', 'admin').expect(404);
    await confirm('Tenant').expect(400);
    await confirm('foreign').expect(400);
    await fixture
      .post(`${fixture.root}/delete`, 'owner', { password: fixture.password.expose() })
      .expect(400);
    await remove(401, 'not the account password');
    // The admin holds no confirmation and no permission.
    await fixture
      .post(`${fixture.root}/delete`, 'admin', {
        password: fixture.password.expose(),
        confirmation: 'x',
      })
      .expect(404);
    expect(await state()).toEqual({ purge_at: null, deletion_requested_at: null });
  });

  it('is refused while a server is enrolled', async () => {
    const nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' }, ready: false });
    const refused = await remove(409);
    expect(refused.body).toMatchObject({
      code: 'organization_has_servers',
      details: { servers: 1 },
    });
    expect(await state()).toEqual({ purge_at: null, deletion_requested_at: null });
    // Removing a server is a decision of its own; once removed, it holds nothing back.
    await admin.query(`UPDATE nodes SET status = 'removed' WHERE id = $1`, [nodeId]);
  });

  it('makes the organization deleting at once: deployments, members, tokens, enrollment', async () => {
    const queued = await application('queued-app', 'queued');
    const building = await application('building-app', 'building');
    const token = await fixture.app.get(ApiTokenCommands).create(
      { ...fixture.owner, securityVersion: 2 },
      {
        name: 'reader',
        scopes: [{ permission: 'organization.read', organizationId: fixture.organizationId }],
        expiresAt: new Date(Date.now() + DAY),
      },
      fixture.password,
      {},
    );
    const bearer = `Bearer ${token.token.expose()}`;
    await fixture.http().get(fixture.root).set('Authorization', bearer).expect(200);
    const joinToken = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });

    const before = Date.now();
    const accepted = await remove(202);
    const purgeAt = new Date((accepted.body as { purgeAt: string }).purgeAt).getTime();
    expect(purgeAt).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect((await state())?.purge_at?.getTime()).toBe(purgeAt);

    // A queued deployment is cancelled; one under way finishes.
    const deployments = await admin.query<{ id: string; state: string; error: string | null }>(
      'SELECT id, state, error FROM deployments WHERE id = ANY($1::uuid[])',
      [[queued.deploymentId, building.deploymentId]],
    );
    expect(
      Object.fromEntries(deployments.rows.map((row) => [row.id, [row.state, row.error]])),
    ).toEqual({
      [queued.deploymentId]: ['cancelled', 'organization_deleting'],
      [building.deploymentId]: ['building', null],
    });
    const events = await auditLog().findMany({
      where: { organizationId: fixture.organizationId },
      orderBy: { id: 'asc' },
    });
    expect(events.slice(-2).map((event) => [event.action, event.targetId])).toEqual([
      ['deployment.cancelled', queued.deploymentId],
      ['organization.deletion_requested', fixture.organizationId],
    ]);

    // Its owners read it and its deletion; its other members, and API tokens, reach nothing.
    await fixture.get(fixture.root, 'owner').expect(200);
    const deletion = await fixture.get(`${fixture.root}/deletion`, 'owner').expect(200);
    expect(deletion.body).toEqual({
      requestedAt: expect.any(String) as string,
      purgeAt: new Date(purgeAt).toISOString(),
    });
    // Read only: nothing changes it any more but its deletion.
    await fixture.get(`${fixture.root}/projects`, 'owner').expect(200);
    await fixture
      .post(`${fixture.root}/projects`, 'owner', { name: 'Late', slug: 'late' })
      .expect(404);
    await fixture
      .post(`${fixture.root}/settings`, 'owner', { name: 'Renamed', slug: 'tenant' })
      .expect(404);
    for (const actor of ['admin', 'member', 'projectAdmin'] as const) {
      await fixture.get(fixture.root, actor).expect(404);
      const listed = await fixture.get('/api/v1/organizations', actor).expect(200);
      expect(JSON.stringify(listed.body)).not.toContain(fixture.organizationId);
    }
    const owned = await fixture.get('/api/v1/organizations', 'owner').expect(200);
    expect(JSON.stringify(owned.body)).toContain(fixture.organizationId);
    const refused = await fixture.http().get(fixture.root).set('Authorization', bearer);
    expect(refused.status).not.toBe(200);
    // A join token issued before enrolls nothing now.
    await expect(
      fixture.app.get(EnrollNode).execute({
        joinToken: joinToken.value,
        csrPem: await agentCsr(),
        facts: { hostname: 'late' },
        agentVersion: '0.1.0',
      }),
    ).rejects.toThrow();
    expect(
      (
        await admin.query(
          `SELECT 1 FROM nodes WHERE organization_id = $1 AND status <> 'removed'`,
          [fixture.organizationId],
        )
      ).rowCount,
    ).toBe(0);
    // A second request finds it being deleted already.
    await confirm().expect(404);
  });

  it('leaves an organization being deleted out of what keeps its owner from leaving', async () => {
    const owner = { ...fixture.owner, securityVersion: 2 };
    const confirmation = await fixture.app.get(ConfirmationCommands).issueForAccount(owner, {
      action: 'account.delete',
      target: owner.userId,
      typedName: fixture.actors.owner.email,
    });
    const refused = await fixture.app
      .get(AccountDeletion)
      .request(owner, fixture.password, {}, confirmation.token)
      .catch((error: unknown) => error);
    // Only the organization that is not being deleted holds the account back.
    expect(refused).toMatchObject({
      code: 'account_sole_owner',
      details: { organizations: [{ id: fixture.foreignId, slug: 'foreign' }] },
    });
  });

  it('lets an owner cancel before the purge is due, and never after', async () => {
    const cancel = (password = fixture.password.expose()) =>
      fixture.post(`${fixture.root}/deletion/cancel`, 'owner', { password });
    await cancel('not the account password').expect(401);
    await admin.query('DELETE FROM identity_throttles');
    await cancel().expect(204);
    expect(await state()).toEqual({ purge_at: null, deletion_requested_at: null });
    const cancelled = await auditLog().findMany({
      where: { organizationId: fixture.organizationId, action: 'organization.deletion_cancelled' },
    });
    expect(cancelled).toHaveLength(1);
    await fixture.get(fixture.root, 'member').expect(200);
    await admin.query('DELETE FROM identity_throttles');
    await cancel().expect(409);

    // Asked again; once due, its purge may have begun outside PostgreSQL.
    await admin.query('DELETE FROM identity_throttles');
    await remove(202);
    // Seven days later.
    await admin.query(
      `UPDATE organizations SET deletion_requested_at = now() - interval '7 days',
         purge_at = now() - interval '1 second' WHERE id = $1`,
      [fixture.organizationId],
    );
    await admin.query('DELETE FROM identity_throttles');
    const late = await cancel().expect(409);
    expect(late.body).toMatchObject({ code: 'organization_purge_started' });
  });

  // #864: the purge's run listed the organization, and its owner cancels meanwhile.
  it('is purged or kept, never both, whichever of the purge and the cancellation comes first', async () => {
    const id = fixture.organizationId;
    const deletion = fixture.app.get(OrganizationDeletion);
    registry.repositoriesHeld.set(`${id}/kept`, new Set(['1']));
    const listed = (await state())?.deletion_requested_at;
    if (!listed) throw new Error('the organization is not being deleted');
    const { rows: purgeTimes } = await admin.query<{ purge_at: string }>(
      'SELECT purge_at::text FROM organizations WHERE id = $1',
      [id],
    );
    const cancelling = new Client({ connectionString: fixture.databaseUrl });
    await cancelling.connect();
    try {
      // The cancellation holds the lock first: the purge waits for it, then touches nothing.
      await cancelling.query('BEGIN');
      await cancelling.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [id]);
      let claimed: boolean | undefined;
      const purge = deletion.startPurge(id, listed).then((answer) => (claimed = answer));
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%purge_started_at%'",
              )
            ).rowCount,
        )
        .toBe(1);
      expect(claimed).toBeUndefined();
      await cancelling.query(
        'UPDATE organizations SET deletion_requested_at = NULL, purge_at = NULL WHERE id = $1',
        [id],
      );
      await cancelling.query('COMMIT');
      await purge;
      expect(claimed).toBe(false);
    } finally {
      await cancelling.end();
    }
    await fixture.app.get(PurgeRunner).run();
    expect(registry.repositoriesHeld.get(`${id}/kept`)).toEqual(new Set(['1']));
    expect(eraser.calls).toEqual([]);

    // The purge claims it first: no cancellation succeeds, even before the hour it was due.
    await admin.query(
      'UPDATE organizations SET deletion_requested_at = $2, purge_at = $3::timestamptz WHERE id = $1',
      [id, listed, purgeTimes[0]?.purge_at],
    );
    expect(await deletion.startPurge(id, listed)).toBe(true);
    expect(await deletion.startPurge(id, listed)).toBe(true);
    await admin.query(
      "UPDATE organizations SET purge_at = now() + interval '1 hour' WHERE id = $1",
      [id],
    );
    await admin.query('DELETE FROM identity_throttles');
    const late = await fixture
      .post(`${fixture.root}/deletion/cancel`, 'owner', { password: fixture.password.expose() })
      .expect(409);
    expect(late.body).toMatchObject({ code: 'organization_purge_started' });
    const begun = await auditLog().findMany({
      where: { organizationId: id, action: 'organization.purge_started' },
    });
    expect(begun).toHaveLength(1);
    await admin.query('UPDATE organizations SET purge_at = $2::timestamptz WHERE id = $1', [
      id,
      purgeTimes[0]?.purge_at,
    ]);
    registry.repositoriesHeld.delete(`${id}/kept`);
  });

  it('lets the runtime role purge only an organization that is due', async () => {
    await expect(
      fixture.prisma.$queryRaw`SELECT shipkeep_purge('organization', ${fixture.foreignId}::uuid)`,
    ).rejects.toThrow();
    await expect(
      fixture.prisma.$queryRaw`SELECT shipkeep_purge_organization(${fixture.organizationId}::uuid)`,
    ).rejects.toThrow();
    // Due, but its steps outside PostgreSQL have not completed: the function waits.
    const waiting = await fixture.prisma.$queryRaw<{ outcome: unknown }[]>`
      SELECT shipkeep_purge('organization', ${fixture.organizationId}::uuid) AS outcome`;
    expect(waiting[0]?.outcome).toMatchObject({
      purged: false,
      reason: 'organization_external_pending',
    });
  });

  it('resumes a purge interrupted after the registry step, and leaves no row of it', async () => {
    const organizationId = fixture.organizationId;
    // Its own quotas and measured usage (#621) go with it too.
    await admin.query(
      `INSERT INTO organization_quotas (organization_id, servers, updated_at) VALUES ($1, 2, now())
       ON CONFLICT (organization_id) DO NOTHING`,
      [organizationId],
    );
    await admin.query(
      `INSERT INTO organization_usage (organization_id, registry_bytes, updated_at)
       VALUES ($1, 42, now()) ON CONFLICT (organization_id) DO NOTHING`,
      [organizationId],
    );
    // The DPA an owner accepted for it (#711) goes with it; that owner's own terms stay.
    await admin.query(
      `INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at)
       VALUES ($1, $3, $4, 'dpa', '1', now()), ($2, $3, NULL, 'terms', '1', now())`,
      [uuidv7(), uuidv7(), fixture.actors.owner.id, organizationId],
    );
    // So do its backup targets and their identities (#229).
    await admin.query(
      `INSERT INTO backup_targets (id, organization_id, name, endpoint, region, bucket, prefix,
         path_style, retention, is_default, access_key_hint, credentials_enc, version, recipient,
         identity_enc, tested_at, created_at, updated_at)
       VALUES ($1, $2, 'backups-par', 'https://s3.example.com', 'fr-par', 'acme-backups', '',
         true, 'shipkeep', true, '', '\\x00', 1, $3, '\\x00', now(), now(), now())`,
      [uuidv7(), organizationId, `age1pq1${'q'.repeat(1952)}`],
    );
    // So does the key of the provider it orders servers from (ADR 0044).
    await admin.query(
      `INSERT INTO server_providers (id, organization_id, provider, key_hint, key_enc, version,
         tried_at, created_at, updated_at)
       VALUES ($1, $2, 'hetzner', 'fake', '\\x00', 1, now(), now(), now())`,
      [uuidv7(), organizationId],
    );
    await admin.query(
      `INSERT INTO server_orders (id, organization_id, provider, key_version, name, type, place, city,
         currency, monthly_net, monthly_gross, state, server_id, address, created_at, updated_at)
       VALUES ($1, $2, 'hetzner', 1, 'web-1', 'cx33', 'nbg1', 'Nuremberg', 'EUR', 899, 1070,
         'created', 42, '203.0.113.24', now(), now())`,
      [uuidv7(), organizationId],
    );
    // So do its GitHub Apps with their credentials, and their installations, one in place (ADR 0042).
    await admin.query(
      `INSERT INTO github_apps (organization_id, app_id, slug, name, owner_login, client_id,
         private_key_enc, webhook_secret_enc, client_secret_enc, created_at)
       SELECT $1, app_id, 'shipkeep-tenant-' || app_id, 'Shipkeep tenant', 'acme-corp',
         'Iv23liFakeClient', '\\x00', '\\x00', '\\x00', now()
       FROM unnest(ARRAY[7101, 7102]) AS app_id`,
      [organizationId],
    );
    await admin.query(
      `INSERT INTO github_installations (organization_id, installation_id, app_id, account_login,
         account_type, repository_selection, created_at, updated_at, deleted_at)
       VALUES ($1, 71, 7101, 'acme-corp', 'Organization', 'all', now(), now(), NULL),
         ($1, 72, 7102, 'acme-corp', 'Organization', 'all', now(), now(), now())`,
      [organizationId],
    );
    // So do its volumes' rows (#732), one attached and one whose application is gone: they hold
    // back its environment and the server it removed, until the purge.
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, application_id,
         node_id, name, docker_name, size_bytes, detached_at, created_at, updated_at)
       SELECT v.id, $3, $4, $5, v.application_id, n.id, 'uploads', v.docker_name, 1, v.detached_at,
         now(), now()
       FROM nodes n, (VALUES
         ($1::uuid, (SELECT a.id FROM applications a WHERE a.organization_id = $3 LIMIT 1),
           'sk-attached', NULL::timestamptz),
         ($2::uuid, NULL, 'sk-detached', now())) AS v(id, application_id, docker_name, detached_at)
       WHERE n.organization_id = $3`,
      [uuidv7(), uuidv7(), organizationId, fixture.projectId, fixture.environmentId],
    );
    expect(
      (await admin.query('SELECT 1 FROM volumes WHERE organization_id = $1', [organizationId]))
        .rowCount,
    ).toBe(2);
    // And its database (#228), with its login, its administrator's password, its container's
    // allocation and its volume.
    const database = databaseRow(fixture, {
      engine: 'redis',
      major: '8.2',
      administrator_password_enc: Buffer.from('fake administrator ciphertext'),
    });
    const { rows: servers } = await admin.query<{ id: string }>(
      'SELECT id FROM nodes WHERE organization_id = $1',
      [organizationId],
    );
    const allocation = databaseAllocationRow(database, servers[0].id);
    await insertRow(admin, 'databases', database);
    await insertRow(admin, 'allocations', allocation);
    await insertRow(admin, 'database_logins', {
      id: uuidv7(),
      organization_id: organizationId,
      database_id: database.id,
      name: 'app',
      password_enc: Buffer.from('fake ciphertext'),
      created_at: new Date(),
      given_from: new Date(),
    });
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, database_id, node_id,
         name, docker_name, size_bytes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'data', 'sk-database', 1, now(), now())`,
      [
        uuidv7(),
        organizationId,
        fixture.projectId,
        fixture.environmentId,
        database.id,
        allocation.node_id,
      ],
    );
    // And its backup (#229): the row goes, and the archive stays in the customer's bucket.
    const schedule = backupScheduleRow(database);
    await insertRow(admin, 'backup_schedules', schedule);
    const backup = backupRow(database, { scheduled: true, schedule_id: schedule.id });
    await insertRow(admin, 'backups', backup);
    // A restore that nobody will end: its servers are gone.
    await insertRow(admin, 'restores', restoreRow(backup, database));
    await insertRow(admin, 'restore_tests', restoreTestRow(backup, servers[0].id));
    eraser.metricsFailures = 1;
    eraser.logsRunning = 1;
    const tags = registry.deleted.length;
    // First run: the registry step completes, the metrics step fails.
    expect((await fixture.app.get(PurgeRunner).run()).organizations).toEqual({
      purged: 0,
      waiting: 1,
      failed: 0,
    });
    const deletedTags = registry.deleted.slice(tags);
    expect(deletedTags.length).toBe(4);
    expect(deletedTags.every((name) => name.startsWith(`${organizationId}/`))).toBe(true);
    expect(await state()).toBeDefined();
    // Second run: the metrics step completes, the logs' deletion task still runs. An accepted
    // deletion is no completion: the step stays pending, and the database step waits.
    expect((await fixture.app.get(PurgeRunner).run()).organizations.purged).toBe(0);
    const steps = await admin.query<{ kind: string; state: string }>(
      `SELECT kind, state FROM external_operations WHERE organization_id = $1 AND kind LIKE 'organization_%'`,
      [organizationId],
    );
    expect(Object.fromEntries(steps.rows.map((row) => [row.kind, row.state]))).toEqual({
      organization_registry_purge: 'completed',
      organization_metrics_purge: 'completed',
      organization_logs_purge: 'pending',
    });
    const direct = () =>
      fixture.prisma.$queryRaw<{ outcome: unknown }[]>`
        SELECT shipkeep_purge('organization', ${organizationId}::uuid) AS outcome`;
    expect((await direct())[0]?.outcome).toMatchObject({ reason: 'organization_external_pending' });
    // Nor is any other operation of it that has not ended ever dropped with its rows.
    const other = uuidv7();
    await admin.query(
      `INSERT INTO external_operations (id, organization_id, kind, intent, state, created_at,
         updated_at)
       VALUES ($1, $2, 'registry_tag_deletion', '{}', 'pending', now(), now())`,
      [other, organizationId],
    );
    expect((await fixture.app.get(PurgeRunner).run()).organizations).toEqual({
      purged: 0,
      waiting: 1,
      failed: 0,
    });
    expect(await state()).toBeDefined();
    await admin.query(
      `UPDATE external_operations SET state = 'abandoned', ended_at = now() WHERE id = $1`,
      [other],
    );
    // Then everything completed; PostgreSQL last.
    expect((await fixture.app.get(PurgeRunner).run()).organizations.purged).toBe(1);
    // The registry step ran once: a resumed purge never deletes again what it deleted.
    expect(registry.deleted.slice(tags)).toEqual(deletedTags);
    expect(eraser.calls.filter((call) => call.endsWith(organizationId))).toEqual([
      `metrics:${organizationId}`,
      `metrics:${organizationId}`,
      `logs:${organizationId}`,
      `logs:${organizationId}`,
    ]);

    // No row of the organization remains, in any table that names one.
    expect(await state()).toBeUndefined();
    const tables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'organization_id'`,
    );
    expect(tables.rows.length).toBeGreaterThan(20);
    for (const { table_name: table } of tables.rows) {
      const left = await admin.query(`SELECT 1 FROM ${table} WHERE organization_id = $1`, [
        organizationId,
      ]);
      expect([table, left.rowCount]).toEqual([table, 0]);
    }
    // Its accounts stay; the proof of the purge names it, with no other data.
    expect(
      (await admin.query('SELECT 1 FROM users WHERE id = $1', [fixture.actors.member.id])).rowCount,
    ).toBe(1);
    expect(
      (
        await admin.query(
          "SELECT 1 FROM legal_acceptances WHERE user_id = $1 AND document = 'terms'",
          [fixture.actors.owner.id],
        )
      ).rowCount,
    ).toBe(1);
    const purged = await auditLog().findMany({ where: { action: 'organization.purged' } });
    expect(
      purged.map((event) => [
        event.organizationId,
        event.actorKind,
        event.targetId,
        event.metadata,
      ]),
    ).toEqual([[null, 'system', organizationId, {}]]);
    // Its other organization is untouched.
    expect(
      (await admin.query('SELECT 1 FROM organizations WHERE id = $1', [fixture.foreignId]))
        .rowCount,
    ).toBe(1);
  });

  it('purges again at start after a restore from an archive taken during the grace period', async () => {
    // A restored database holds the `deleting` state of the other organization, its purge due.
    const foreign = fixture.foreignId;
    await admin.query(
      `UPDATE organizations SET deletion_requested_at = now() - interval '8 days',
         purge_at = now() - interval '1 day' WHERE id = $1`,
      [foreign],
    );
    await fixture.app.get(PurgeWorker).start();
    const deadline = Date.now() + 30_000;
    const exists = async () =>
      (await admin.query('SELECT 1 FROM organizations WHERE id = $1', [foreign])).rowCount === 1;
    while ((await exists()) && Date.now() < deadline)
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    expect(await exists()).toBe(false);
    // Its owner owned nothing else: it may go now.
    expect(
      (await admin.query('SELECT 1 FROM memberships WHERE user_id = $1', [fixture.actors.owner.id]))
        .rowCount,
    ).toBe(0);
  });
});
