import { randomBytes } from 'node:crypto';

import {
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Secret } from '@shipkeep/domain';

import { GuardedHttps, type Resolver } from '../../platform/net/guarded-https';
import { httpsFront } from '../../testing/https-front';
import { s3Storage } from '../../testing/s3-storage';

import type { BackupCredentials, BackupLocation } from './domain/backup-target';
import { S3TargetTester } from './infrastructure/s3-target-tester';

/** `localhost` is the IPv4 loopback alone, where the test storage listens. */
const loopback: Resolver = (_host, _options, callback) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};
const denied = (code: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>Key AKIALEAK is not allowed: canonical request was GET /secret</Message></Error>`;

/** ADR 0038, M5.2a: the test on save against a real S3-compatible storage, over HTTPS. */
describe('test of a backup target against a real storage', () => {
  let storage: Awaited<ReturnType<typeof s3Storage>>;
  let front: Awaited<ReturnType<typeof httpsFront>>;
  let location: BackupLocation;
  let credentials: BackupCredentials;
  let direct: S3Client;
  let tester: S3TargetTester;

  beforeAll(async () => {
    storage = await s3Storage(`shipkeep-targets-${randomBytes(4).toString('hex')}`);
    const { env } = storage;
    front = await httpsFront(env['SHIPKEEP_BACKUP_S3_ENDPOINT'] ?? '');
    credentials = {
      accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'] ?? '',
      secretAccessKey: new Secret(env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'] ?? ''),
    };
    location = {
      endpoint: front.url,
      region: 'us-east-1',
      bucket: env['SHIPKEEP_BACKUP_S3_BUCKET'] ?? '',
      prefix: 'shipkeep/production/',
      pathStyle: true,
    };
    // The real transport and its checks; only the loopback is opened, for the storage under test.
    tester = new S3TargetTester(
      new GuardedHttps({
        allows: (address) => address === '127.0.0.1',
        resolve: loopback,
        ca: front.ca,
      }),
    );
    direct = new S3Client({
      region: 'us-east-1',
      endpoint: env['SHIPKEEP_BACKUP_S3_ENDPOINT'],
      forcePathStyle: true,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey.expose(),
      },
    });
  });
  afterAll(async () => {
    direct.destroy();
    await front.stop();
    await storage.stop();
  });
  beforeEach(() => {
    front.intercept(undefined);
    front.requests.length = 0;
  });

  /** What the bucket holds: objects, and uploads that were never completed. */
  async function left(): Promise<{ objects: string[]; uploads: number }> {
    const objects = await direct.send(new ListObjectsV2Command({ Bucket: location.bucket }));
    const uploads = await direct.send(new ListMultipartUploadsCommand({ Bucket: location.bucket }));
    return {
      objects: (objects.Contents ?? []).map((object) => object.Key ?? ''),
      uploads: (uploads.Uploads ?? []).length,
    };
  }
  async function abortAll(): Promise<void> {
    const { Uploads } = await direct.send(
      new ListMultipartUploadsCommand({ Bucket: location.bucket }),
    );
    for (const { Key, UploadId } of Uploads ?? [])
      await direct.send(
        new AbortMultipartUploadCommand({ Bucket: location.bucket, Key, UploadId }),
      );
  }
  async function refusal(
    changes: Partial<BackupLocation> = {},
    other: Partial<BackupCredentials> = {},
    retention: 'shipkeep' | 'bucket' = 'shipkeep',
  ): Promise<string | undefined> {
    const error = await tester
      .test({ ...location, ...changes }, { ...credentials, ...other }, retention)
      .then(
        () => undefined,
        (reason: unknown) => reason as Error & { code: string },
      );
    if (!error) return undefined;
    // Fixed words: nothing the storage said, no credential, no host.
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(
      /AKIALEAK|canonical|testsecret|testaccess|localhost/,
    );
    return error.code;
  }

  it('writes in parts, reads back, deletes, and leaves nothing', async () => {
    await tester.test(location, credentials, 'shipkeep');
    expect(front.requests.map((request) => request.split(' ')[0])).toEqual([
      'POST',
      'PUT',
      // Its uploads, then its parts.
      'GET',
      'GET',
      'POST',
      'GET',
      'DELETE',
      // Another upload, given up.
      'POST',
      'DELETE',
    ]);
    for (const request of front.requests)
      expect(decodeURIComponent(request)).toMatch(
        /shipkeep-targets-[0-9a-f]+\/(\?.*prefix=)?shipkeep\/production\/shipkeep-target-test-/,
      );
    expect(await left()).toEqual({ objects: [], uploads: 0 });
  });

  it('says what the storage refuses', async () => {
    expect(await refusal({}, { secretAccessKey: new Secret('not-the-secret') })).toBe(
      'backup_target_credentials_refused',
    );
    expect(await refusal({}, { accessKeyId: 'unknown-key' })).toBe(
      'backup_target_credentials_refused',
    );
    expect(await refusal({ bucket: 'no-such-bucket' })).toBe('backup_target_bucket_not_found');
    expect(await left()).toEqual({ objects: [], uploads: 0 });
  });

  it('names the permission that is missing, and removes what it wrote', async () => {
    const refuse = (matches: (method: string, url: string) => boolean) => {
      front.intercept((request, response) => {
        if (!matches(request.method ?? '', request.url ?? '')) return false;
        response.writeHead(403, { 'content-type': 'application/xml' }).end(denied('AccessDenied'));
        return true;
      });
    };
    refuse((method) => method === 'POST');
    expect(await refusal()).toBe('backup_target_write_refused');
    // The upload was started: it is aborted.
    refuse((method) => method === 'PUT');
    expect(await refusal()).toBe('backup_target_write_refused');
    expect(await left()).toEqual({ objects: [], uploads: 0 });
    // Neither its uploads nor their parts can be listed: the upload is aborted too.
    for (const list of [/[?&]uploads(=|&|$)/, /\?.*uploadId=/]) {
      refuse((method, url) => method === 'GET' && list.test(url));
      expect(await refusal(), String(list)).toBe('backup_target_list_refused');
      expect(await left()).toEqual({ objects: [], uploads: 0 });
    }
    // The object was written: it is deleted.
    const object = (url: string) => !/[?&]upload/.test(url);
    refuse((method, url) => method === 'GET' && object(url));
    expect(await refusal()).toBe('backup_target_read_refused');
    expect(await left()).toEqual({ objects: [], uploads: 0 });
    refuse((method, url) => method === 'DELETE' && !object(url));
    expect(await refusal()).toBe('backup_target_abort_refused');
    expect(await left()).toEqual({ objects: [], uploads: 1 });
    await abortAll();
    refuse((method, url) => method === 'DELETE' && object(url));
    expect(await refusal()).toBe('backup_target_delete_refused');
    expect((await left()).objects).toHaveLength(1);
    // A bucket that keeps its own retention: the object stays, and the target is accepted.
    expect(await refusal({}, {}, 'bucket')).toBeUndefined();
    // Only for the permission to delete.
    refuse((method, url) => method === 'GET' && object(url));
    expect(await refusal({}, {}, 'bucket')).toBe('backup_target_read_refused');
  });

  it('tells a hostile or broken answer in fixed words', async () => {
    const answer = (status: number, body: string, headers: Record<string, string> = {}) => {
      front.intercept((_request, response) => {
        response.writeHead(status, headers).end(body);
        return true;
      });
    };
    answer(307, '', { location: 'http://169.254.169.254/latest/meta-data/' });
    expect(await refusal()).toBe('backup_target_redirected');
    expect(front.requests).toHaveLength(1);
    answer(301, denied('PermanentRedirect'), { 'x-amz-bucket-region': 'eu-west-3' });
    expect(await refusal()).toBe('backup_target_redirected');
    answer(400, denied('AuthorizationHeaderMalformed'));
    expect(await refusal()).toBe('backup_target_credentials_refused');
    answer(501, denied('NotImplemented'));
    expect(await refusal()).toBe('backup_target_multipart_refused');
    answer(503, denied('SlowDown'));
    expect(await refusal()).toBe('backup_target_storage_failed');
    // Not an S3 storage at all.
    for (const [status, code] of [
      [200, 'backup_target_storage_failed'],
      [403, 'backup_target_write_refused'],
    ] as const) {
      answer(status, '<html><body>AKIALEAK sign in</body>');
      expect(await refusal(), String(status)).toBe(code);
    }
    // An answer too large to read.
    answer(200, 'x'.repeat(2 * 1024 * 1024));
    expect(await refusal()).toBe('backup_target_storage_failed');
    // Another object in place of the one written.
    front.intercept((request, response) => {
      if (request.method !== 'GET' || /[?&]upload/.test(request.url ?? '')) return false;
      response.end('something else');
      return true;
    });
    expect(await refusal()).toBe('backup_target_content_changed');
    // A storage that forgets an upload it started would leave it behind.
    front.intercept((request, response) => {
      if (!/[?&]uploads(=|&|$)/.test(request.url ?? '') || request.method !== 'GET') return false;
      response.end('<ListMultipartUploadsResult></ListMultipartUploadsResult>');
      return true;
    });
    expect(await refusal()).toBe('backup_target_multipart_refused');
    front.intercept(undefined);
    expect((await left()).uploads).toBe(0);
  });

  it('never connects to an address that is not public, nor trusts an unknown certificate', async () => {
    const strict = new S3TargetTester(new GuardedHttps({ ca: front.ca }));
    for (const endpoint of [
      front.url,
      'https://127.0.0.1:8443',
      'https://169.254.169.254',
      'https://[::1]',
      'https://10.0.0.5',
    ])
      await expect(
        strict.test({ ...location, endpoint }, credentials, 'shipkeep'),
      ).rejects.toMatchObject({ code: 'backup_target_address_refused' });
    expect(front.requests).toEqual([]);

    const untrusting = new S3TargetTester(new GuardedHttps({ allows: () => true }));
    await expect(untrusting.test(location, credentials, 'shipkeep')).rejects.toMatchObject({
      code: 'backup_target_certificate_refused',
    });
    expect(front.requests).toEqual([]);
    expect(await refusal({ endpoint: 'https://localhost:9' })).toBe('backup_target_unreachable');
    // A bucket in the host name goes through the same checks.
    const rebound = new S3TargetTester(
      new GuardedHttps({
        ca: front.ca,
        resolve: (host, _options, callback) => {
          callback(null, [
            { address: host.startsWith(location.bucket) ? '10.0.0.5' : '140.82.112.33', family: 4 },
          ]);
        },
      }),
    );
    await expect(
      rebound.test(
        { ...location, endpoint: 'https://s3.example.com', pathStyle: false },
        credentials,
        'shipkeep',
      ),
    ).rejects.toMatchObject({ code: 'backup_target_address_refused' });
  });
});
