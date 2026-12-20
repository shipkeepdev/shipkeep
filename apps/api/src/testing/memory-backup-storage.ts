import {
  type ArchivePlace,
  type BackupStorage,
  BackupStorageError,
} from '../modules/backups/application/ports';
import type { StorageFailure, StoredPart } from '../modules/backups/domain/backup-upload';
import type { ArchiveRange } from '../modules/backups/domain/restore';
import { Secret } from '@shipkeep/domain';

/** The calls that ask the storage something. */
export type StorageCall = Exclude<keyof BackupStorage, 'sign' | 'signRanges'>;

/**
 * A bucket in memory, with the uploads it never completed, for unit tests. `around` runs before
 * and after each call has had its effect: it may throw, as a connection that breaks does.
 */
export class MemoryBackupStorage implements BackupStorage {
  readonly unfinished = new Map<string, { key: string; parts: StoredPart[] }>();
  readonly archives = new Map<string, number>();
  readonly calls: StorageCall[] = [];
  around: (call: StorageCall, when: 'before' | 'after') => void = () => undefined;
  private next = 0;

  /** What a storage answers to every call, or to those named. */
  fail(failure: StorageFailure, ...calls: StorageCall[]): void {
    this.around = (call, when) => {
      if (when === 'before' && (calls.length === 0 || calls.includes(call)))
        throw new BackupStorageError(failure);
    };
  }

  /** What a server writes at the addresses signed for it. */
  write(uploadId: string, ...sizes: number[]): void {
    this.unfinished
      .get(uploadId)
      ?.parts.push(...sizes.map((bytes, index) => ({ number: index + 1, etag: '"e"', bytes })));
  }

  uploads({ key }: ArchivePlace): Promise<string[]> {
    return this.call('uploads', () =>
      [...this.unfinished].filter(([, upload]) => upload.key === key).map(([id]) => id),
    );
  }
  start({ key }: ArchivePlace): Promise<string> {
    return this.call('start', () => {
      const id = `upload-${String(++this.next)}`;
      this.unfinished.set(id, { key, parts: [] });
      return id;
    });
  }
  parts(_place: ArchivePlace, uploadId: string): Promise<StoredPart[] | undefined> {
    return this.call('parts', () => this.unfinished.get(uploadId)?.parts);
  }
  complete({ key }: ArchivePlace, uploadId: string, parts: readonly StoredPart[]): Promise<void> {
    return this.call('complete', () => {
      if (!this.unfinished.delete(uploadId)) throw new BackupStorageError('storage_refused');
      this.archives.set(
        key,
        parts.reduce((total, { bytes }) => total + bytes, 0),
      );
    });
  }
  abort(_place: ArchivePlace, uploadId: string): Promise<void> {
    return this.call('abort', () => {
      this.unfinished.delete(uploadId);
    });
  }
  size({ key }: ArchivePlace): Promise<number | undefined> {
    return this.call('size', () => this.archives.get(key));
  }
  remove({ key }: ArchivePlace): Promise<void> {
    return this.call('remove', () => {
      this.archives.delete(key);
    });
  }
  sign(
    { location, key }: ArchivePlace,
    uploadId: string,
    { first, count }: { readonly first: number; readonly count: number },
  ): ReturnType<BackupStorage['sign']> {
    return Promise.resolve(
      Array.from({ length: count }, (_, index) => {
        const number = first + index;
        const query = `partNumber=${String(number)}&uploadId=${uploadId}&X-Amz-Signature=fake`;
        const url = new Secret(`${location.endpoint}/${location.bucket}/${key}?${query}`);
        return { number, url };
      }),
    );
  }

  signRanges(
    { location, key }: ArchivePlace,
    ranges: readonly ArchiveRange[],
  ): ReturnType<BackupStorage['signRanges']> {
    const address = `${location.endpoint}/${location.bucket}/${key}`;
    return Promise.resolve(
      ranges.map(({ number, first, last }) => {
        const query = `range=${String(first)}-${String(last)}&X-Amz-Signature=fake`;
        return { number, url: new Secret(`${address}?${query}`) };
      }),
    );
  }

  private async call<T>(name: StorageCall, effect: () => T): Promise<T> {
    this.calls.push(name);
    await Promise.resolve();
    this.around(name, 'before');
    const answer = effect();
    this.around(name, 'after');
    return answer;
  }
}
