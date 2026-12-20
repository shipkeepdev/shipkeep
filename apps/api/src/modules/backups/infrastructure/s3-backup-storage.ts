import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  type S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Secret } from '@shipkeep/domain';

import {
  type GuardedFailure,
  GuardedHttpsError,
  type GuardedTransport,
} from '../../../platform/net/guarded-https';
import { type ArchivePlace, type BackupStorage, BackupStorageError } from '../application/ports';
import {
  isUploadId,
  MAX_PARTS,
  type StorageFailure,
  type StoredPart,
} from '../domain/backup-upload';
import type { ArchiveRange } from '../domain/restore';

import { s3Connection } from './s3-connection';

const UNREACHED: Readonly<Record<GuardedFailure, StorageFailure>> = {
  url: 'storage_address_refused',
  address: 'storage_address_refused',
  certificate: 'storage_untrusted',
  timeout: 'storage_unreachable',
  unreachable: 'storage_unreachable',
  size: 'storage_unreachable',
};
const ETAG = /^[!-~]{1,256}$/;

/**
 * The uploads of backups on an S3-compatible storage (ADR 0038, section 6). Every request goes
 * through the guarded transport, as the test of the target does. `patient` waits longer, for a
 * completion alone: a storage puts up to 10,000 parts together before it answers.
 */
export class S3BackupStorage implements BackupStorage {
  constructor(
    private readonly transport: GuardedTransport,
    private readonly patient: GuardedTransport = transport,
  ) {}

  uploads(place: ArchivePlace, signal: AbortSignal): Promise<string[]> {
    return this.ask(place, async (s3, object, orMissing) => {
      const list = new ListMultipartUploadsCommand({ Bucket: object.Bucket, Prefix: object.Key });
      const answer = await s3.send(list, { abortSignal: signal }).catch(orMissing);
      return (answer?.Uploads ?? [])
        .filter(({ Key }) => Key === object.Key)
        .map(({ UploadId }) => UploadId)
        .filter(isUploadId);
    });
  }

  start(place: ArchivePlace, signal: AbortSignal): Promise<string> {
    return this.ask(place, async (s3, object) => {
      const { UploadId } = await s3.send(
        new CreateMultipartUploadCommand({ ...object, ContentType: 'application/octet-stream' }),
        { abortSignal: signal },
      );
      if (!isUploadId(UploadId)) throw new BackupStorageError('storage_refused');
      return UploadId;
    });
  }

  parts(
    place: ArchivePlace,
    uploadId: string,
    signal: AbortSignal,
  ): Promise<StoredPart[] | undefined> {
    return this.ask(place, async (s3, object, orMissing) => {
      const parts: StoredPart[] = [];
      for (;;) {
        const after = parts.at(-1)?.number ?? 0;
        const list = new ListPartsCommand({
          ...object,
          UploadId: uploadId,
          ...(after ? { PartNumberMarker: String(after) } : {}),
        });
        const page = await s3.send(list, { abortSignal: signal }).catch(orMissing);
        if (!page) return undefined;
        let previous = after;
        for (const { PartNumber: number = 0, ETag: etag = '', Size } of page.Parts ?? []) {
          // In their order: a list that never ends stops at the first part it repeats.
          if (number <= previous || number > MAX_PARTS || !ETAG.test(etag))
            throw new BackupStorageError('storage_refused');
          parts.push({ number, etag, bytes: Size ?? -1 });
          previous = number;
        }
        if (!page.IsTruncated || previous === after) return parts;
      }
    });
  }

  complete(
    place: ArchivePlace,
    uploadId: string,
    parts: readonly StoredPart[],
    signal: AbortSignal,
  ): Promise<void> {
    return this.ask(
      place,
      async (s3, object) => {
        await s3.send(
          new CompleteMultipartUploadCommand({
            ...object,
            UploadId: uploadId,
            MultipartUpload: {
              Parts: parts.map(({ number, etag }) => ({ PartNumber: number, ETag: etag })),
            },
          }),
          { abortSignal: signal },
        );
      },
      this.patient,
    );
  }

  abort(place: ArchivePlace, uploadId: string, signal: AbortSignal): Promise<void> {
    return this.ask(place, async (s3, object, orMissing) => {
      const abort = new AbortMultipartUploadCommand({ ...object, UploadId: uploadId });
      await s3.send(abort, { abortSignal: signal }).catch(orMissing);
    });
  }

  size(place: ArchivePlace, signal: AbortSignal): Promise<number | undefined> {
    return this.ask(place, async (s3, object, orMissing) => {
      const head = new HeadObjectCommand(object);
      return (await s3.send(head, { abortSignal: signal }).catch(orMissing))?.ContentLength;
    });
  }

  remove(place: ArchivePlace, signal: AbortSignal): Promise<void> {
    return this.ask(place, async (s3, object, orMissing) => {
      await s3.send(new DeleteObjectCommand(object), { abortSignal: signal }).catch(orMissing);
    });
  }

  sign(
    place: ArchivePlace,
    uploadId: string,
    { first, count }: { readonly first: number; readonly count: number },
    validForSeconds: number,
  ): Promise<{ readonly number: number; readonly url: Secret }[]> {
    return this.ask(place, (s3, object) =>
      Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const number = first + index;
          const part = new UploadPartCommand({ ...object, UploadId: uploadId, PartNumber: number });
          const url = await getSignedUrl(s3, part, { expiresIn: validForSeconds });
          return { number, url: new Secret(url) };
        }),
      ),
    );
  }

  signRanges(
    place: ArchivePlace,
    ranges: readonly ArchiveRange[],
    validForSeconds: number,
  ): Promise<{ readonly number: number; readonly url: Secret }[]> {
    return this.ask(place, (s3, object) =>
      Promise.all(
        ranges.map(async ({ number, first, last }) => {
          // The range is one of the headers it signs: the storage refuses any other with it.
          const Range = `bytes=${String(first)}-${String(last)}`;
          const url = await getSignedUrl(s3, new GetObjectCommand({ ...object, Range }), {
            expiresIn: validForSeconds,
          });
          return { number, url: new Secret(url) };
        }),
      ),
    );
  }

  /** `orMissing` turns a 404 into nothing: there is no such upload, archive or bucket. */
  private async ask<T>(
    { location, credentials, key }: ArchivePlace,
    work: (
      s3: S3Client,
      object: { readonly Bucket: string; readonly Key: string },
      orMissing: (error: unknown) => undefined,
    ) => Promise<T>,
    transport = this.transport,
  ): Promise<T> {
    const { s3, last } = s3Connection(transport, location, credentials);
    try {
      return await work(s3, { Bucket: location.bucket, Key: key }, (error) => {
        if (last.status !== 404) throw error;
        return undefined;
      });
    } catch (error: unknown) {
      if (error instanceof BackupStorageError) throw error;
      throw new BackupStorageError(failureOf(error, last.status));
    } finally {
      s3.destroy();
    }
  }
}

/** From the status and the storage's error code alone, as the agent reads them: never its text. */
function failureOf(error: unknown, status: number | undefined): StorageFailure {
  if (error instanceof GuardedHttpsError) return UNREACHED[error.failure];
  const code = error instanceof S3ServiceException ? error.name : '';
  if (status === 507 || /QuotaExceeded|StorageFull/.test(code)) return 'storage_full';
  // An error inside a 200 is how S3 ends a completion that failed on its side.
  const passing = status === undefined || status < 300 || status === 408 || status === 429;
  return passing || status >= 500 ? 'storage_unreachable' : 'storage_refused';
}
