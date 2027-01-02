import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { integrationApp } from '../../testing/integration-app';
import type { AppConfig } from '../config/app-config';
import { DATA_KEY_STORE, type DataKeyStore } from '../crypto/data-key-store';
import { EnvelopeService } from '../crypto/envelope.service';

import { readKek } from './instance-backup';
import { KeyRotationRefusal, rotateKek } from './rotate-kek';

const NOW = new Date('2027-01-02T10:20:30Z');
const KEPT = 'kek.before-rotation-20270102102030';
const value = Buffer.from('fake-secret-value');

describe('the rotation of the key-encryption key with PostgreSQL (SPEC section 9)', () => {
  let fixture: Awaited<ReturnType<typeof integrationApp>>;
  let store: DataKeyStore;
  let admin: Client;
  let directory: string;
  let path: string;
  let first: Buffer;

  /** A control plane that starts now: what it knows of the keys is what it finds. */
  const started = async () => {
    const service = new EnvelopeService({ get: () => path } as unknown as AppConfig, store);
    await service.onModuleInit();
    return service;
  };
  const files = async () => (await readdir(directory)).sort();
  const versions = async () =>
    (
      await admin.query<{ kek_version: number }>(
        'SELECT DISTINCT kek_version FROM data_encryption_keys ORDER BY 1',
      )
    ).rows.map((row) => row.kek_version);

  beforeAll(async () => {
    fixture = await integrationApp();
    store = fixture.app.get<DataKeyStore>(DATA_KEY_STORE);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM data_encryption_keys');
    directory = await mkdtemp(join(tmpdir(), 'shipkeep-rotate-'));
    path = join(directory, 'kek');
    first = randomBytes(32);
    await writeFile(path, first, { mode: 0o400 });
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('puts every data key under a new key, and what they encrypt is read as before', async () => {
    const before = await started();
    const blobs = new Map<string, Buffer>();
    for (const scope of ['environment:a', 'organization:b', 'installation'])
      blobs.set(scope, await before.encryptFor(scope, 'secret:A:1', value));

    expect(await rotateKek(path, admin, NOW)).toEqual({
      version: 2,
      dataKeys: 3,
      finished: false,
      kept: join(directory, KEPT),
    });
    expect(await versions()).toEqual([2]);
    expect(await files()).toEqual(['kek', KEPT]);
    expect(await readFile(join(directory, KEPT))).toEqual(first);
    expect(await readFile(path)).not.toEqual(first);

    const after = await started();
    for (const [scope, blob] of blobs)
      expect(await after.decryptFor(scope, 'secret:A:1', blob)).toEqual(value);
    await after.encryptFor('environment:new', 'secret:A:1', value);
    expect(await versions()).toEqual([2]);
    const { rows } = await admin.query(
      `SELECT organization_id, actor_kind, metadata FROM audit_events WHERE action = 'encryption_key.rotated'`,
    );
    expect(rows).toEqual([
      { organization_id: null, actor_kind: 'operator', metadata: { version: 2, dataKeys: 3 } },
    ]);

    // Once more: each rotation is a version of its own.
    await rotateKek(path, admin, new Date(NOW.getTime() + 60_000));
    expect(await versions()).toEqual([3]);
    const blob = blobs.get('environment:a') ?? Buffer.alloc(0);
    expect(await (await started()).decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
  });

  it('is found by a control plane when it was cut short once the data keys had changed', async () => {
    const blob = await (await started()).encryptFor('environment:a', 'secret:A:1', value);
    await rotateKek(path, admin, NOW);
    // As the files were just before the new key took its place.
    const second = await readFile(path);
    await rename(path, `${path}.next`);
    await rename(join(directory, KEPT), path);

    const between = await started();
    expect(await between.decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
    await between.encryptFor('environment:b', 'secret:A:1', value);
    // An archive would hold the key that opens nothing.
    await expect(readKek(path)).rejects.toThrow(/rotation .* was cut short/);

    expect(await rotateKek(path, admin, NOW)).toMatchObject({
      version: 2,
      dataKeys: 2,
      finished: true,
    });
    expect(await readFile(path)).toEqual(second);
    expect(await files()).toEqual(['kek', KEPT]);
    expect(new Uint8Array(second)).toEqual(await readKek(path));
  });

  it('goes on with the key it had made when it was cut short before that', async () => {
    const blob = await (await started()).encryptFor('environment:a', 'secret:A:1', value);
    const second = randomBytes(32);
    await writeFile(`${path}.next`, second, { mode: 0o400 });
    expect(await (await started()).decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
    expect(await rotateKek(path, admin, NOW)).toMatchObject({ version: 2, finished: false });
    expect(await readFile(path)).toEqual(second);
    expect(await (await started()).decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
  });

  it('changes nothing when the key of this server is not the one of the database', async () => {
    await (await started()).encryptFor('environment:a', 'secret:A:1', value);
    await chmod(path, 0o600);
    await writeFile(path, randomBytes(32));
    await expect(rotateKek(path, admin, NOW)).rejects.toThrow(KeyRotationRefusal);
    expect(await versions()).toEqual([1]);
    expect(await files()).toEqual(['kek']);
    // A key that an earlier rotation left stays: data keys may be under it alone.
    await writeFile(`${path}.next`, randomBytes(32), { mode: 0o400 });
    await expect(rotateKek(path, admin, NOW)).rejects.toThrow(KeyRotationRefusal);
    await writeFile(`${path}.next.damaged`, 'x');
    await rename(`${path}.next.damaged`, `${path}.next`);
    await chmod(`${path}.next`, 0o400);
    await expect(rotateKek(path, admin, NOW)).rejects.toThrow(/32 raw bytes/);
    expect(await files()).toEqual(['kek', 'kek.next']);
    expect(await versions()).toEqual([1]);
  });

  it('refuses a data key from a control plane that still runs with the key before', async () => {
    const running = await started();
    const blob = await running.encryptFor('environment:a', 'secret:A:1', value);
    await rotateKek(path, admin, NOW);
    // What it had opened goes on. What it would add under the key that is gone is refused.
    expect(await running.decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
    await expect(running.encryptFor('environment:b', 'secret:A:1', value)).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'encryption_key_replaced',
    });
    // Nor does it read one that the next control plane added.
    const added = await (await started()).encryptFor('environment:c', 'secret:A:1', value);
    await expect(running.decryptFor('environment:c', 'secret:A:1', added)).rejects.toMatchObject({
      code: 'encryption_key_replaced',
    });
    expect(await versions()).toEqual([2]);
  });

  it('is waited for by a data key added meanwhile, which is then refused', async () => {
    await (await started()).encryptFor('environment:a', 'secret:A:1', value);
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE data_encryption_keys IN EXCLUSIVE MODE');
    let ended = false;
    const added = store
      .insert({
        id: uuidv7(),
        scope: 'environment:late',
        wrappedKey: randomBytes(61),
        kekVersion: 1,
      })
      .then(
        () => 'added',
        () => 'refused',
      )
      .finally(() => {
        ended = true;
      });
    await vi.waitFor(
      async () => {
        const { rowCount } = await admin.query(
          `SELECT 1 FROM pg_locks WHERE relation = 'data_encryption_keys'::regclass AND NOT granted`,
        );
        expect(rowCount).toBe(1);
      },
      { timeout: 10_000, interval: 20 },
    );
    expect(ended).toBe(false);
    await admin.query('UPDATE data_encryption_keys SET kek_version = 2');
    await admin.query('COMMIT');
    expect(await added).toBe('refused');
    expect(await versions()).toEqual([2]);
  });

  it('has nothing to encrypt again in an installation that holds no secret yet', async () => {
    expect(await rotateKek(path, admin, NOW)).toMatchObject({ version: 1, dataKeys: 0 });
    const service = await started();
    const blob = await service.encryptFor('environment:a', 'secret:A:1', value);
    expect(await (await started()).decryptFor('environment:a', 'secret:A:1', blob)).toEqual(value);
  });
});
