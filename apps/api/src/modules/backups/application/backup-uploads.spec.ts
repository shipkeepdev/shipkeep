import { Secret } from '@shipkeep/domain';

import { MemoryBackupStorage, type StorageCall } from '../../../testing/memory-backup-storage';
import { memoryOperations } from '../../../testing/memory-operations';
import type { OperationKind } from '../../operations/domain/external-operation';

import { BackupUploads, COMPLETION_PATIENCE_MS } from './backup-uploads';
import { BackupStorageError, type BackupTargetStore } from './ports';

const MiB = 2 ** 20;
const ORGANIZATION = '019d0000-0000-7000-8000-00000000000a';
const SUBJECT = {
  backupId: '019d0000-0000-7000-8000-00000000000b',
  targetId: '019d0000-0000-7000-8000-00000000000c',
  objectKey: 'shipkeep/databases/orders-db/archive.dump.age',
};
const SECRET = 'sk_test_fake_backup_secret';
const HALF_AN_HOUR = 31 * 60_000;

function setup() {
  const storage = new MemoryBackupStorage();
  const memory = memoryOperations();
  let target: object | undefined = {
    id: SUBJECT.targetId,
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'acme-backups',
    prefix: 'shipkeep/',
    pathStyle: true,
    retention: 'shipkeep',
  };
  const uploads = new BackupUploads(
    storage,
    {
      find: () => Promise.resolve(target),
      credentials: () =>
        Promise.resolve(target && { accessKeyId: 'FAKEKEY', secretAccessKey: new Secret(SECRET) }),
    } as unknown as BackupTargetStore,
    { runTenant: (_organization, work) => work() },
    memory.operations,
  );
  uploads.onModuleInit();

  // What a control plane that is killed does: nothing more, its claim included.
  let killed = false;
  for (const [name, method] of Object.entries(memory.store) as [string, unknown][])
    if (typeof method === 'function')
      Object.assign(memory.store, {
        [name]: (...input: unknown[]) =>
          killed
            ? Promise.reject(new Error('killed'))
            : (method as (...input: unknown[]) => unknown)(...input),
      });
  let now = Date.now();
  const clock = () => new Date(now);
  const run = (id: string) => memory.operations.run(ORGANIZATION, id, clock);
  return {
    storage,
    memory,
    run,
    begin: (kind: OperationKind, more: object = {}) =>
      memory.operations.begin(
        {
          organizationId: ORGANIZATION,
          kind,
          applicationId: null,
          intent: { ...SUBJECT, ...more },
        },
        clock(),
      ),
    change: (changes: object | undefined) => {
      target = changes && { ...target, ...changes };
    },
    later: (ms: number) => (now += ms),
    /** Kills the control plane at that moment of that call; it starts again once the claim ended. */
    killAt: (call: StorageCall, when: 'before' | 'after') => {
      storage.around = (asked, moment) => {
        if (asked !== call || moment !== when) return;
        killed = true;
        throw new Error('killed');
      };
    },
    restart: () => {
      killed = false;
      storage.around = () => undefined;
      now += HALF_AN_HOUR;
    },
    audited: () =>
      memory.events.map(({ type, payload }) => [type, payload['step'], payload['reason']]),
  };
}
const started = async (fixture: ReturnType<typeof setup>) => {
  const { result } = await fixture.run(await fixture.begin('backup_upload_start'));
  return (result as { uploadId: string }).uploadId;
};
const sent = (uploadId: string) => ({
  uploadId,
  parts: 2,
  partSizeBytes: 16 * MiB,
  sizeBytes: 16 * MiB + 5,
});

describe('the upload of a backup, as external operations', () => {
  it('is started, completed and audited once, without a secret in what is kept', async () => {
    const fixture = setup();
    const uploadId = await started(fixture);
    fixture.storage.write(uploadId, 16 * MiB, 5);
    const completion = await fixture.run(
      await fixture.begin('backup_upload_completion', sent(uploadId)),
    );
    expect(completion).toMatchObject({ state: 'completed', result: { completed: true } });
    expect(fixture.storage.archives.get(SUBJECT.objectKey)).toBe(16 * MiB + 5);
    expect(fixture.storage.unfinished.size).toBe(0);
    expect(fixture.audited()).toEqual([
      ['backup.upload_started', undefined, undefined],
      ['backup.upload_completed', undefined, undefined],
    ]);
    const kept = JSON.stringify([...fixture.memory.rows.values(), ...fixture.memory.events]);
    expect(kept).not.toContain(SECRET);
    expect(kept).not.toContain('X-Amz');
    // The upload's id stays with the operations.
    expect(JSON.stringify(fixture.memory.events)).not.toContain(uploadId);
  });

  it('never completes an upload that is not what the server says it sent', async () => {
    for (const parts of [[16 * MiB], [16 * MiB, 5, 5], [16 * MiB, 6], [16 * MiB - 1, 6], []]) {
      const fixture = setup();
      const uploadId = await started(fixture);
      fixture.storage.write(uploadId, ...parts);
      const { result } = await fixture.run(
        await fixture.begin('backup_upload_completion', sent(uploadId)),
      );
      expect(result, String(parts)).toEqual({ failure: 'archive_mismatch' });
      expect(fixture.storage.calls).not.toContain('complete');
      expect(fixture.audited().at(-1)).toEqual([
        'backup.upload_failed',
        'completion',
        'archive_mismatch',
      ]);
    }
  });

  it('finds another archive in its place', async () => {
    const fixture = setup();
    const uploadId = await started(fixture);
    fixture.storage.write(uploadId, 16 * MiB, 5);
    fixture.storage.unfinished.delete(uploadId);
    fixture.storage.archives.set(SUBJECT.objectKey, 12);
    const { result } = await fixture.run(
      await fixture.begin('backup_upload_completion', sent(uploadId)),
    );
    expect(result).toEqual({ failure: 'archive_mismatch' });
  });

  it('asks three times for an upload, and waits an hour to complete one', async () => {
    const fixture = setup();
    const id = await fixture.begin('backup_upload_start');
    fixture.storage.fail('storage_unreachable');
    for (let attempt = 1; attempt < 3; attempt++)
      await expect(fixture.run(id)).rejects.toThrow(BackupStorageError);
    expect((await fixture.run(id)).result).toEqual({ failure: 'storage_unreachable' });

    fixture.storage.around = () => undefined;
    const uploadId = await started(fixture);
    fixture.storage.write(uploadId, 16 * MiB, 5);
    const completion = await fixture.begin('backup_upload_completion', sent(uploadId));
    fixture.storage.fail('storage_unreachable');
    for (let attempt = 0; attempt < 10; attempt++)
      await expect(fixture.run(completion)).rejects.toThrow(BackupStorageError);
    const row = fixture.memory.rows.get(completion);
    if (!row) throw new Error('no operation');
    fixture.memory.rows.set(completion, {
      ...row,
      createdAt: new Date(Date.now() - COMPLETION_PATIENCE_MS),
    });
    expect((await fixture.run(completion)).result).toEqual({ failure: 'storage_unreachable' });
  });

  it('takes a refusal for an answer at once', async () => {
    for (const failure of [
      'storage_refused',
      'storage_full',
      'storage_untrusted',
      'storage_address_refused',
    ] as const) {
      const fixture = setup();
      fixture.storage.fail(failure);
      const { result } = await fixture.run(await fixture.begin('backup_upload_start'));
      expect(result).toEqual({ failure });
      expect(fixture.audited()).toEqual([['backup.upload_failed', 'start', failure]]);
    }
  });

  it('keeps a completed backup whose stray upload cannot be listed', async () => {
    const fixture = setup();
    const uploadId = await started(fixture);
    fixture.storage.write(uploadId, 16 * MiB, 5);
    fixture.storage.fail('storage_refused', 'uploads');
    const { result } = await fixture.run(
      await fixture.begin('backup_upload_completion', sent(uploadId)),
    );
    expect(result).toEqual({ completed: true });
  });

  it('waits an hour for the stray of a completed backup, and no longer', async () => {
    const fixture = setup();
    const uploadId = await started(fixture);
    fixture.storage.write(uploadId, 16 * MiB, 5);
    const completion = await fixture.begin('backup_upload_completion', sent(uploadId));
    fixture.storage.fail('storage_unreachable', 'uploads');
    await expect(fixture.run(completion)).rejects.toThrow(BackupStorageError);
    const row = fixture.memory.rows.get(completion);
    if (!row) throw new Error('no operation');
    fixture.memory.rows.set(completion, {
      ...row,
      createdAt: new Date(Date.now() - COMPLETION_PATIENCE_MS),
    });
    // The archive is there, whole: that a storage does not list its uploads changes nothing to it.
    expect((await fixture.run(completion)).result).toEqual({ completed: true });
  });

  it('leaves nothing of an attempt: neither its uploads nor its archive', async () => {
    const fixture = setup();
    await started(fixture);
    await started(fixture);
    fixture.storage.archives.set(SUBJECT.objectKey, 5);
    fixture.storage.archives.set('another/key', 5);
    const id = await fixture.begin('backup_removal');
    // For as long as the storage does not let it.
    for (const call of ['uploads', 'abort', 'size', 'remove'] as const)
      for (const failure of ['storage_unreachable', 'storage_refused'] as const) {
        fixture.storage.fail(failure, call);
        await expect(fixture.run(id)).rejects.toThrow(BackupStorageError);
      }
    fixture.storage.around = () => undefined;
    expect((await fixture.run(id)).result).toEqual({ removed: true });
    expect(fixture.storage.unfinished.size).toBe(0);
    expect([...fixture.storage.archives.keys()]).toEqual(['another/key']);
    expect(fixture.audited().at(-1)?.[0]).toBe('backup.upload_removed');
  });

  it('says what stays: when the bucket keeps it, or the target is gone', async () => {
    const fixture = setup();
    fixture.storage.archives.set(SUBJECT.objectKey, 5);
    fixture.change({ retention: 'bucket' });
    fixture.storage.fail('storage_refused', 'remove');
    expect((await fixture.run(await fixture.begin('backup_removal'))).result).toEqual({
      removed: false,
    });
    fixture.change(undefined);
    expect((await fixture.run(await fixture.begin('backup_removal'))).result).toEqual({
      removed: false,
    });
    expect((await fixture.run(await fixture.begin('backup_upload_start'))).result).toEqual({
      failure: 'target_removed',
    });
    expect(fixture.audited().map(([type]) => type)).toEqual([
      'backup.upload_left',
      'backup.upload_left',
      'backup.upload_failed',
    ]);
  });

  describe('when the control plane is killed', () => {
    const moments = (['before', 'after'] as const).flatMap((when) =>
      (['uploads', 'start', 'parts', 'complete', 'size', 'abort', 'remove'] as const).map(
        (call) => [when, call] as const,
      ),
    );
    it.each(moments)('%s %s, it ends as if nothing had happened', async (when, call) => {
      const fixture = setup();
      /** Runs an operation through a kill at that moment, when it comes to it. */
      const through = async (id: string) => {
        fixture.killAt(call, when);
        const survived = await fixture.run(id).catch(() => undefined);
        if (survived) return survived;
        fixture.restart();
        return fixture.run(id);
      };
      const start = await through(await fixture.begin('backup_upload_start'));
      const { uploadId } = start.result as { uploadId: string };
      expect(fixture.storage.unfinished.size).toBe(1);
      fixture.storage.write(uploadId, 16 * MiB, 5);
      const completion = await through(
        await fixture.begin('backup_upload_completion', sent(uploadId)),
      );
      expect(completion.result).toEqual({ completed: true });
      expect([...fixture.storage.archives]).toEqual([[SUBJECT.objectKey, 16 * MiB + 5]]);
      expect(fixture.storage.unfinished.size).toBe(0);
      // Then one that failed, with an upload and an archive.
      fixture.storage.around = () => undefined;
      await started(fixture);
      const removal = await through(await fixture.begin('backup_removal'));
      expect(removal.result).toEqual({ removed: true });
      expect(fixture.storage.archives.size).toBe(0);
      expect(fixture.storage.unfinished.size).toBe(0);
      // Each audited once.
      expect(fixture.audited().map(([type]) => type)).toEqual([
        'backup.upload_started',
        'backup.upload_completed',
        'backup.upload_started',
        'backup.upload_removed',
      ]);
    });
  });
});
