import { ConflictError, Secret } from '@shipkeep/domain';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';

import {
  BACKUP_TARGET_STORE,
  BACKUP_TARGET_TESTER,
  type BackupTargetStore,
  type BackupTargetTester,
} from './application/ports';
import {
  type BackupCredentials,
  type BackupLocation,
  type BackupRetention,
  BackupTargetTestError,
  type BackupTestFailure,
  MAX_BACKUP_TARGETS,
} from './domain/backup-target';

/** Obviously fake values: no real key has this shape. */
const KEY_ID = 'FAKEKEYFAKEKEY000001';
const FIRST = 'sk_test_fake_backup_secret_one';
const SECOND = 'sk_test_fake_backup_secret_two';

interface Target {
  id: string;
  name: string;
  isDefault: boolean;
  publicKey: string;
  credentialsVersion: number;
  testedAt: string;
}
interface Created {
  target: Target;
  recoveryKey: string;
}
interface Tested {
  location: BackupLocation;
  credentials: BackupCredentials;
  retention: BackupRetention;
}

/** The storage, as the commands see it; the real test has its own spec. */
class FakeStorage implements BackupTargetTester {
  readonly tested: Tested[] = [];
  /** Whether a transaction was open while the storage was asked. */
  readonly held: boolean[] = [];
  inTransaction: () => boolean = () => false;
  failure: BackupTestFailure | undefined;
  /** Runs while a test is under way. */
  meanwhile: (() => Promise<void>) | undefined;

  async test(
    location: BackupLocation,
    credentials: BackupCredentials,
    retention: BackupRetention,
  ): Promise<void> {
    this.tested.push({ location, credentials, retention });
    this.held.push(this.inTransaction());
    const { meanwhile, failure } = this;
    this.meanwhile = undefined;
    this.failure = undefined;
    await meanwhile?.();
    if (failure) throw new BackupTargetTestError(failure);
  }
}

/** ADR 0038, M5.2a: backup targets over HTTP, with PostgreSQL and the restricted runtime role. */
describe('backup targets over HTTP', () => {
  const storage = new FakeStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const path = () => `${fixture.root}/backup-targets`;
  const body = (changes: object = {}) => ({
    name: 'backups-par',
    endpoint: 'https://s3.fr-par.scw.cloud/',
    region: 'fr-par',
    bucket: 'acme-backups',
    prefix: 'shipkeep',
    accessKeyId: KEY_ID,
    secretAccessKey: FIRST,
    ...changes,
  });
  const create = async (changes: object = {}): Promise<Created> =>
    (await fixture.post(path(), 'owner', body(changes)).expect(201)).body as Created;
  const listed = async (actor: TenantActor = 'owner') =>
    ((await fixture.get(path(), actor).expect(200)).body as { items: Target[] }).items;
  const stored = <T>(work: (store: BackupTargetStore) => Promise<T>) =>
    fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        work(fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE)),
      );
  async function confirmation(id: string, name: string, actor: TenantActor = 'owner') {
    const issued = await fixture
      .post(`${fixture.root}/confirmations`, actor, {
        action: 'backup_target.delete',
        target: id,
        name,
      })
      .expect(201);
    return (issued.body as { token: string }).token;
  }

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_TARGET_TESTER, value: storage }]);
    const database = fixture.app.get(PrismaUnitOfWork);
    storage.inTransaction = () => database.inTransaction();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    // An outside service is never waited for with a transaction open.
    expect(storage.held.length).toBeGreaterThan(5);
    expect(storage.held).not.toContain(true);
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM backup_targets');
    await fixture.prisma.identityThrottle.deleteMany();
    storage.tested.length = 0;
  });

  it('tests a bucket, then stores it and answers its recovery key once', async () => {
    const { target, recoveryKey } = await create();
    expect(target).toMatchObject({
      name: 'backups-par',
      endpoint: 'https://s3.fr-par.scw.cloud',
      region: 'fr-par',
      bucket: 'acme-backups',
      prefix: 'shipkeep/',
      pathStyle: true,
      retention: 'shipkeep',
      isDefault: true,
      accessKeyHint: '0001',
      credentialsVersion: 1,
    });
    expect(storage.tested).toEqual([
      {
        location: expect.objectContaining({ bucket: 'acme-backups', prefix: 'shipkeep/' }),
        credentials: { accessKeyId: KEY_ID, secretAccessKey: expect.any(Secret) },
        retention: 'shipkeep',
      },
    ]);

    // The recovery key is the identity of the public key servers will encrypt to.
    expect(recoveryKey).toMatch(/^AGE-SECRET-KEY-PQ-1[02-9AC-HJ-NP-Z]{58}$/);
    expect(target.publicKey).toMatch(/^age1pq1[02-9ac-hj-np-z]{1952}$/);
    expect(await identityToRecipient(recoveryKey)).toBe(target.publicKey);
    const encrypter = new Encrypter();
    encrypter.addRecipient(target.publicKey);
    const decrypter = new Decrypter();
    decrypter.addIdentity(recoveryKey);
    const archive = await encrypter.encrypt('a dump');
    expect(await decrypter.decrypt(archive, 'text')).toBe('a dump');

    // No other answer holds it, nor the credentials.
    const everywhere = JSON.stringify([
      await listed(),
      (await fixture.post(`${path()}/${target.id}/default`, 'owner', {}).expect(200)).body,
      (
        await fixture
          .post(`${path()}/${target.id}/settings`, 'owner', {
            name: 'Paris',
            retention: 'shipkeep',
          })
          .expect(200)
      ).body,
      await auditLog().findMany({}),
    ]);
    for (const secret of [recoveryKey, FIRST, KEY_ID]) expect(everywhere).not.toContain(secret);

    // At rest both are ciphertext, and they decrypt for this target.
    const rows = await admin.query<{ row: string }>(
      'SELECT row_to_json(t)::text AS row FROM backup_targets t',
    );
    const row = rows.rows[0]?.row ?? '';
    for (const secret of [recoveryKey, FIRST, KEY_ID]) {
      expect(row).not.toContain(secret);
      expect(row).not.toContain(Buffer.from(secret).toString('hex'));
    }
    expect((await stored((s) => s.identity(fixture.organizationId, target.id)))?.expose()).toBe(
      recoveryKey,
    );
    expect(
      (
        await stored((s) => s.credentials(fixture.organizationId, target.id))
      )?.secretAccessKey.expose(),
    ).toBe(FIRST);
  });

  it('stores nothing when the test fails, and says which permission is missing', async () => {
    storage.failure = 'delete_refused';
    const refused = await fixture.post(path(), 'owner', body()).expect(400);
    expect(refused.body).toMatchObject({
      code: 'backup_target_delete_refused',
      detail: expect.stringContaining('s3:DeleteObject'),
    });
    expect(JSON.stringify(refused.body)).not.toContain(FIRST);
    expect(await listed()).toEqual([]);
  });

  it('asks the storage nothing for who may not administer the organization', async () => {
    const { target } = await create();
    storage.tested.length = 0;
    for (const actor of ['member', 'projectAdmin', 'environmentAdmin', 'outsider'] as const) {
      await fixture.get(path(), actor).expect(404);
      await fixture.post(path(), actor, body({ name: 'other' })).expect(404);
      await fixture
        .post(`${path()}/${target.id}/settings`, actor, {
          name: 'x',
          retention: 'bucket',
        })
        .expect(404);
      await fixture.post(`${path()}/${target.id}/default`, actor, {}).expect(404);
      await fixture.post(`${path()}/${target.id}/remove`, actor, { confirmation: 'x' }).expect(404);
    }
    expect(storage.tested).toEqual([]);
    expect(await listed('admin')).toHaveLength(1);
    // Nor for a target of another organization.
    const foreign = `/api/v1/organizations/${fixture.foreignId}/backup-targets/${target.id}`;
    await fixture.post(`${foreign}/default`, 'owner', {}).expect(404);
    await fixture
      .post(`${foreign}/settings`, 'owner', { name: 'x', retention: 'bucket' })
      .expect(404);
    expect(storage.tested).toEqual([]);
  });

  it('refuses a value it cannot use before it asks the storage, without repeating a secret', async () => {
    const injected = `${FIRST}\r\nX-Injected: 1`;
    for (const [changes, code] of [
      [{ name: 'a\u0000b' }, 'invalid_backup_target_name'],
      [{ endpoint: 'http://s3.example.com' }, 'invalid_backup_endpoint'],
      [{ endpoint: 'https://key:secret@s3.example.com' }, 'invalid_backup_endpoint'],
      [{ region: 'FR PAR' }, 'invalid_backup_region'],
      [{ bucket: '../etc' }, 'invalid_backup_bucket'],
      [{ prefix: '../../' }, 'invalid_backup_prefix'],
      [{ accessKeyId: 'a/b' }, 'invalid_backup_access_key'],
      [{ secretAccessKey: injected }, 'invalid_backup_secret_key'],
      [{ retention: 'never' }, 'validation_failed'],
      [{ pathStyle: 'yes' }, 'validation_failed'],
      [{ secretAccessKey: 'x'.repeat(513) }, 'validation_failed'],
      [{ isDefault: true }, 'validation_failed'],
    ] as const) {
      const refused = await fixture.post(path(), 'owner', body(changes)).expect(400);
      expect(refused.body, JSON.stringify(changes)).toMatchObject({ code });
      expect(JSON.stringify(refused.body)).not.toContain(FIRST);
    }
    expect(storage.tested).toEqual([]);
  });

  it('tests new credentials and a change of retention, and keeps the key pair', async () => {
    const { target, recoveryKey } = await create();
    const settings = `${path()}/${target.id}/settings`;
    const update = async (changes: object) =>
      (
        await fixture
          .post(settings, 'admin', { name: 'backups-par', retention: 'shipkeep', ...changes })
          .expect(200)
      ).body as Target;
    storage.tested.length = 0;

    // A name alone asks the storage nothing.
    expect(await update({ name: 'Paris' })).toMatchObject({
      name: 'Paris',
      testedAt: target.testedAt,
    });
    expect(storage.tested).toEqual([]);

    const replaced = await update({ accessKeyId: 'short-key', secretAccessKey: SECOND });
    expect(replaced).toMatchObject({ credentialsVersion: 2, accessKeyHint: '' });
    expect(replaced.testedAt > target.testedAt).toBe(true);
    expect(replaced.publicKey).toBe(target.publicKey);
    expect(storage.tested).toHaveLength(1);
    expect((await stored((s) => s.identity(fixture.organizationId, target.id)))?.expose()).toBe(
      recoveryKey,
    );

    // The stored credentials are the ones tested when only the retention changes.
    await update({ retention: 'bucket' });
    expect(storage.tested.at(-1)).toMatchObject({ retention: 'bucket' });
    expect(storage.tested.at(-1)?.credentials.secretAccessKey.expose()).toBe(SECOND);

    // Credentials that fail their test replace nothing.
    storage.failure = 'credentials_refused';
    await fixture
      .post(settings, 'owner', {
        name: 'Paris',
        retention: 'bucket',
        accessKeyId: KEY_ID,
        secretAccessKey: FIRST,
      })
      .expect(400);
    const kept = await stored((s) => s.credentials(fixture.organizationId, target.id));
    expect(kept?.secretAccessKey.expose()).toBe(SECOND);
    // Half of them is refused.
    const half = await fixture
      .post(settings, 'owner', { name: 'Paris', retention: 'bucket', accessKeyId: KEY_ID })
      .expect(400);
    expect(half.body).toMatchObject({ code: 'incomplete_backup_credentials' });
  });

  it('decides again after the test: what changed meanwhile is not overwritten', async () => {
    const { target } = await create();
    const settings = `${path()}/${target.id}/settings`;
    storage.meanwhile = async () => {
      // Another test of the organization waits for this one.
      const busy = await fixture.post(path(), 'admin', body({ name: 'other' })).expect(409);
      expect(busy.body).toMatchObject({ code: 'backup_target_test_running' });
      await admin.query('UPDATE backup_targets SET version = version + 1');
    };
    const conflict = await fixture
      .post(settings, 'owner', {
        name: 'backups-par',
        retention: 'shipkeep',
        accessKeyId: KEY_ID,
        secretAccessKey: SECOND,
      })
      .expect(409);
    expect(conflict.body).toMatchObject({ code: 'backup_target_changed' });

    // A rename made during the test stays.
    storage.meanwhile = async () => {
      await fixture.post(settings, 'admin', { name: 'renamed', retention: 'shipkeep' }).expect(200);
    };
    const renamed = await fixture
      .post(settings, 'owner', {
        name: 'backups-par',
        retention: 'shipkeep',
        accessKeyId: KEY_ID,
        secretAccessKey: SECOND,
      })
      .expect(409);
    expect(renamed.body).toMatchObject({ code: 'backup_target_changed' });
    expect((await listed()).map((each) => each.name)).toEqual(['renamed']);

    // Someone who stopped administering the organization during the test stores nothing.
    storage.meanwhile = async () => {
      await admin.query("UPDATE memberships SET org_role = 'member' WHERE id = $1", [
        fixture.actors.admin.membershipId,
      ]);
    };
    await fixture.post(path(), 'admin', body({ name: 'late' })).expect(404);
    await admin.query("UPDATE memberships SET org_role = 'admin' WHERE id = $1", [
      fixture.actors.admin.membershipId,
    ]);
    expect((await listed()).map((each) => each.name)).toEqual(['renamed']);
  });

  it('keeps one default, and a name once', async () => {
    const first = (await create()).target;
    const second = (await create({ name: 'backups-cold' })).target;
    expect([first.isDefault, second.isDefault]).toEqual([true, false]);
    const taken = await fixture.post(path(), 'owner', body()).expect(409);
    expect(taken.body).toMatchObject({ code: 'backup_target_name_taken' });
    await fixture
      .post(`${path()}/${second.id}/settings`, 'owner', {
        name: 'backups-par',
        retention: 'shipkeep',
      })
      .expect(409);

    const chosen = await fixture.post(`${path()}/${second.id}/default`, 'admin', {}).expect(200);
    expect(chosen.body).toMatchObject({ id: second.id, isDefault: true });
    expect((await listed()).map((each) => [each.name, each.isDefault])).toEqual([
      ['backups-cold', true],
      ['backups-par', false],
    ]);
    // PostgreSQL holds it too, whatever a command forgets.
    await expect(admin.query('UPDATE backup_targets SET is_default = true')).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('removes a target with its typed name, the default last', async () => {
    const first = (await create()).target;
    const second = (await create({ name: 'backups-cold' })).target;
    const remove = (id: string, token: string) =>
      fixture.post(`${path()}/${id}/remove`, 'owner', { confirmation: token });
    const refused = await fixture
      .post(`${fixture.root}/confirmations`, 'owner', {
        action: 'backup_target.delete',
        target: first.id,
        name: 'Backups-par',
      })
      .expect(400);
    expect(refused.body).toMatchObject({ code: 'confirmation_name_mismatch' });

    const held = await confirmation(first.id, 'backups-par');
    const last = await remove(first.id, held).expect(409);
    expect(last.body).toMatchObject({ code: 'backup_target_is_default' });
    // A confirmation is for one target, and works once.
    await remove(second.id, held).expect(400);
    const token = await confirmation(second.id, 'backups-cold');
    await remove(second.id, token).expect(204);
    await remove(second.id, token).expect(404);
    // Alone, the default goes: the refusal above did not spend its confirmation.
    await remove(first.id, held).expect(204);
    expect(await listed()).toEqual([]);
    expect(await stored((s) => s.identity(fixture.organizationId, first.id))).toBeUndefined();

    const events = await auditLog().findMany({
      where: { action: 'backup_target.removed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => event.metadata)).toEqual([
      expect.objectContaining({ name: 'backups-cold', confirmationId: expect.any(String) }),
      expect.objectContaining({ name: 'backups-par', bucket: 'acme-backups' }),
    ]);
  });

  it('stores a hybrid post-quantum key only, at its exact length', async () => {
    const { target } = await create();
    const set = (recipient: string) =>
      admin.query('UPDATE backup_targets SET recipient = $1 WHERE id = $2', [recipient, target.id]);
    const x25519 = await identityToRecipient(await generateX25519Identity());
    expect(x25519).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
    for (const recipient of [
      x25519,
      target.publicKey.slice(0, -1),
      target.publicKey.toUpperCase(),
      target.publicKey.replace('age1pq1', 'age1tag'),
      // Letters Bech32 leaves out.
      `age1pq1${'b'.repeat(1952)}`,
    ])
      await expect(set(recipient), recipient.slice(0, 12)).rejects.toMatchObject({
        code: '23514',
      });
    await expect(set(`${target.publicKey}q`)).rejects.toMatchObject({ code: '22001' });
    await set(target.publicKey);
  });

  it('bounds how many an organization has', async () => {
    const { target } = await create();
    for (let i = 1; i < MAX_BACKUP_TARGETS; i++)
      await admin.query(
        `INSERT INTO backup_targets SELECT gen_random_uuid(), organization_id, $1, endpoint, region,
           bucket, prefix, path_style, retention, false, access_key_hint, credentials_enc, version,
           recipient, identity_enc, tested_at, created_at, updated_at
         FROM backup_targets WHERE id = $2`,
        [`copy-${String(i)}`, target.id],
      );
    storage.tested.length = 0;
    const full = await fixture.post(path(), 'owner', body({ name: 'more' })).expect(409);
    expect(full.body).toMatchObject({ code: 'backup_target_limit_reached' });
    expect(storage.tested).toEqual([]);
  });

  it('keeps each secret to its own target, bucket and organization', async () => {
    const first = (await create()).target;
    const second = (await create({ name: 'backups-cold' })).target;
    const credentials = (id: string) => stored((s) => s.credentials(fixture.organizationId, id));
    const identity = (id: string) => stored((s) => s.identity(fixture.organizationId, id));
    // A row pointed at another bucket does not give its credentials.
    await admin.query(
      "UPDATE backup_targets SET endpoint = 'https://evil.example.com' WHERE id = $1",
      [first.id],
    );
    await expect(credentials(first.id)).rejects.toBeInstanceOf(ConflictError);
    // Nor does one that took another's values, or a public key that is not its own.
    await admin.query(
      `UPDATE backup_targets t SET identity_enc = o.identity_enc, recipient = o.recipient
       FROM backup_targets o WHERE t.id = $1 AND o.id = $2`,
      [second.id, first.id],
    );
    await expect(identity(second.id)).rejects.toBeInstanceOf(ConflictError);
    expect((await identity(first.id))?.expose()).toMatch(/^AGE-SECRET-KEY-PQ-1/);

    // Row security: another organization sees and changes nothing, with the runtime role.
    const runtime = new Client({ connectionString: fixture.databaseUrl });
    await runtime.connect();
    try {
      await runtime.query('SET ROLE shipkeep_runtime');
      await runtime.query('BEGIN');
      await runtime.query("SELECT set_config('app.org_id', $1, true)", [fixture.foreignId]);
      expect((await runtime.query('SELECT id FROM backup_targets')).rows).toEqual([]);
      expect((await runtime.query("UPDATE backup_targets SET name = 'x'")).rowCount).toBe(0);
      expect((await runtime.query('DELETE FROM backup_targets')).rowCount).toBe(0);
      await runtime.query('ROLLBACK');
    } finally {
      await runtime.end();
    }
  });
});
