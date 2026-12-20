import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:https';

import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Secret } from '@shipkeep/domain';

import { GuardedHttps } from '../../platform/net/guarded-https';
import { httpsFront } from '../../testing/https-front';
import { s3Storage } from '../../testing/s3-storage';

import { type ArchivePlace, BackupStorageError } from './application/ports';
import { partsMatch, type StorageFailure } from './domain/backup-upload';
import { S3BackupStorage } from './infrastructure/s3-backup-storage';

const MiB = 2 ** 20;
const soon = () => AbortSignal.timeout(10_000);

/** ADR 0038, M5.2d: what the control plane does to a backup's upload, on a real S3 storage. */
describe('the uploads of backups on a real storage', () => {
  let service: Awaited<ReturnType<typeof s3Storage>>;
  let front: Awaited<ReturnType<typeof httpsFront>>;
  let storage: S3BackupStorage;
  let place: ArchivePlace;
  let direct: S3Client;

  beforeAll(async () => {
    service = await s3Storage(`shipkeep-backups-${randomBytes(4).toString('hex')}`);
    const { env } = service;
    front = await httpsFront(env['SHIPKEEP_BACKUP_S3_ENDPOINT'] ?? '');
    storage = new S3BackupStorage(
      new GuardedHttps({
        allows: (address) => address === '127.0.0.1',
        resolve: (_host, _options, callback) => {
          callback(null, [{ address: '127.0.0.1', family: 4 }]);
        },
        ca: front.ca,
      }),
    );
    place = {
      location: {
        endpoint: front.url,
        region: 'us-east-1',
        bucket: env['SHIPKEEP_BACKUP_S3_BUCKET'] ?? '',
        prefix: 'shipkeep/',
        pathStyle: true,
      },
      credentials: {
        accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'] ?? '',
        secretAccessKey: new Secret(env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'] ?? ''),
      },
      key: '',
    };
    direct = new S3Client({
      region: 'us-east-1',
      endpoint: env['SHIPKEEP_BACKUP_S3_ENDPOINT'],
      forcePathStyle: true,
      credentials: {
        accessKeyId: place.credentials.accessKeyId,
        secretAccessKey: place.credentials.secretAccessKey.expose(),
      },
    });
  });
  afterAll(async () => {
    direct.destroy();
    await front.stop();
    await service.stop();
  });
  beforeEach(() => {
    front.intercept(undefined);
    front.requests.length = 0;
    place = { ...place, key: `shipkeep/databases/${randomBytes(4).toString('hex')}/a.dump.age` };
  });

  /** Writes a part at its signed address, as a server does: with no credential of the bucket. */
  async function put(address: Secret, body: Buffer): Promise<number> {
    const url = new URL(address.expose());
    return new Promise((resolve, reject) => {
      request(
        {
          host: '127.0.0.1',
          servername: 'localhost',
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: 'PUT',
          ca: front.ca,
          headers: {
            host: url.host,
            'content-length': body.length,
            'content-md5': createHash('md5').update(body).digest('base64'),
          },
        },
        (response) => {
          response.resume().on('end', () => {
            resolve(response.statusCode ?? 0);
          });
        },
      )
        .on('error', reject)
        .end(body);
    });
  }
  /** Reads at a signed address, with the range asked for. */
  async function get(address: Secret, range?: string): Promise<{ status: number; body: Buffer }> {
    const url = new URL(address.expose());
    return new Promise((resolve, reject) => {
      request(
        {
          host: '127.0.0.1',
          servername: 'localhost',
          port: url.port,
          path: `${url.pathname}${url.search}`,
          ca: front.ca,
          headers: { host: url.host, ...(range ? { range } : {}) },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response
            .on('data', (chunk: Buffer) => chunks.push(chunk))
            .on('error', reject)
            .on('end', () => {
              resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) });
            });
        },
      )
        .on('error', reject)
        .end();
    });
  }
  async function failure(work: Promise<unknown>): Promise<StorageFailure | undefined> {
    const error = await work.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (error === undefined) return undefined;
    expect(error).toBeInstanceOf(BackupStorageError);
    // One fixed word: nothing the storage said, no credential, no address.
    expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toMatch(
      /AKIALEAK|testsecret|testaccess|localhost|uploadId/,
    );
    return (error as BackupStorageError).failure;
  }

  it('takes the parts written at signed addresses, and puts them together', async () => {
    const id = await storage.start(place, soon());
    expect(await storage.uploads(place, soon())).toEqual([id]);
    const signed = await storage.sign(place, id, { first: 1, count: 2 }, 900);
    expect(signed.map(({ number }) => number)).toEqual([1, 2]);
    for (const { url, number } of signed) {
      const address = new URL(url.expose());
      expect(address.host).toBe(new URL(front.url).host);
      expect(address.pathname).toBe(`/${place.location.bucket}/${place.key}`);
      expect(address.searchParams.getAll('partNumber')).toEqual([String(number)]);
      expect(address.searchParams.getAll('uploadId')).toEqual([id]);
      expect(address.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(address.href).not.toContain(place.credentials.secretAccessKey.expose());
      expect(JSON.stringify({ url })).not.toContain('X-Amz-Signature');
    }
    const content = [randomBytes(16 * MiB), randomBytes(5)];
    for (const [index, { url }] of signed.entries())
      expect(await put(url, content[index] ?? Buffer.alloc(0))).toBe(200);
    const parts = (await storage.parts(place, id, soon())) ?? [];
    expect(partsMatch(parts, { parts: 2, partSizeBytes: 16 * MiB, sizeBytes: 16 * MiB + 5 })).toBe(
      true,
    );
    expect(await storage.size(place, soon())).toBeUndefined();
    await storage.complete(place, id, parts, soon());
    expect(await storage.size(place, soon())).toBe(16 * MiB + 5);
    expect(await storage.uploads(place, soon())).toEqual([]);
    expect(await storage.parts(place, id, soon())).toBeUndefined();
    const { Body } = await direct.send(
      new GetObjectCommand({ Bucket: place.location.bucket, Key: place.key }),
    );
    expect(Buffer.concat(content).equals((await Body?.transformToByteArray()) ?? Buffer.of())).toBe(
      true,
    );
    // Its address writes nothing more.
    expect(await put(signed[0].url, Buffer.from('late'))).toBe(404);
    await storage.remove(place, soon());
    expect(await storage.size(place, soon())).toBeUndefined();
    await storage.remove(place, soon());
  });

  it('reads a range at its signed address, and no other with it', async () => {
    const content = randomBytes(100);
    const { bucket } = place.location;
    await direct.send(new PutObjectCommand({ Bucket: bucket, Key: place.key, Body: content }));
    const ranges = [
      { number: 1, first: 0, last: 63 },
      { number: 2, first: 64, last: 99 },
    ];
    const signed = await storage.signRanges(place, ranges, 900);
    expect(signed.map(({ number }) => number)).toEqual([1, 2]);
    for (const [index, { url }] of signed.entries()) {
      const address = new URL(url.expose());
      expect(address.host).toBe(new URL(front.url).host);
      expect(address.pathname).toBe(`/${bucket}/${place.key}`);
      expect(address.searchParams.get('X-Amz-SignedHeaders')).toBe('host;range');
      expect(address.searchParams.get('X-Amz-Expires')).toBe('900');
      const { first, last } = ranges[index];
      const read = await get(url, `bytes=${String(first)}-${String(last)}`);
      expect(read.status).toBe(206);
      expect(read.body.equals(content.subarray(first, last + 1))).toBe(true);
      // Another range, all of it, or a write: not signed.
      expect((await get(url, 'bytes=0-99')).status).toBe(403);
      expect((await get(url)).status).toBe(403);
      expect(await put(url, Buffer.from('forged'))).toBe(403);
    }
    await storage.remove(place, soon());
  });

  it('gives up an upload once or twice, and sees only those of its own key', async () => {
    const other = { ...place, key: `${place.key}.other` };
    const ids = [await storage.start(place, soon()), await storage.start(place, soon())];
    const theirs = await storage.start(other, soon());
    expect((await storage.uploads(place, soon())).sort()).toEqual([...ids].sort());
    for (const id of [...ids, ids[0]]) await storage.abort(place, id, soon());
    expect(await storage.uploads(place, soon())).toEqual([]);
    expect(await storage.uploads(other, soon())).toEqual([theirs]);
    await storage.abort(other, theirs, soon());
  });

  it('reads a list of parts page by page', async () => {
    const id = await storage.start(place, soon());
    const count = 1_203;
    for (let first = 1; first <= count; first += 100)
      await Promise.all(
        (await storage.sign(place, id, { first, count: Math.min(100, count - first + 1) }, 60)).map(
          ({ url }) => put(url, Buffer.from('x')),
        ),
      );
    front.requests.length = 0;
    const parts = (await storage.parts(place, id, soon())) ?? [];
    expect(parts.map(({ number }) => number)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
    expect(front.requests).toHaveLength(2);
    await storage.abort(place, id, soon());
  }, 60_000);

  it('says why the storage did not do it, in one word', async () => {
    const answer = (status: number, code: string) => {
      front.intercept((_request, response) => {
        response
          .writeHead(status, { 'content-type': 'application/xml' })
          .end(`<Error><Code>${code}</Code><Message>AKIALEAK is not allowed</Message></Error>`);
        return true;
      });
    };
    for (const [status, code, expected] of [
      [403, 'AccessDenied', 'storage_refused'],
      [400, 'InvalidRequest', 'storage_refused'],
      [404, 'NoSuchBucket', 'storage_refused'],
      [307, 'TemporaryRedirect', 'storage_refused'],
      [403, 'QuotaExceeded', 'storage_full'],
      [507, 'InsufficientStorage', 'storage_full'],
      [503, 'SlowDown', 'storage_unreachable'],
      [500, 'InternalError', 'storage_unreachable'],
      [429, 'TooManyRequests', 'storage_unreachable'],
    ] as const) {
      answer(status, code);
      expect(await failure(storage.start(place, soon())), code).toBe(expected);
    }
    // S3 says that a completion failed inside a 200.
    answer(200, 'InternalError');
    expect(
      await failure(storage.complete(place, 'id', [{ number: 1, etag: '"e"', bytes: 1 }], soon())),
    ).toBe('storage_unreachable');
    front.intercept(undefined);
    expect(
      await failure(
        storage.start({ ...place, location: { ...place.location, bucket: 'missing' } }, soon()),
      ),
    ).toBe('storage_refused');
    const aborted = AbortSignal.abort();
    expect(await failure(storage.start(place, aborted))).toBe('storage_unreachable');
    const strict = new S3BackupStorage(new GuardedHttps({ ca: front.ca }));
    expect(await failure(strict.start(place, soon()))).toBe('storage_address_refused');
    const untrusting = new S3BackupStorage(new GuardedHttps({ allows: () => true }));
    expect(await failure(untrusting.start(place, soon()))).toBe('storage_untrusted');
    expect(await storage.uploads(place, soon())).toEqual([]);
  });

  it('refuses a list of parts or an upload that makes no sense', async () => {
    const list = (body: string) => {
      front.intercept((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/xml' }).end(body);
        return true;
      });
    };
    const part = (number: string, etag = '&quot;e&quot;') =>
      `<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag><Size>5</Size></Part>`;
    const parts = (inner: string, truncated = false) =>
      `<ListPartsResult><IsTruncated>${String(truncated)}</IsTruncated>${inner}</ListPartsResult>`;
    for (const body of [
      // The same page for ever.
      parts(part('1'), true),
      parts(part('2') + part('1')),
      parts(part('10001')),
      parts(part('0')),
      parts(part('1', '')),
      parts(part('1', 'x'.repeat(300))),
    ]) {
      list(body);
      expect(await failure(storage.parts(place, 'id', soon())), body).toBe('storage_refused');
    }
    list(parts('', true));
    expect(await storage.parts(place, 'id', soon())).toEqual([]);
    for (const id of ['', 'a b', 'x'.repeat(1025)]) {
      list(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      expect(await failure(storage.start(place, soon())), id).toBe('storage_refused');
    }
  });

  it('signs for the bucket in the host name as well', async () => {
    const [{ url }] = await storage.sign(
      { ...place, location: { ...place.location, pathStyle: false } },
      'id',
      { first: 10_000, count: 1 },
      900,
    );
    const address = new URL(url.expose());
    expect(address.hostname).toBe(`${place.location.bucket}.localhost`);
    expect(address.pathname).toBe(`/${place.key}`);
  });
});
