import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { EnvelopeService } from '../../platform/crypto/envelope.service';
import { databaseAllocationRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { PrismaDatabaseLoginStore } from './infrastructure/prisma-database-login.store';

/**
 * The `databases` and `database_logins` tables, and what `volumes` and `allocations` hold of a
 * database (ADR 0038, #228), against PostgreSQL before anything creates one: with the runtime
 * role's grants and policies, no tenant reaches another's, and the rules the tables keep.
 */
describe('database tables against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let runtime: Client;
  let nodeId: string;
  let foreign: { organization_id: string; project_id: string; environment_id: string };

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = await connect();
    runtime = await connect('SET ROLE shipkeep_runtime');
    nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' }, ready: false });
    foreign = {
      organization_id: fixture.foreignId,
      project_id: uuidv7(),
      environment_id: uuidv7(),
    };
    await admin.query(
      `INSERT INTO projects (id, organization_id, name, slug, updated_at)
       VALUES ($1, $2, 'Other', 'other', now())`,
      [foreign.project_id, foreign.organization_id],
    );
    await admin.query(
      `INSERT INTO environments (id, organization_id, project_id, name, updated_at)
       VALUES ($1, $2, $3, 'production', now())`,
      [foreign.environment_id, foreign.organization_id, foreign.project_id],
    );
  });
  afterAll(async () => {
    await (runtime as Client | undefined)?.end();
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    for (const table of ['volumes', 'allocations', 'databases', 'applications'])
      await admin.query(`DELETE FROM ${table}`);
  });

  async function connect(first?: string): Promise<Client> {
    const client = new Client({ connectionString: fixture.databaseUrl });
    await client.connect();
    if (first) await client.query(first);
    return client;
  }
  /** Runs as the API does: the runtime role, in one organization's context. */
  async function as<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    await runtime.query('BEGIN');
    try {
      await runtime.query("SELECT set_config('app.org_id', $1, true)", [organizationId]);
      const result = await work();
      await runtime.query('COMMIT');
      return result;
    } catch (error: unknown) {
      await runtime.query('ROLLBACK');
      throw error;
    }
  }
  /** Resolves once the client's statement waits for a lock. */
  async function blocked(client: Client): Promise<void> {
    const { processID } = client as unknown as { processID: number };
    for (let attempt = 0; attempt < 500; attempt++) {
      const { rowCount } = await admin.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [processID],
      );
      if (rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const mine = <T>(work: () => Promise<T>) => as(fixture.organizationId, work);
  const database = async (overrides: Record<string, unknown> = {}) => {
    const row = databaseRow(fixture, overrides);
    await as(row.organization_id, () => insertRow(runtime, 'databases', row));
    return row;
  };
  const login = (database_id: string, overrides: Record<string, unknown> = {}) => ({
    id: uuidv7(),
    organization_id: fixture.organizationId,
    database_id,
    name: 'app',
    password_enc: Buffer.from('fake ciphertext'),
    created_at: new Date(),
    given_from: new Date(),
    ...overrides,
  });
  const application = (name: string, environment_id = fixture.environmentId) => ({
    id: uuidv7(),
    organization_id: fixture.organizationId,
    project_id: fixture.projectId,
    environment_id,
    name,
    source: 'image',
    config: '{}',
    config_sha: 'a'.repeat(64),
    created_at: new Date(),
    updated_at: new Date(),
  });
  const volume = (overrides: Record<string, unknown>) => ({
    id: uuidv7(),
    organization_id: fixture.organizationId,
    project_id: fixture.projectId,
    environment_id: fixture.environmentId,
    node_id: nodeId,
    name: 'data',
    docker_name: `sk-${uuidv7()}`,
    size_bytes: 10 * 2 ** 30,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  });

  it('shows and changes an organization’s databases and logins in its own context only', async () => {
    const own = await database();
    const other = await database(foreign);
    await mine(() => insertRow(runtime, 'database_logins', login(own.id)));
    await as(fixture.foreignId, () =>
      insertRow(
        runtime,
        'database_logins',
        login(other.id, { organization_id: fixture.foreignId }),
      ),
    );
    for (const table of ['databases', 'database_logins'])
      expect((await runtime.query(`SELECT id FROM ${table}`)).rowCount).toBe(0);
    await mine(async () => {
      expect((await runtime.query('SELECT id FROM databases')).rows).toEqual([{ id: own.id }]);
      expect((await runtime.query('SELECT database_id FROM database_logins')).rows).toEqual([
        { database_id: own.id },
      ]);
      const resize = 'UPDATE databases SET cpu_millis = 2000 WHERE id = $1';
      expect((await runtime.query(resize, [other.id])).rowCount).toBe(0);
      expect((await runtime.query(resize, [own.id])).rowCount).toBe(1);
    });
    const refused = {
      code: '42501',
      message: expect.stringMatching(/row-level security/) as string,
    };
    await expect(
      mine(() =>
        insertRow(runtime, 'databases', databaseRow(fixture, { ...foreign, name: 'x-db' })),
      ),
    ).rejects.toMatchObject(refused);
    // Nor a row of its own that points at another organization's.
    await expect(
      database({ environment_id: foreign.environment_id, name: 'x-db' }),
    ).rejects.toMatchObject({
      constraint: 'databases_environment_fkey',
    });
    await expect(
      mine(() =>
        insertRow(runtime, 'database_logins', login(other.id, { retired_at: new Date() })),
      ),
    ).rejects.toMatchObject({ constraint: 'database_logins_database_fkey' });
  });

  it('never changes a password in place', async () => {
    const own = await database();
    await mine(() => insertRow(runtime, 'database_logins', login(own.id)));
    await expect(
      mine(() => runtime.query("UPDATE database_logins SET password_enc = ''")),
    ).rejects.toMatchObject({
      code: '42501',
      message: expect.stringMatching(/^permission denied/) as string,
    });
  });

  it('lets a database go only once its deletion was confirmed, with its logins', async () => {
    const own = await database();
    await mine(() => insertRow(runtime, 'database_logins', login(own.id)));
    const remove = async () => {
      await mine(() => runtime.query('DELETE FROM databases WHERE id = $1', [own.id]));
      const left = async (table: string, column: string) =>
        (await admin.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [own.id])).rowCount;
      return [await left('databases', 'id'), await left('database_logins', 'database_id')];
    };
    for (const state of ['running', 'stopped']) {
      await admin.query('UPDATE databases SET state = $2 WHERE id = $1', [own.id, state]);
      expect(await remove(), state).toEqual([1, 1]);
    }
    await admin.query("UPDATE databases SET state = 'deleting' WHERE id = $1", [own.id]);
    expect(await remove()).toEqual([0, 0]);
  });

  it.each([
    ['a name no application could have', 'databases', { name: 'Billing_DB' }, 'name'],
    ['an engine the release does not run', 'databases', { engine: 'cassandra' }, 'engine'],
    ['Redis without its administrator', 'databases', { engine: 'redis' }, 'administrator'],
    [
      'an administrator of PostgreSQL',
      'databases',
      { administrator_password_enc: Buffer.from('fake ciphertext') },
      'administrator',
    ],
    ['a major that is not a number', 'databases', { major: 'latest' }, 'major'],
    ['an image without its digest', 'databases', { image: 'postgres:18' }, 'image'],
    ['no CPU', 'databases', { cpu_millis: 0 }, 'cpu_millis'],
    ['no memory', 'databases', { memory_bytes: 0 }, 'memory_bytes'],
    ['no disk', 'databases', { disk_bytes: 0 }, 'disk_bytes'],
    ['a login that needs quoting', 'database_logins', { name: 'app"; DROP' }, 'name'],
    ['a login longer than the agent takes', 'database_logins', { name: 'a'.repeat(32) }, 'name'],
  ])('refuses %s', async (_what, table, overrides, column) => {
    if (table === 'databases') {
      await expect(database(overrides)).rejects.toMatchObject({
        constraint: `databases_${column}_check`,
      });
      return;
    }
    const { id } = await database();
    const refused = mine(() => insertRow(runtime, table, login(id, overrides)));
    // Too long for the column itself, or refused by its check.
    await expect(refused).rejects.toMatchObject({
      code: expect.stringMatching(/^(23514|22001)$/) as string,
    });
  });

  it('keeps one login in use per database, beside those a rotation retired', async () => {
    const { id } = await database();
    await mine(() => insertRow(runtime, 'database_logins', login(id)));
    await expect(
      mine(() => insertRow(runtime, 'database_logins', login(id, { name: 'app_2' }))),
    ).rejects.toMatchObject({ constraint: 'database_logins_current_key' });
    await mine(async () => {
      await runtime.query('UPDATE database_logins SET retired_at = now() WHERE database_id = $1', [
        id,
      ]);
      await insertRow(runtime, 'database_logins', login(id, { name: 'app_2' }));
    });
    // Another one waits for the engine to take it: one at a time.
    const pending = (name: string) =>
      mine(() => insertRow(runtime, 'database_logins', login(id, { name, given_from: null })));
    await pending('app_3');
    await expect(pending('app_4')).rejects.toMatchObject({
      constraint: 'database_logins_pending_key',
    });
    // Whatever asks, the one in use stays.
    await mine(() => runtime.query('DELETE FROM database_logins WHERE database_id = $1', [id]));
    const left = await admin.query('SELECT name FROM database_logins WHERE database_id = $1', [id]);
    expect(left.rows).toEqual([{ name: 'app_2' }]);
  });

  it('keeps a password encrypted, for its own login and environment alone', async () => {
    const { id } = await database();
    const envelope = fixture.app.get(EnvelopeService);
    const store = new PrismaDatabaseLoginStore(fixture.database, envelope);
    const target = {
      organizationId: fixture.organizationId,
      environmentId: fixture.environmentId,
      databaseId: id,
    };
    const password = new Secret('fakePasswordOfLettersAndDigits0123456789abc');
    const run = <T>(work: () => Promise<T>) =>
      fixture.database.runTenant(fixture.organizationId, work);
    await run(() => store.add(target, 'app', password));
    const [read] = await run(() => store.list(target));
    expect(read).toMatchObject({ name: 'app', retiredAt: null });
    expect(read.password.expose()).toBe(password.expose());
    const { rows } = await admin.query<{ id: string; password_enc: Buffer }>(
      'SELECT id, password_enc FROM database_logins',
    );
    expect(rows[0]?.password_enc.includes(password.expose())).toBe(false);
    // Moved to another login, or read for another environment, it does not decrypt.
    await expect(
      run(() => store.list({ ...target, environmentId: foreign.environment_id })),
    ).rejects.toThrow();
    await admin.query('UPDATE database_logins SET id = $1', [uuidv7()]);
    await expect(run(() => store.list(target))).rejects.toThrow();
  });

  describe('the names of an environment, shared by its databases and applications', () => {
    const taken = { code: '23505', constraint: 'environment_names_key' };

    it('refuses either one under the other’s name, at creation and by a rename', async () => {
      await database({ name: 'ledger' });
      await mine(() => insertRow(runtime, 'applications', application('web')));
      await expect(
        mine(() => insertRow(runtime, 'applications', application('ledger'))),
      ).rejects.toMatchObject(taken);
      await expect(database({ name: 'web' })).rejects.toMatchObject(taken);
      await expect(
        mine(() => runtime.query("UPDATE databases SET name = 'web'")),
      ).rejects.toMatchObject(taken);
      await expect(
        mine(() => runtime.query("UPDATE applications SET name = 'ledger'")),
      ).rejects.toMatchObject(taken);
      // Two databases of one name are refused as two applications are.
      await expect(database({ name: 'ledger' })).rejects.toMatchObject({
        constraint: 'databases_environment_id_name_key',
      });
      // Another environment has its own names.
      await database({ ...foreign, name: 'web' });
    });

    it('answers the name taken to whoever creates the application', async () => {
      await database({ name: 'ledger' });
      const response = await fixture
        .post(`${fixture.environment}/applications`, 'owner', {
          config: {
            version: 1,
            name: 'ledger',
            build: { type: 'image', image: 'nginx:alpine' },
            run: { port: 80 },
          },
        })
        .expect(409);
      expect(response.body).toMatchObject({
        code: 'application_name_taken',
        detail: 'A database with this name already exists in the environment.',
      });
    });

    it.each(['READ COMMITTED', 'REPEATABLE READ'])(
      'gives a name to one of two that take it at once, under %s',
      async (isolation) => {
        const first = await connect();
        const second = await connect();
        try {
          for (const client of [first, second]) {
            await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
            // Takes the snapshot REPEATABLE READ keeps.
            await client.query('SELECT 1 FROM environments');
          }
          await insertRow(first, 'databases', databaseRow(fixture, { name: 'orders' }));
          const waiting = insertRow(second, 'applications', application('orders')).then(
            () => 'inserted',
            (error: unknown) => (error as { code: string }).code,
          );
          // The second one waits for the first: it has not answered while the first is open.
          await Promise.race([waiting, blocked(second)]);
          await first.query('COMMIT');
          expect(await waiting).toBe(isolation === 'READ COMMITTED' ? '23505' : '40001');
        } finally {
          await first.query('ROLLBACK');
          await second.query('ROLLBACK');
          await first.end();
          await second.end();
        }
      },
    );
  });

  it('keeps the environment’s name and its project’s slug, as it holds a database', async () => {
    await database();
    const project = { name: 'Project', slug: 'project' };
    for (const [path, body] of [
      [fixture.environment, { name: 'renamed' }],
      [fixture.project, { ...project, slug: 'renamed' }],
    ] as const) {
      const refused = await fixture.post(`${path}/settings`, 'owner', body).expect(409);
      expect(refused.body).toMatchObject({
        code: 'name_in_private_network',
        detail: expect.stringMatching(/a database/) as string,
      });
    }
    // Everything else still changes, and so does a project without a database.
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: true })
      .expect(200);
    await fixture
      .post(`${fixture.project}/settings`, 'owner', { ...project, name: 'Renamed' })
      .expect(200);
    await fixture
      .post(`${fixture.root}/projects/${fixture.siblingProjectId}/settings`, 'owner', {
        name: 'Sibling',
        slug: 'sibling-renamed',
      })
      .expect(200);
  });

  it('gives an allocation one owner, a release or a database, and a database one container', async () => {
    const own = await database();
    const app = application('web');
    await mine(() => insertRow(runtime, 'applications', app));
    const place = (overrides: Record<string, unknown> = {}) =>
      mine(() => insertRow(runtime, 'allocations', databaseAllocationRow(own, nodeId, overrides)));
    const owner = { constraint: 'allocations_owner_check' };
    await expect(place({ database_id: null })).rejects.toMatchObject(owner);
    await expect(place({ application_id: app.id })).rejects.toMatchObject(owner);
    await expect(place({ database_id: null, application_id: app.id })).rejects.toMatchObject(owner);
    await expect(place({ replica: 1 })).rejects.toMatchObject(owner);
    await expect(place({ database_id: uuidv7() })).rejects.toMatchObject({
      constraint: 'allocations_database_fkey',
    });
    await place();
    // Two containers on the same data would corrupt it.
    await expect(place({ container: 'sk-db-second' })).rejects.toMatchObject({
      constraint: 'allocations_database_placed_key',
    });
    await mine(() => runtime.query("UPDATE allocations SET state = 'stopped'"));
    await place({ container: 'sk-db-second' });
  });

  it('gives a database one attached volume, which outlives it detached', async () => {
    const own = await database();
    const app = application('web');
    await mine(() => insertRow(runtime, 'applications', app));
    const add = (overrides: Record<string, unknown>) =>
      mine(() => insertRow(runtime, 'volumes', volume(overrides)));
    await expect(add({ database_id: own.id, application_id: app.id })).rejects.toMatchObject({
      constraint: 'volumes_owner_check',
    });
    await expect(add({})).rejects.toMatchObject({ constraint: 'volumes_detached_check' });
    await expect(
      add({ database_id: own.id, environment_id: foreign.environment_id }),
    ).rejects.toMatchObject({ code: '23503' });
    await add({ database_id: own.id });
    await expect(add({ database_id: own.id, name: 'restored' })).rejects.toMatchObject({
      constraint: 'volumes_database_attached_key',
    });
    // A restore in place prepares the new volume beside the one in use.
    await add({ database_id: own.id, name: 'restored', detached_at: new Date() });
    await expect(
      add({ database_id: own.id, name: 'restored', detached_at: new Date() }),
    ).rejects.toMatchObject({ constraint: 'volumes_database_id_name_key' });

    const remove = () => admin.query('DELETE FROM databases WHERE id = $1', [own.id]);
    await expect(remove()).rejects.toMatchObject({ constraint: 'volumes_detached_check' });
    await mine(() => runtime.query('UPDATE volumes SET detached_at = now()'));
    await remove();
    expect((await admin.query('SELECT database_id, name FROM volumes ORDER BY name')).rows).toEqual(
      [
        { database_id: null, name: 'data' },
        { database_id: null, name: 'restored' },
      ],
    );
  });

  it('holds back the deletion of its environment, and takes its logins and allocations with it', async () => {
    const own = await database();
    await mine(async () => {
      await insertRow(runtime, 'database_logins', login(own.id));
      await insertRow(runtime, 'allocations', databaseAllocationRow(own, nodeId));
    });
    await expect(
      admin.query('DELETE FROM environments WHERE id = $1', [fixture.environmentId]),
    ).rejects.toMatchObject({ constraint: 'databases_environment_fkey' });
    await admin.query('DELETE FROM databases WHERE id = $1', [own.id]);
    for (const table of ['database_logins', 'allocations'])
      expect((await admin.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
  });
});
