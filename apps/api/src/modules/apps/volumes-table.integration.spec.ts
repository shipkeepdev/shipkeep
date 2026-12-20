import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

interface VolumeRow {
  readonly id: string;
  readonly organization_id: string;
  readonly project_id: string;
  readonly environment_id: string;
  readonly application_id: string | null;
  readonly node_id: string;
  readonly name: string;
  readonly docker_name: string;
  readonly size_bytes: string;
  readonly detached_at: Date | null;
  readonly used_bytes?: string;
  readonly measured_at?: Date;
}

/**
 * The `volumes` table (ADR 0038, #732) against PostgreSQL, whatever writes to it: with the
 * runtime role's grants and policies, one organization never sees or reaches another's, and no
 * deletion of something else takes a volume's row with it.
 */
describe('volumes table against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let runtime: Client;
  let nodeId: string;
  let foreign: Pick<VolumeRow, 'organization_id' | 'project_id' | 'environment_id' | 'node_id'>;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    runtime = new Client({ connectionString: fixture.databaseUrl });
    await runtime.connect();
    await runtime.query('SET ROLE shipkeep_runtime');
    nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' }, ready: false });
    const projectId = uuidv7();
    await admin.query(
      `INSERT INTO projects (id, organization_id, name, slug, updated_at)
       VALUES ($1, $2, 'Other', 'other', now())`,
      [projectId, fixture.foreignId],
    );
    foreign = {
      organization_id: fixture.foreignId,
      project_id: projectId,
      environment_id: await environment(fixture.foreignId, projectId, 'production'),
      node_id: await enrollTestNode(
        { ...fixture, organizationId: fixture.foreignId },
        { facts: { hostname: 'foreign-1' }, ready: false },
      ),
    };
  });
  afterAll(async () => {
    await (runtime as Client | undefined)?.end();
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM volumes');
    await admin.query('DELETE FROM applications');
  });

  async function environment(organizationId: string, projectId: string, name: string) {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO environments (id, organization_id, project_id, name, updated_at)
       VALUES ($1, $2, $3, $4, now())`,
      [id, organizationId, projectId, name],
    );
    return id;
  }
  async function application(name: string, environmentId = fixture.environmentId) {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source,
         config, config_sha, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'image', '{}', $6, now(), now())`,
      [id, fixture.organizationId, fixture.projectId, environmentId, name, 'a'.repeat(64)],
    );
    return id;
  }
  /** Runs one statement as the API does: the runtime role, in one organization's context. */
  async function as(organizationId: string, text: string, values: readonly unknown[] = []) {
    await runtime.query('BEGIN');
    try {
      await runtime.query("SELECT set_config('app.org_id', $1, true)", [organizationId]);
      const result = await runtime.query<VolumeRow>(text, [...values]);
      await runtime.query('COMMIT');
      return result;
    } catch (error: unknown) {
      await runtime.query('ROLLBACK');
      throw error;
    }
  }
  /** Records a detached volume unless told otherwise, and answers its id. */
  async function insert(overrides: Partial<VolumeRow> = {}, context = fixture.organizationId) {
    const row: VolumeRow = {
      id: uuidv7(),
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      environment_id: fixture.environmentId,
      application_id: null,
      node_id: nodeId,
      name: 'uploads',
      docker_name: `sk-${uuidv7()}`,
      size_bytes: String(5 * 2 ** 30),
      detached_at: new Date(),
      ...overrides,
    };
    const columns = Object.keys(row);
    await as(
      context,
      `INSERT INTO volumes (${columns.join(', ')}, created_at, updated_at)
       VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')}, now(), now())`,
      Object.values(row),
    );
    return row.id;
  }
  const stored = async () =>
    (
      await admin.query<Pick<VolumeRow, 'id' | 'application_id'>>(
        'SELECT id, application_id FROM volumes ORDER BY id',
      )
    ).rows;

  it('shows and changes an organization’s volumes in its own context only', async () => {
    const mine = await insert();
    const theirs = await insert(foreign, fixture.foreignId);
    expect((await runtime.query('SELECT id FROM volumes')).rows).toEqual([]);
    for (const [context, own, other] of [
      [fixture.organizationId, mine, theirs],
      [fixture.foreignId, theirs, mine],
    ] as const) {
      expect((await as(context, 'SELECT id FROM volumes')).rows).toEqual([{ id: own }]);
      const rename = "UPDATE volumes SET name = 'renamed' WHERE id = $1";
      expect((await as(context, rename, [other])).rowCount).toBe(0);
      expect((await as(context, rename, [own])).rowCount).toBe(1);
    }
  });

  it('refuses a row written for, moved to or pointing at another organization', async () => {
    await expect(insert(foreign)).rejects.toMatchObject({
      code: '42501',
      message: 'new row violates row-level security policy for table "volumes"',
    });
    const mine = await insert();
    await expect(
      as(fixture.organizationId, 'UPDATE volumes SET organization_id = $1 WHERE id = $2', [
        fixture.foreignId,
        mine,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(insert({ node_id: foreign.node_id })).rejects.toMatchObject({
      constraint: 'volumes_node_fkey',
    });
    const { project_id, environment_id } = foreign;
    await expect(insert({ project_id, environment_id })).rejects.toMatchObject({
      constraint: 'volumes_environment_fkey',
    });
    expect(await stored()).toEqual([{ id: mine, application_id: null }]);
  });

  it('deletes a detached one only, whatever asks for it', async () => {
    const applicationId = await application('files');
    const used = await insert({ application_id: applicationId, detached_at: null });
    await insert({ name: 'old', docker_name: 'sk-old' });
    expect((await as(fixture.organizationId, 'DELETE FROM volumes')).rowCount).toBe(1);
    expect(await stored()).toEqual([{ id: used, application_id: applicationId }]);
  });

  it('keeps a volume in its application’s environment', async () => {
    const staging = await environment(fixture.organizationId, fixture.projectId, 'staging');
    const application_id = await application('web', staging);
    await expect(insert({ application_id })).rejects.toMatchObject({
      constraint: 'volumes_application_fkey',
    });
    const id = await insert({ application_id, environment_id: staging });
    expect(await stored()).toEqual([{ id, application_id }]);
  });

  it('holds one volume of a name per application, and one Docker name per server', async () => {
    const application_id = await application('web');
    await insert({ application_id, detached_at: null, docker_name: 'sk-web-uploads' });
    // Detached or not: an entry that comes back must find one volume.
    await expect(insert({ application_id })).rejects.toMatchObject({
      constraint: 'volumes_application_id_name_key',
    });
    await expect(insert({ docker_name: 'sk-web-uploads' })).rejects.toMatchObject({
      constraint: 'volumes_node_id_docker_name_key',
    });
    await insert({ application_id: await application('api') });
    // Those of deleted applications keep the names they had.
    await insert();
    await insert();
    expect(await stored()).toHaveLength(4);
  });

  it.each([
    ['a Docker name of another program', 'docker_name', 'postgres-data'],
    ['a Docker name that is a path', 'docker_name', 'sk-../../etc'],
    ['a Docker name with a line break', 'docker_name', 'sk-web\n'],
    ['a Docker name with nothing after its prefix', 'docker_name', 'sk-'],
    ['a name that is a path', 'name', '../uploads'],
    ['an empty name', 'name', ''],
    ['a size of nothing', 'size_bytes', '0'],
    ['a negative size', 'size_bytes', '-1'],
    ['a negative use', 'used_bytes', '-1'],
    ['a use above 1 PiB', 'used_bytes', String(2 ** 50 + 1)],
  ] as const)('refuses %s', async (_what, column, value) => {
    const measured = column === 'used_bytes' ? { measured_at: new Date() } : {};
    await expect(insert({ [column]: value, ...measured })).rejects.toMatchObject({
      constraint: `volumes_${column}_check`,
    });
  });

  it('keeps a measurement whole: what it held, with its time', async () => {
    const at = new Date();
    for (const half of [{ used_bytes: '1' }, { measured_at: at }])
      await expect(insert(half)).rejects.toMatchObject({ constraint: 'volumes_measured_check' });
    await insert({ used_bytes: '1', measured_at: at });
  });

  it('keeps the volume when its application goes, once it is detached', async () => {
    const application_id = await application('web');
    const id = await insert({ application_id, detached_at: null });
    const remove = () =>
      as(fixture.organizationId, 'DELETE FROM applications WHERE id = $1', [application_id]);
    await expect(remove()).rejects.toMatchObject({ constraint: 'volumes_detached_check' });
    expect(await stored()).toEqual([{ id, application_id }]);
    await as(
      fixture.organizationId,
      'UPDATE volumes SET detached_at = now() WHERE application_id = $1',
      [application_id],
    );
    expect((await remove()).rowCount).toBe(1);
    expect(await stored()).toEqual([{ id, application_id: null }]);
  });

  it.each([
    ['environments', () => fixture.environmentId, 'volumes_environment_fkey'],
    ['projects', () => fixture.projectId, 'volumes_environment_fkey'],
    ['nodes', () => nodeId, 'volumes_node_fkey'],
  ] as const)('holds back the deletion of its row in %s', async (table, held, constraint) => {
    const id = await insert();
    await expect(admin.query(`DELETE FROM ${table} WHERE id = $1`, [held()])).rejects.toMatchObject(
      { constraint },
    );
    expect(await stored()).toEqual([{ id, application_id: null }]);
  });
});
