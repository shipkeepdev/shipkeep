import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { BACKUP_TARGET_STORE, type BackupTargetStore } from '../modules/backups/application/ports';
import { ApiTokenCommands } from '../modules/identity/application/api-token-commands';

import { auditLog } from './audit-log';
import { databaseRow, insertRow, volumeBackupRow } from './database-rows';
import { enrollTestNode } from './enroll-test-node';
import { buildCli, type CliResult, runCli, startAssistant } from './go-cli';
import { tenantHttpFixture } from './tenant-http';

const config = (port: number) =>
  `version: 1\nname: storefront\nbuild:\n  type: image\n  image: nginx:1.27\nrun:\n  port: ${String(port)}\n`;
const DIGEST = `sha256:${'b'.repeat(64)}`;
const SECRET_VALUE = 'cli-fixture-secret-value';

/** PLAN M8.2b: the real binary against the real API, with a real scoped token. */
describe('the shipkeep CLI against the API', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let directory: string;
  let binary: string;
  let environment: Record<string, string>;
  let token: string;
  /** The saved login replaced by a token of the organization alone, for `server remove`. */
  let organizationEnvironment: Record<string, string>;
  let address: string;
  let target: string[];

  const cli = (args: readonly string[], input = ''): Promise<CliResult> =>
    runCli(binary, args, environment, directory, input);
  const organizationCli = (args: readonly string[]): Promise<CliResult> =>
    runCli(binary, args, organizationEnvironment, directory, '');
  const expectOk = (result: CliResult): CliResult => {
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: '' });
    return result;
  };

  /** No worker runs here, so a deployment is finished the way the rollback suite does it. */
  async function finishLatest(): Promise<void> {
    const { rows } = await admin.query<{ id: string; release_id: string }>(
      `SELECT id, release_id FROM deployments ORDER BY id DESC LIMIT 1`,
    );
    const latest = rows.at(0);
    if (!latest) throw new Error('No deployment exists.');
    await admin.query(`UPDATE releases SET image_digest=$1 WHERE id=$2 AND image_digest IS NULL`, [
      DIGEST,
      latest.release_id,
    ]);
    await admin.query(
      `UPDATE deployments SET state='succeeded', finished_at=now(), updated_at=now() WHERE id=$1`,
      [latest.id],
    );
  }

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    await fixture.app.listen(0, '127.0.0.1');
    address = (await fixture.app.getUrl()).replace('[::1]', '127.0.0.1');
    directory = await mkdtemp(join(tmpdir(), 'shipkeep-cli-test-'));
    binary = join(directory, 'shipkeep');
    await buildCli(binary);
    // Nothing else from this process: a saved login must be all the CLI needs.
    environment = {
      PATH: '/usr/bin:/bin',
      HOME: directory,
      XDG_CONFIG_HOME: join(directory, 'config'),
    };
    target = [
      '--org',
      fixture.organizationId,
      '--project',
      fixture.projectId,
      '--env',
      fixture.environmentId,
    ];
    const organizationId = fixture.organizationId;
    const created = await fixture
      .post('/api/v1/api-tokens', 'owner', {
        password: fixture.password.expose(),
        name: 'CLI fixture',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        // As the token picker makes it with an environment chosen (#908): the permissions of that
        // one level, and none of the organization's. Deleting a database or a volume must work so.
        scopes: [
          'environment.read',
          'deploy.run',
          'secret.write',
          'volume.delete',
          'database.delete',
        ].map((permission) => ({
          permission,
          organizationId,
          projectId: fixture.projectId,
          environmentId: fixture.environmentId,
        })),
      })
      .expect(201);
    token = (created.body as { token: string }).token;
    // And with the organization chosen alone, for what belongs to the organization: its servers.
    // Made by the command itself: the route's password check would hold a second request back.
    const owner = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.owner.id },
    });
    const organizationToken = await fixture.app.get(ApiTokenCommands).create(
      { ...fixture.owner, userId: owner.id, securityVersion: owner.securityVersion },
      {
        name: 'CLI fixture for servers',
        scopes: (['organization.read', 'node.manage'] as const).map((permission) => ({
          permission,
          organizationId,
        })),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
      fixture.password,
      {},
    );
    organizationEnvironment = {
      ...environment,
      SHIPKEEP_URL: address,
      SHIPKEEP_TOKEN: organizationToken.token.expose(),
    };
  }, 180_000);
  afterAll(async () => {
    await admin.end();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('logs in with a scoped token read from standard input', async () => {
    expect((await cli(['login', '--url', address], 'not-a-real-token\n')).code).toBe(1);
    const result = expectOk(await cli(['login', '--url', address], `${token}\n`));
    expect(result.stdout).toContain('Logged in');
    expect(result.stdout + result.stderr).not.toContain(token);
  });

  it('deploys from a file: creates, updates and refuses while one is running', async () => {
    expectOk(await cli(['init', '--name', 'storefront', '--image', 'nginx:1.27']));
    const first = expectOk(await cli(['deploy', '--no-wait', ...target]));
    expect(first.stdout).toContain('Created application storefront.');
    expect(first.stdout).toContain('queued');

    const running = await cli(['deploy', '--no-wait', ...target]);
    expect(running.code).toBe(1);
    expect(running.stderr).toMatch(/\(\w+\)/);

    await finishLatest();
    const status = expectOk(await cli(['status', '--app', 'storefront', ...target]));
    expect(status.stdout).toContain('storefront');
    expect(status.stdout).toContain('succeeded');

    await writeFile(join(directory, 'shipkeep.yml'), config(8080));
    expectOk(await cli(['deploy', '--no-wait', ...target]));
    const list = await fixture.get(`${fixture.environment}/applications`).expect(200);
    const application = (list.body as { items: { config: { run: { port: number } } }[] }).items.at(
      0,
    );
    expect(application?.config.run.port).toBe(8080);
  });

  it('refuses an invalid file without touching the application', async () => {
    await writeFile(join(directory, 'bad.yml'), `${config(80)}privileged: true\n`);
    const result = await cli(['deploy', '--file', 'bad.yml', ...target]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not valid');
  });

  it('rolls back to the previous good release', async () => {
    await finishLatest();
    const result = expectOk(await cli(['rollback', '--no-wait', ...target]));
    expect(result.stdout).toContain('queued');
    const list = await fixture.get(`${fixture.environment}/applications`).expect(200);
    const id = (list.body as { items: { id: string }[] }).items.at(0)?.id ?? '';
    const deployments = await fixture
      .get(`${fixture.environment}/applications/${id}/deployments`)
      .expect(200);
    const latest = (deployments.body as { items: { trigger: string }[] }).items.at(0);
    expect(latest?.trigger).toBe('rollback');
    await finishLatest();
  });

  it('says why there are no logs to show: none are kept here, or no such application', async () => {
    // This installation has no log store. What the lines look like is tested in the CLI.
    const kept = await cli(['logs', 'storefront', ...target]);
    expect(kept).toMatchObject({ code: 1, stdout: '' });
    expect(kept.stderr).toContain('this installation keeps no logs');
    const unknown = await cli(['logs', 'missing', ...target]);
    expect(unknown).toMatchObject({ code: 1, stdout: '' });
    expect(unknown.stderr).toContain('no application is named "missing"');
  });

  it('sets, lists and removes a secret without ever showing its value', async () => {
    const set = expectOk(await cli(['secrets', 'set', 'API_KEY', ...target], `${SECRET_VALUE}\n`));
    expect(set.stdout + set.stderr).not.toContain(SECRET_VALUE);
    const listed = expectOk(await cli(['secrets', 'list', ...target]));
    expect(listed.stdout.trim()).toBe('API_KEY');
    expect(listed.stdout).not.toContain(SECRET_VALUE);
    expectOk(await cli(['secrets', 'unset', 'API_KEY', ...target]));
    expect(expectOk(await cli(['secrets', 'list', ...target])).stdout.trim()).toBe('');
  });

  it('removes a server only with its exact name, and names the volumes it leaves', async () => {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO nodes (id, organization_id, name, status, labels, facts, lease_epoch,
         last_heartbeat_at, created_at)
       VALUES ($1, $2, 'edge-1', 'ready', '{}', '{}', 1, now() + interval '10 minutes', now())`,
      [id, fixture.organizationId],
    );
    const org = ['--org', fixture.organizationId];
    // Left by an application deleted since: deleted alone first, then left with its server.
    const volume = uuidv7();
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id, name,
         docker_name, size_bytes, detached_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'uploads', 'sk-vol-0123456789ab-uploads', 5368709120, now(),
         now(), now())`,
      [volume, fixture.organizationId, fixture.projectId, fixture.environmentId, id],
    );
    expect(expectOk(await cli(['volume', 'list', ...target])).stdout).toMatch(
      new RegExp(`uploads +- +edge-1 +5\\.0 GiB +- +never +detached +${volume}`),
    );
    const misnamed = await cli(['volume', 'remove', volume, '--confirm', 'upload', ...target]);
    expect(misnamed.stderr).toContain('confirmation_name_mismatch');
    expectOk(
      await cli(['volume', 'remove', volume, '--confirm', 'uploads', '--no-wait', ...target]),
    );
    expect(expectOk(await cli(['volume', 'list', ...target])).stdout).toContain('being deleted');
    const left = await organizationCli(['server', 'remove', id, '--confirm', 'edge-1', ...org]);
    expect(left.code).toBe(1);
    expect(left.stderr).toContain('uploads, used by -, 5.0 GiB');
    expect((await organizationCli(['server', 'remove', id, ...org])).code).toBe(1);
    const wrong = await organizationCli([
      'server',
      'remove',
      id,
      '--confirm',
      'edge-2',
      '--leave-volumes',
      ...org,
    ]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('confirmation_name_mismatch');
    expectOk(
      await organizationCli([
        'server',
        'remove',
        id,
        '--confirm',
        'edge-1',
        '--leave-volumes',
        ...org,
      ]),
    );
    const { rows } = await admin.query<{ status: string }>(`SELECT status FROM nodes WHERE id=$1`, [
      id,
    ]);
    expect(rows.at(0)?.status).toBe('removed');
  });

  it('records the token as the actor, and hides other organizations', async () => {
    const events = await auditLog().findMany({ where: { action: 'release.created' } });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.actorKind === 'api_token')).toBe(true);
    const foreign = await cli([
      'status',
      '--org',
      fixture.foreignId,
      '--project',
      fixture.projectId,
      '--env',
      fixture.environmentId,
    ]);
    expect(foreign.code).toBe(1);
  });

  it('gives an assistant what its token reads, and quotes what others wrote (ADR 0040)', async () => {
    const assistant = await startAssistant(binary, ['--read-only'], environment, directory);
    // The token acts on one environment, and on nothing of the organization.
    expect(assistant.tools).toEqual([
      ...['check_config', 'config_schema', 'follow_deployment', 'get_application'],
      ...['list_applications', 'list_deployments', 'list_environments', 'list_secret_names'],
      ...['read_logs', 'request_deletion'],
    ]);
    const environments = await assistant.call('list_environments');
    expect(JSON.parse(environments.texts[0] ?? '')).toMatchObject({
      environments: [{ id: fixture.environmentId, name: 'production', mayDeploy: true }],
    });
    const application = await assistant.call('get_application', { application: 'storefront' });
    expect(application.failed).toBe(false);
    expect(JSON.parse(application.texts[0] ?? '')).toMatchObject({
      name: 'storefront',
      latestDeployment: { state: 'succeeded', trigger: 'rollback' },
    });
    expect(application.texts[1]).toMatch(/<<<TEXT [0-9a-f]{24}\n[^]*"port": 80/);
    const followed = await assistant.call('follow_deployment', { application: 'storefront' });
    expect(JSON.parse(followed.texts[0] ?? '')).toMatchObject({ ended: true });
    expect((await assistant.call('read_logs', { application: 'storefront' })).failed).toBe(false);
    expect((await assistant.call('get_application', { application: 'nothing' })).failed).toBe(true);
    const ended = await assistant.close();
    expect(ended.code).toBe(0);
    expect(ended.stdout + ended.stderr).not.toContain(token);
  });

  it('lets an assistant create, deploy and roll back, and never delete (ADR 0040)', async () => {
    const assistant = await startAssistant(binary, [], environment, directory);
    expect(assistant.tools).toEqual(
      expect.arrayContaining(['create_application', 'change_configuration', 'deploy', 'roll_back']),
    );
    const said = async (name: string, args: Record<string, unknown>) => {
      const { texts, failed } = await assistant.call(name, args);
      expect({ name, failed, texts: failed ? texts : [] }).toEqual({
        name,
        failed: false,
        texts: [],
      });
      return JSON.parse(texts[0] ?? '') as Record<string, unknown>;
    };
    const file = (port: number) => config(port).replace('storefront', 'assisted');
    const created = await said('create_application', { config: file(80) });
    expect(created).toMatchObject({ name: 'assisted' });
    const application = { application: 'assisted' };
    expect(await said('deploy', application)).toMatchObject({
      application: 'assisted',
      environment: fixture.environmentId,
      deployment: { state: 'queued', release: { number: 1 } },
    });
    const twice = await assistant.call('deploy', application);
    expect(twice).toMatchObject({ failed: true });
    expect(twice.texts[0]).toContain('HTTP 409, deployment_in_progress');
    await finishLatest();

    const replaced = { ...application, config: file(8080) };
    const first = { configuration_sha: created['configurationSha'] };
    await said('change_configuration', { ...replaced, ...first });
    // Someone else changed it since it was read: nothing is lost.
    const stale = await assistant.call('change_configuration', {
      ...replaced,
      ...first,
      config: file(9),
    });
    expect(stale.failed).toBe(true);
    await said('deploy', application);
    await finishLatest();
    const listed = await said('list_deployments', application);
    const deployments = listed['deployments'] as { id: string }[];
    expect(deployments).toMatchObject([
      { release: { number: 2 } },
      { release: { number: 1, configurationSha: created['configurationSha'] } },
    ]);
    expect(listed['servingDeployment']).toBe(deployments[0]?.id);
    // It is never chosen for the person: without its id, nothing is sent.
    expect((await assistant.call('roll_back', application)).failed).toBe(true);
    const earlier = deployments[1]?.id;
    expect(await said('roll_back', { ...application, deployment: earlier })).toMatchObject({
      returnsTo: earlier,
      deployment: { state: 'queued', trigger: 'rollback', release: { number: 3 } },
    });
    await finishLatest();

    const deletion = await said('request_deletion', { kind: 'application', name: 'assisted' });
    expect(deletion['page']).toBe(`${String(created['page'])}?tab=config&section=danger`);
    expect(await said('get_application', application)).toMatchObject({ name: 'assisted' });
    expect((await assistant.close()).code).toBe(0);

    // What it did is said to come from an assistant, and what the CLI did from the CLI.
    const events = await auditLog().findMany({ where: { action: 'release.created' } });
    expect(events.filter((event) => event.through === 'mcp')).toHaveLength(3);
    expect(events.filter((event) => event.through === 'cli').length).toBeGreaterThan(0);
  });

  it('creates a database, follows it and shows how to reach it, never its password', async () => {
    const refused = await cli(['db', 'create', 'orders-db', ...target]);
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(refused.stderr).toMatch(/No server.*\(database_not_placed\)/);
    await enrollTestNode(fixture, {
      name: 'edge-db',
      facts: {
        architecture: 'amd64',
        cpu_count: 4,
        memory_bytes: 8 * 2 ** 30,
        disk_free_bytes: 100 * 2 ** 30,
      },
    });
    const created = expectOk(
      await cli([
        ...['db', 'create', 'orders-db', '--memory', '512Mi', '--disk', '20Gi', '--no-wait'],
        ...target,
      ]),
    );
    expect(created.stdout).toBe('Database orders-db: creating\n');
    expect(expectOk(await cli(['db', 'list', ...target])).stdout).toMatch(
      /orders-db +postgresql 18 +creating +- of 20Gi +edge-db/,
    );
    const busy = await cli(['db', 'stop', 'orders-db', ...target]);
    expect(busy.stderr).toContain('(database_busy)');

    // No worker runs here: what its server does is written the way the deployments above are.
    const becomes = (state: string) =>
      admin.query('UPDATE databases SET state = $1, updated_at = now()', [state]);
    await becomes('running');
    const stopping = cli(['db', 'stop', 'orders-db', ...target]);
    await vi.waitFor(async () => {
      const { rows } = await admin.query<{ state: string }>('SELECT state FROM databases');
      expect(rows[0]?.state).toBe('stopping');
    });
    await becomes('stopped');
    expect(expectOk(await stopping).stdout).toBe(
      'Database orders-db: stopping\nDatabase orders-db: stopped\n',
    );
    const shown = expectOk(await cli(['db', 'show', 'orders-db', ...target])).stdout;
    expect(shown).toContain('postgresql://app:***@orders-db.production.project.internal:5432/app');
    expect(shown).toContain('- ref: orders-db');
  }, 30_000);

  it('backs a database up, plans it, and removes a backup on the name of its database', async () => {
    const none = await cli(['backup', 'create', 'orders-db', ...target]);
    expect(none).toMatchObject({ code: 1 });
    expect(none.stderr).toContain('(database_not_running)');
    await admin.query("UPDATE databases SET state = 'running', updated_at = now()");
    await admin.query(
      `UPDATE nodes SET last_heartbeat_at = now() + interval '1 hour',
         facts = facts || '{"agent_version":"0.1.0"}'`,
    );
    for (const args of [
      ['create', 'orders-db'],
      ['schedule', 'orders-db', '--cron', '0 3 * * *'],
    ])
      expect((await cli(['backup', ...args, ...target])).stderr).toContain(
        '(backup_target_missing)',
      );
    await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE).insert(
        fixture.organizationId,
        {
          name: 'backups-par',
          endpoint: 'https://s3.example.com',
          region: 'fr-par',
          bucket: 'acme-backups',
          prefix: '',
          pathStyle: true,
          retention: 'shipkeep',
          isDefault: true,
        },
        {
          credentials: {
            accessKeyId: 'FAKEKEY',
            secretAccessKey: new Secret('sk_test_fake_backup_secret'),
          },
          keys: {
            recipient: `age1pq1${'q'.repeat(1952)}`,
            identity: new Secret('AGE-SECRET-KEY-PQ-1FAKE'),
          },
        },
        new Date(),
      ),
    );
    const planned = expectOk(
      await cli(['backup', 'schedule', 'orders-db', '--cron', '30 4 * * 1', ...target]),
    ).stdout;
    expect(planned).toMatch(/^Schedule: 30 4 \* \* 1 \(UTC\), the 14 latest kept, next one 20/);
    expect(planned).toContain('Last good backup: never');
    expect(planned).toContain('Restore tests: off');
    const tested = expectOk(
      await cli(['backup', 'schedule', 'orders-db', '--restore-tests', ...target]),
    ).stdout;
    // The rest of the schedule stays as it was.
    expect(tested).toMatch(/^Schedule: 30 4 \* \* 1 \(UTC\), the 14 latest kept/);
    expect(tested).toContain(
      'Restore tests: every week, the next test comes with the backup of 20',
    );
    const tooOften = await cli([
      'backup',
      'schedule',
      'orders-db',
      '--cron',
      '* * * * *',
      ...target,
    ]);
    expect(tooOften.stderr).toContain('at most every 15 minutes');
    expect(
      expectOk(await cli(['backup', 'create', 'orders-db', '--no-wait', ...target])).stdout,
    ).toBe('Backup of orders-db: starting\n');
    // No worker runs here: what its server and the storage do is written.
    await admin.query(
      `UPDATE backups SET state = 'succeeded', upload_id = 'u', size_bytes = 3221225472, parts = 1,
         sha256 = repeat('a', 64), ended_at = now()`,
    );
    const { rows } = await admin.query<{ id: string }>('SELECT id FROM backups');
    const id = rows[0].id;
    // One of a volume, by the names it keeps once both are deleted.
    const ofVolume = volumeBackupRow(databaseRow(fixture), { application_id: null });
    await insertRow(admin, 'backups', ofVolume);
    const listed = expectOk(await cli(['backup', 'list', ...target])).stdout;
    expect(listed).toMatch(
      new RegExp(`database +orders-db +- +20[0-9: -]+UTC +hand +3Gi +${id} +succeeded`),
    );
    expect(listed).toMatch(new RegExp(`volume +data +files +20[0-9: -]+UTC .*${ofVolume.id}`));
    expect(
      expectOk(await cli(['backup', 'list', '--deleted', ...target]))
        .stdout.trim()
        .split('\n'),
    ).toHaveLength(1);
    expect(
      expectOk(await cli(['backup', 'remove', ofVolume.id, '--confirm', 'data', ...target])).stdout,
    ).toBe('Backup of data removed. Its archive stays in the bucket acme-backups.\n');
    expect(expectOk(await cli(['db', 'list', ...target])).stdout).toMatch(
      /orders-db .* 20[0-9-]+ [0-9:]+ UTC/,
    );
    const restore = ['backup', 'restore', id, '--no-wait', ...target];
    expect(expectOk(await cli(restore)).stdout).toBe('Database orders-db-restore: restoring\n');
    const again = await cli(restore);
    expect(again.stderr).toContain('(database_name_taken)');
    const inPlace = [...restore, '--in-place', '--confirm', 'orders-db'];
    expect(expectOk(await cli(inPlace)).stdout).toBe('Restore of orders-db: restoring\n');
    expect(expectOk(await cli(['db', 'show', 'orders-db', ...target])).stdout).toMatch(
      /Last restore +restoring/,
    );
    const held = await cli(['backup', 'remove', id, '--confirm', 'orders-db', ...target]);
    expect(held.stderr).toContain('(backup_restoring)');
    await admin.query("UPDATE restores SET state = 'succeeded', ended_at = now()");
    const misnamed = await cli(['backup', 'remove', id, '--confirm', 'orders', ...target]);
    expect(misnamed.stderr).toContain('(confirmation_name_mismatch)');
    expect(
      expectOk(await cli(['backup', 'remove', id, '--confirm', 'orders-db', ...target])).stdout,
    ).toBe('Backup of orders-db removed. Its archive is deleted from the bucket acme-backups.\n');
    expect(expectOk(await cli(['backup', 'list', ...target])).stdout).not.toContain(id);
    expectOk(await cli(['backup', 'schedule', 'orders-db', '--remove', ...target]));
  }, 30_000);

  it('backs up a volume of an application, and brings it back on the name of that one', async () => {
    const apps = await admin.query<{ id: string }>(
      "SELECT id FROM applications WHERE name = 'storefront'",
    );
    const node = await admin.query<{ id: string }>("SELECT id FROM nodes WHERE name = 'edge-db'");
    await writeFile(
      join(directory, 'files.yml'),
      `${config(8080)}volumes:\n  - name: uploads\n    path: /srv\n`,
    );
    expectOk(await cli(['deploy', '--file', 'files.yml', '--no-wait', ...target]));
    await finishLatest();
    // No worker runs here: what its server made is written.
    const volume = uuidv7();
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, application_id, node_id,
         name, docker_name, size_bytes, made_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'uploads', 'sk-vol-0123456789ac-uploads', 5368709120, now(),
         now(), now())`,
      [
        volume,
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        apps.rows[0].id,
        node.rows[0].id,
      ],
    );
    expect(
      expectOk(await cli(['volume', 'backup', volume, '--pause', '--no-wait', ...target])).stdout,
    ).toBe('Backup of uploads: starting\n');
    const restore = [
      ...['volume', 'restore', 'storefront', '--from', 'uploads=latest'],
      ...['--confirm', 'storefront', '--no-wait', ...target],
    ];
    // Nothing to bring back before it has ended.
    expect((await cli(restore)).stderr).toContain('no backup that can be restored');
    await admin.query(
      `UPDATE backups SET state = 'succeeded', upload_id = 'u', size_bytes = 1048576, parts = 1,
         sha256 = repeat('a', 64), ended_at = now() WHERE volume_id = $1`,
      [volume],
    );
    expect(expectOk(await cli(['volume', 'list', ...target])).stdout).toMatch(
      /uploads +storefront +edge-db +5\.0 GiB +- +20[0-9-]+ [0-9:]+ UTC +in use/,
    );
    expect(expectOk(await cli(['backup', 'list', '--volume', volume, ...target])).stdout).toMatch(
      /volume +uploads +storefront .* succeeded/,
    );
    expect(expectOk(await cli(restore)).stdout).toMatch(/^Deployment [0-9a-f-]{36}: queued\n$/);
    expect((await cli(restore)).stderr).toContain('(deployment_in_progress)');
  }, 30_000);

  it('forgets the login', async () => {
    expectOk(await cli(['logout']));
    const result = await cli(['status', ...target]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not logged in');
  });
});
