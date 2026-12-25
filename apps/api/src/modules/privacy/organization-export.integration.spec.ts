import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import {
  backupRow,
  backupScheduleRow,
  databaseRow,
  insertRow,
  restoreRow,
  restoreTestRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { ApiTokenCommands } from '../identity/application/api-token-commands';
import { BACKUP_TARGET_STORE, type BackupTargetStore } from '../backups/application/ports';
import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
} from '../providers/application/ports';
import { RegistryCommands } from '../registries/application/registry-commands';
import { SecretCommands } from '../secrets/application/secret-commands';

import { ORGANIZATION_EXPORT_STORE, type OrganizationExportStore } from './application/ports';

/**
 * Exporting an organization (ADR 0037, section 8, #710) against PostgreSQL, through the restricted
 * runtime login: owners only, every record listed, none of the secret material, one export an
 * hour, and a large audit log streamed page by page.
 */
describe('organization export against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const DAY = 24 * 3600 * 1000;
  const SECRET_VALUE = 'sk_test_fake_secret_value_7f3a9c';
  const REGISTRY_PASSWORD = 'fake-registry-password-91b2';
  const DATABASE_CIPHERTEXT = 'fake-database-password-ciphertext-55ae';
  const ADMINISTRATOR_CIPHERTEXT = 'fake-administrator-password-ciphertext-90be';
  const BACKUP_KEY_ID = 'FAKEKEYFAKEKEY000001';
  const BACKUP_SECRET = 'sk_test_fake_backup_secret';
  const BACKUP_RECIPIENT = `age1pq1${'q'.repeat(1952)}`;
  const BACKUP_IDENTITY = `AGE-SECRET-KEY-PQ-1${'Q'.repeat(58)}`;
  const PROVIDER_KEY = `fake${'C'.repeat(60)}`;
  const secretMaterial: string[] = [
    PROVIDER_KEY,
    SECRET_VALUE,
    REGISTRY_PASSWORD,
    BACKUP_KEY_ID,
    BACKUP_SECRET,
    BACKUP_RECIPIENT,
    BACKUP_IDENTITY,
    DATABASE_CIPHERTEXT,
    ADMINISTRATOR_CIPHERTEXT,
  ];
  let bearer = '';

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const owner = { ...fixture.owner, securityVersion: 2 };
    const target = {
      organizationId: fixture.organizationId,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
    };
    await fixture.app
      .get(SecretCommands)
      .set(owner, target, 'DATABASE_URL', new Secret(SECRET_VALUE));
    await fixture.app.get(RegistryCommands).set(owner, fixture.organizationId, {
      server: 'registry.example.com',
      username: 'deployer',
      password: new Secret(REGISTRY_PASSWORD),
    });
    const token = await fixture.app.get(ApiTokenCommands).create(
      owner,
      {
        name: 'reader',
        scopes: [{ permission: 'organization.read', organizationId: fixture.organizationId }],
        expiresAt: new Date(Date.now() + DAY),
      },
      fixture.password,
      {},
    );
    bearer = `Bearer ${token.token.expose()}`;
    secretMaterial.push(token.token.expose());
    const joinToken = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });
    secretMaterial.push(joinToken.value.expose());
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-1' },
      ready: false,
    });
    // An application with a release, a deployment and a domain.
    const applicationId = uuidv7();
    const releaseId = uuidv7();
    const sha = 'c'.repeat(64);
    await admin.query(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source,
         config, config_sha, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'web', 'image', '{"run":{"port":8080}}', $5, now(), now())`,
      [applicationId, fixture.organizationId, fixture.projectId, fixture.environmentId, sha],
    );
    await admin.query(
      `INSERT INTO releases (id, organization_id, application_id, number, image, image_digest,
         config, config_sha, created_at)
       VALUES ($1, $2, $3, 1, 'example.com/web:1', $4, '{}', $5, now())`,
      [releaseId, fixture.organizationId, applicationId, `sha256:${'d'.repeat(64)}`, sha],
    );
    await admin.query(
      `INSERT INTO deployments (id, organization_id, application_id, release_id, state, plan_build,
         plan_release, trigger, started_at, finished_at, updated_at)
       VALUES ($1, $2, $3, $4, 'succeeded', false, true, 'manual', now(), now(), now())`,
      [uuidv7(), fixture.organizationId, applicationId, releaseId],
    );
    await admin.query(
      `INSERT INTO domains (id, organization_id, application_id, hostname, created_at)
       VALUES ($1, $2, $3, 'web.example.com', now())`,
      [uuidv7(), fixture.organizationId, applicationId],
    );
    // Its volume, and one left by an application deleted since.
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, application_id,
         node_id, name, docker_name, size_bytes, detached_at, created_at, updated_at)
       VALUES ($1, $3, $4, $5, $6, $7, 'uploads', 'sk-web-uploads', 5368709120, NULL, now(), now()),
         ($2, $3, $4, $5, NULL, $7, 'uploads', 'sk-old-uploads', 1048576,
           '2026-12-18T10:00:00Z', now(), now())`,
      [
        uuidv7(),
        uuidv7(),
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        applicationId,
        nodeId,
      ],
    );
    // Where its backups go (#229).
    await fixture.database.runTenant(fixture.organizationId, () =>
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
        },
        {
          credentials: { accessKeyId: BACKUP_KEY_ID, secretAccessKey: new Secret(BACKUP_SECRET) },
          keys: { recipient: BACKUP_RECIPIENT, identity: new Secret(BACKUP_IDENTITY) },
        },
        new Date(),
      ),
    );
    // Whom it orders servers from (ADR 0044).
    await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app
        .get<ConnectedProviderStore>(CONNECTED_PROVIDER_STORE)
        .connect(fixture.organizationId, 'hetzner', new Secret(PROVIDER_KEY), new Date()),
    );
    await admin.query(
      `INSERT INTO server_orders (id, organization_id, provider, key_version, name, type, place, city,
         currency, monthly_net, monthly_gross, state, server_id, address, created_at, updated_at)
       VALUES ($1, $2, 'hetzner', 1, 'web-1', 'cx33', 'nbg1', 'Nuremberg', 'EUR', 899, 1070,
         'created', 42, '203.0.113.24', now(), now())`,
      [uuidv7(), fixture.organizationId],
    );
    // Its database, with its login.
    const database = databaseRow(fixture);
    await insertRow(admin, 'databases', database);
    await insertRow(admin, 'database_logins', {
      id: uuidv7(),
      organization_id: fixture.organizationId,
      database_id: database.id,
      name: 'app',
      password_enc: Buffer.from(DATABASE_CIPHERTEXT),
      created_at: new Date(),
      given_from: new Date(),
    });
    // Another, whose engine's administrator has a password as well (ADR 0038, section 4).
    await insertRow(
      admin,
      'databases',
      databaseRow(fixture, {
        name: 'cache-db',
        engine: 'redis',
        major: '8.2',
        administrator_password_enc: Buffer.from(ADMINISTRATOR_CIPHERTEXT),
      }),
    );
    // A backup of the first, whose archive is in the organization's own bucket.
    const schedule = backupScheduleRow(database);
    await insertRow(admin, 'backup_schedules', schedule);
    const backup = backupRow(database, { scheduled: true, schedule_id: schedule.id });
    await insertRow(admin, 'backups', backup);
    await insertRow(admin, 'restores', restoreRow(backup, database));
    const tested = {
      state: 'failed',
      reason: 'tables_differ',
      found_tables: 11,
      ended_at: new Date(),
    };
    await insertRow(admin, 'restore_tests', restoreTestRow(backup, nodeId, tested));
    // The DPA its owner accepted for it (#711).
    await admin.query(
      `INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at)
       VALUES ($1, $2, $3, 'dpa', '1.0', '2026-12-18T10:00:00Z')`,
      [uuidv7(), fixture.actors.owner.id, fixture.organizationId],
    );
    // Its own server limit, and what was measured of its registry.
    await admin.query(
      `INSERT INTO organization_quotas (organization_id, servers, updated_at) VALUES ($1, 3, now())`,
      [fixture.organizationId],
    );
    await admin.query(
      `INSERT INTO organization_usage (organization_id, registry_bytes, updated_at)
       VALUES ($1, 1048576, now())
       ON CONFLICT (organization_id) DO UPDATE SET registry_bytes = 1048576`,
      [fixture.organizationId],
    );
    // Every hash and ciphertext the organization and its members hold.
    const stored = await admin.query<{ value: string }>(
      `SELECT password_hash AS value FROM users
       UNION ALL SELECT token_hash FROM api_tokens
       UNION ALL SELECT token_hash FROM user_sessions
       UNION ALL SELECT csrf_hash FROM user_sessions
       UNION ALL SELECT token_hash FROM join_tokens
       UNION ALL SELECT encode(value_enc, 'base64') FROM secrets
       UNION ALL SELECT encode(value_enc, 'hex') FROM secrets
       UNION ALL SELECT encode(password_enc, 'base64') FROM registry_credentials
       UNION ALL SELECT encode(password_enc, 'hex') FROM registry_credentials
       UNION ALL SELECT encode(credentials_enc, 'base64') FROM backup_targets
       UNION ALL SELECT encode(identity_enc, 'base64') FROM backup_targets
       UNION ALL SELECT encode(key_enc, 'base64') FROM server_providers
       UNION ALL SELECT encode(secret_enc, 'base64') FROM backups
       UNION ALL SELECT encode(secret_enc, 'hex') FROM backups
       UNION ALL SELECT encode(password_enc, 'base64') FROM database_logins
       UNION ALL SELECT encode(password_enc, 'hex') FROM database_logins
       UNION ALL SELECT encode(administrator_password_enc, 'base64') FROM databases
         WHERE administrator_password_enc IS NOT NULL
       UNION ALL SELECT encode(administrator_password_enc, 'hex') FROM databases
         WHERE administrator_password_enc IS NOT NULL`,
    );
    secretMaterial.push(...stored.rows.map((row) => row.value));
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM identity_throttles');
  });

  const exportAs = (actor: 'owner' | 'admin' | 'member', password = fixture.password.expose()) =>
    fixture
      .post(`${fixture.root}/export`, actor, { password })
      .buffer(true)
      .parse((res, callback) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          callback(null, text);
        });
      });

  it('lets only owners export: admins, members and API tokens are refused', async () => {
    await exportAs('admin').expect(404);
    await exportAs('member').expect(404);
    await exportAs('owner', 'not the account password').expect(401);
    const refused = await fixture
      .http()
      .post(`${fixture.root}/export`)
      .set('Authorization', bearer)
      .send({ password: fixture.password.expose() });
    expect([401, 403, 404]).toContain(refused.status);
    expect(await auditLog().count({ where: { action: 'organization.exported' } })).toBe(0);
  });

  it('holds every record listed, and none of the secret material', async () => {
    const response = await exportAs('owner').expect(200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename=".+\.jsonl"$/);
    const text = response.body as string;
    const lines = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string } & Record<string, unknown>);
    const byType = (type: string) => lines.filter((line) => line.type === type);
    expect(lines[0]).toMatchObject({ type: 'export', format: 'shipkeep.organization-export' });
    expect(Object.keys(lines[0]?.['notIncluded'] as object).sort()).toEqual([
      'images',
      'legalTexts',
      'logs',
      'metrics',
      'secrets',
      'volumes',
    ]);
    expect(byType('dpa_acceptance')).toEqual([
      expect.objectContaining({
        document: 'dpa',
        version: '1.0',
        acceptedBy: fixture.actors.owner.id,
        acceptedAt: '2026-12-18T10:00:00.000Z',
      }),
    ]);
    expect(byType('quota')).toEqual([
      expect.objectContaining({ id: fixture.organizationId, servers: 3, registryBytes: null }),
    ]);
    expect(byType('usage')).toEqual([
      expect.objectContaining({ id: fixture.organizationId, registryBytes: '1048576' }),
    ]);
    expect(byType('organization')).toEqual([
      expect.objectContaining({ id: fixture.organizationId, slug: 'tenant' }),
    ]);
    expect(
      byType('member')
        .map((member) => member['email'])
        .sort(),
    ).toEqual(
      Object.entries(fixture.actors)
        .filter(([actor]) => actor !== 'outsider')
        .map(([, account]) => account.email)
        .sort(),
    );
    expect(byType('project')).toHaveLength(2);
    expect(byType('environment')).toHaveLength(1);
    expect(byType('role_binding').length).toBeGreaterThan(0);
    expect(byType('application')).toEqual([
      expect.objectContaining({ name: 'web', config: { run: { port: 8080 } } }),
    ]);
    expect(byType('secret')).toEqual([
      expect.objectContaining({ name: 'DATABASE_URL', version: 1 }),
    ]);
    expect(byType('registry_credential')).toEqual([
      expect.objectContaining({ server: 'registry.example.com', username: 'deployer' }),
    ]);
    expect(byType('backup_target')).toEqual([
      expect.objectContaining({
        name: 'backups-par',
        endpoint: 'https://s3.example.com',
        bucket: 'acme-backups',
        isDefault: true,
      }),
    ]);
    // Neither the key, encrypted or not, nor its last characters.
    expect(byType('server_provider').map((row) => Object.keys(row).sort())).toEqual([
      ['createdAt', 'id', 'provider', 'triedAt', 'type', 'updatedAt'],
    ]);
    expect(byType('server_order')).toEqual([
      expect.objectContaining({ name: 'web-1', serverType: 'cx33', monthlyNet: 899, serverId: 42 }),
    ]);
    expect(byType('release')).toEqual([
      expect.objectContaining({ number: 1, imageDigest: `sha256:${'d'.repeat(64)}` }),
    ]);
    expect(byType('deployment')).toHaveLength(1);
    expect(byType('domain')).toEqual([expect.objectContaining({ hostname: 'web.example.com' })]);
    expect(byType('server')).toEqual([expect.objectContaining({ name: 'edge-1' })]);
    expect(byType('volume')).toEqual([
      expect.objectContaining({
        applicationId: byType('application')[0]?.['id'],
        serverId: byType('server')[0]?.['id'],
        name: 'uploads',
        dockerName: 'sk-web-uploads',
        sizeBytes: '5368709120',
        usedBytes: null,
        measuredAt: null,
        detachedAt: null,
        madeAt: null,
      }),
      expect.objectContaining({
        applicationId: null,
        dockerName: 'sk-old-uploads',
        detachedAt: '2026-12-18T10:00:00.000Z',
      }),
    ]);
    expect(byType('database')).toEqual([
      expect.objectContaining({
        name: 'billing-db',
        engine: 'postgresql',
        major: '18',
        diskBytes: '10737418240',
      }),
      expect.objectContaining({ name: 'cache-db', engine: 'redis' }),
    ]);
    for (const database of byType('database'))
      expect(Object.keys(database).filter((key) => /password|administrator/i.test(key))).toEqual(
        [],
      );
    const [login] = byType('database_login');
    expect(login).toMatchObject({ databaseId: byType('database')[0]?.['id'], name: 'app' });
    expect(Object.keys(login).sort()).toEqual([
      'createdAt',
      'databaseId',
      'id',
      'name',
      'retiredAt',
      'type',
    ]);
    expect(byType('backup_schedule')).toEqual([
      expect.objectContaining({
        databaseId: byType('database')[0]?.['id'],
        cron: '0 3 * * *',
        keep: 14,
        restoreTestsSince: null,
      }),
    ]);
    expect(byType('backup')).toEqual([
      {
        type: 'backup',
        id: expect.any(String) as string,
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        subject: 'database',
        databaseId: byType('database')[0]?.['id'],
        databaseName: 'billing-db',
        engine: 'postgresql',
        major: '18',
        applicationId: null,
        applicationName: null,
        volumeId: null,
        volumeName: null,
        pause: false,
        targetId: null,
        endpoint: 'https://s3.example.com',
        bucket: 'acme-backups',
        objectKey: 'shipkeep/databases/billing-db/archive.dump.age',
        state: 'succeeded',
        failure: null,
        scheduled: true,
        sizeBytes: '5',
        sha256: 'b'.repeat(64),
        createdAt: expect.any(String) as string,
        endedAt: expect.any(String) as string,
        deletedAt: null,
      },
    ]);
    expect(byType('restore')).toEqual([
      expect.objectContaining({
        backupId: byType('backup')[0]?.['id'],
        databaseId: byType('database')[0]?.['id'],
        inPlace: false,
        state: 'restoring',
        failure: null,
      }),
    ]);
    expect(byType('restore_test')).toEqual([
      {
        type: 'restore_test',
        id: byType('backup')[0]?.['id'],
        databaseId: byType('database')[0]?.['id'],
        nodeId: expect.any(String) as string,
        state: 'failed',
        reason: 'tables_differ',
        expectedTables: 12,
        foundTables: 11,
        createdAt: expect.any(String) as string,
        endedAt: expect.any(String) as string,
      },
    ]);
    expect(byType('audit_event').map((event) => event['action'])).toEqual(
      expect.arrayContaining(['organization.created', 'secret.set', 'organization.exported']),
    );
    expect(secretMaterial.length).toBeGreaterThan(10);
    for (const material of secretMaterial) expect(text).not.toContain(material);
    for (const line of byType('secret')) expect(Object.keys(line)).not.toContain('value');
  });

  it('names each GitHub App by its identifier, one page after the other (ADR 0042)', async () => {
    await admin.query(
      `INSERT INTO github_apps (organization_id, app_id, slug, name, owner_login, client_id,
         private_key_enc, webhook_secret_enc, client_secret_enc, created_at)
       SELECT $1, app_id, 'shipkeep-export-' || app_id, 'Shipkeep export', 'acme-corp',
         'Iv23liFakeClient', '\\x00', '\\x00', '\\x00', now()
       FROM unnest(ARRAY[990, 7201, 7202]::bigint[]) AS app_id`,
      [fixture.organizationId],
    );
    const store = fixture.app.get<OrganizationExportStore>(ORGANIZATION_EXPORT_STORE);
    const page = async (after: string | undefined, limit: number) =>
      (await store.page(fixture.organizationId, 'github_app', after, limit)).map(({ id }) => id);
    try {
      // In the order of the identifiers, not of their text.
      expect(await page(undefined, 1)).toEqual(['990']);
      expect(await page('990', 2)).toEqual(['7201', '7202']);
      expect(await page('7202', 2)).toEqual([]);
    } finally {
      await admin.query('DELETE FROM github_apps WHERE organization_id = $1', [
        fixture.organizationId,
      ]);
    }
  });

  it('allows one export an hour, and audits each', async () => {
    const again = await exportAs('owner').expect(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(3500);
    expect(await auditLog().count({ where: { action: 'organization.exported' } })).toBe(1);
  });

  it('streams a large audit log page by page', async () => {
    await admin.query(
      `INSERT INTO audit_events (id, organization_id, actor_kind, action, target_type, target_id,
         metadata, created_at)
       SELECT gen_random_uuid(), $1, 'system', 'fixture.recorded', 'fixture', n::text,
         '{}'::jsonb, now()
       FROM generate_series(1, 100000) AS n`,
      [fixture.organizationId],
    );
    await admin.query('UPDATE organizations SET exported_at = NULL WHERE id = $1', [
      fixture.organizationId,
    ]);
    const store = fixture.app.get<OrganizationExportStore>(ORGANIZATION_EXPORT_STORE);
    const page = vi.spyOn(store, 'page');
    const response = await exportAs('owner').expect(200);
    const count = (response.body as string)
      .split('\n')
      .filter((line) => line.includes('"fixture.recorded"')).length;
    expect(count).toBe(100_000);
    // Never the whole log at once: pages of at most a thousand, each its own transaction.
    const reads = page.mock.calls.filter(([, kind]) => kind === 'audit_event');
    expect(reads.length).toBeGreaterThanOrEqual(100);
    expect(Math.max(...reads.map(([, , , limit]) => limit))).toBeLessThanOrEqual(1000);
    page.mockRestore();
  }, 120_000);
});
