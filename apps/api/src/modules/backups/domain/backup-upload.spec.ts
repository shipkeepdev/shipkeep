import { ofDatabase, ofVolume } from './backup';
import {
  archiveKey,
  MAX_PARTS,
  PART_SIZE,
  partSize,
  partsMatch,
  uploadCompleted,
  uploadCompletion,
  uploadRemoved,
  uploadStarted,
  uploadSubject,
} from './backup-upload';

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const SUBJECT = {
  backupId: '019d0000-0000-7000-8000-00000000000b',
  targetId: '019d0000-0000-7000-8000-00000000000c',
  objectKey: 'shipkeep/databases/orders-db/archive.dump.age',
};

describe('the parts of a backup', () => {
  it('has the smallest parts in which twice what is expected fits', () => {
    expect(partSize(0)).toBe(16 * MiB);
    expect(partSize(10 * GiB)).toBe(16 * MiB);
    expect(partSize(78 * GiB)).toBe(16 * MiB);
    expect(partSize(100 * GiB)).toBe(21 * MiB);
    expect(partSize(1024 * GiB)).toBe(64 * MiB);
    for (const bytes of [1, GiB, 79 * GiB, 200 * GiB, 312 * GiB]) {
      const size = partSize(bytes);
      expect(size % MiB).toBe(0);
      expect(size).toBeGreaterThanOrEqual(PART_SIZE.min);
      expect(size * MAX_PARTS).toBeGreaterThanOrEqual(2 * bytes);
    }
  });

  it('matches what the server sent only part by part', () => {
    const part = (number: number, bytes: number) => ({ number, bytes, etag: '"e"' });
    const sent = { parts: 3, partSizeBytes: 16 * MiB, sizeBytes: 32 * MiB + 5 };
    const whole = [part(1, 16 * MiB), part(2, 16 * MiB), part(3, 5)];
    expect(partsMatch(whole, sent)).toBe(true);
    expect(partsMatch(whole.slice(0, 2), sent)).toBe(false);
    expect(partsMatch([...whole, part(4, 1)], sent)).toBe(false);
    expect(partsMatch([], { ...sent, parts: 1, sizeBytes: 1 })).toBe(false);
    // The total alone would accept these.
    expect(partsMatch([part(1, 16 * MiB), part(3, 16 * MiB), part(4, 5)], sent)).toBe(false);
    expect(partsMatch([part(1, 16 * MiB - 1), part(2, 16 * MiB + 1), part(3, 5)], sent)).toBe(
      false,
    );
    expect(partsMatch(whole, { ...sent, sizeBytes: sent.sizeBytes + 1 })).toBe(false);
  });
});

describe('the name of an archive', () => {
  it('says what it holds and when, and is the attempt’s own', () => {
    const archive = {
      prefix: 'shipkeep/production/',
      of: ofDatabase({
        databaseId: SUBJECT.targetId,
        databaseName: 'orders-db',
        engine: 'postgresql',
        major: '18',
        cpuMillis: 1000,
        memoryBytes: 2 ** 30,
      }),
      backupId: SUBJECT.backupId,
      attempt: 1,
      createdAt: new Date('2026-12-19T12:30:05.123Z'),
    };
    const key = archiveKey(archive);
    expect(key).toBe(
      `shipkeep/production/databases/orders-db-${SUBJECT.targetId}/20261219T123005Z-${SUBJECT.backupId}-1.dump.age`,
    );
    expect(archiveKey({ ...archive, attempt: 2 })).not.toBe(key);
    expect(uploadSubject({ ...SUBJECT, objectKey: key })).toBeDefined();
    expect(archiveKey({ ...archive, prefix: '' })).toMatch(/^databases\//);

    const volume = { applicationId: null, volumeId: SUBJECT.targetId, pause: false };
    for (const [applicationName, folder] of [
      ['files', 'files-uploads'],
      [null, 'uploads'],
    ] as const) {
      const of = ofVolume({ ...volume, applicationName, volumeName: 'uploads' });
      const named = archiveKey({ ...archive, of });
      expect(named).toBe(
        `shipkeep/production/volumes/${folder}-${SUBJECT.targetId}/20261219T123005Z-${SUBJECT.backupId}-1.tar.age`,
      );
      expect(uploadSubject({ ...SUBJECT, objectKey: named })).toBeDefined();
    }
  });
});

describe('what an operation on an upload stores', () => {
  const completion = {
    ...SUBJECT,
    uploadId: 'upload/1+2=',
    parts: 2,
    partSizeBytes: 16 * MiB,
    sizeBytes: 17 * MiB,
  };

  it('reads back what it wrote, and nothing beside it', () => {
    expect(uploadSubject({ ...SUBJECT, secret: 'x' })).toEqual(SUBJECT);
    expect(uploadCompletion({ ...completion, url: 'https://x' })).toEqual(completion);
    expect(uploadStarted({ uploadId: 'id', more: 1 })).toEqual({ uploadId: 'id' });
    expect(uploadStarted({ failure: 'storage_refused' })).toEqual({ failure: 'storage_refused' });
    expect(uploadCompleted({ completed: true })).toEqual({ completed: true });
    expect(uploadCompleted({ failure: 'archive_mismatch' })).toEqual({
      failure: 'archive_mismatch',
    });
    expect(uploadRemoved({ removed: false })).toEqual({ removed: false });
  });

  it('refuses anything else', () => {
    for (const bad of [
      null,
      'text',
      {},
      { ...SUBJECT, backupId: 'x' },
      { ...SUBJECT, targetId: undefined },
      { ...SUBJECT, objectKey: '/absolute' },
      { ...SUBJECT, objectKey: 'a/../b' },
      { ...SUBJECT, objectKey: 'a//b' },
      { ...SUBJECT, objectKey: 'a/.hidden/b' },
      { ...SUBJECT, objectKey: 'a b' },
      { ...SUBJECT, objectKey: 'a?uploadId=1' },
      { ...SUBJECT, objectKey: 'a'.repeat(1025) },
    ])
      expect(uploadSubject(bad), JSON.stringify(bad)).toBeUndefined();
    for (const bad of [
      { ...completion, uploadId: '' },
      { ...completion, uploadId: 'a b' },
      { ...completion, uploadId: 'a\n' },
      { ...completion, uploadId: 'a'.repeat(1025) },
      { ...completion, parts: 0 },
      { ...completion, parts: 10_001 },
      { ...completion, parts: 1.5 },
      { ...completion, sizeBytes: -1 },
      { ...completion, sizeBytes: '5' },
      { ...completion, partSizeBytes: 65 * MiB },
    ])
      expect(uploadCompletion(bad), JSON.stringify(bad)).toBeUndefined();
    expect(uploadStarted({ failure: 'AccessDenied: key AKIA' })).toBeUndefined();
    expect(uploadCompleted({ completed: 'yes' })).toBeUndefined();
    expect(uploadRemoved({})).toBeUndefined();
  });
});
