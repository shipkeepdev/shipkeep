import { Secret } from '@shipkeep/domain';

import {
  GuardedHttpsError,
  type GuardedRequest,
  type GuardedResponse,
  type GuardedTransport,
} from '../../../platform/net/guarded-https';

import { S3TargetTester } from './s3-target-tester';

type Kind = 'create' | 'part' | 'uploads' | 'parts' | 'complete' | 'abort' | 'read' | 'delete';

/** A bucket in memory. `then` runs once a request of that kind was done: it can lose its answer. */
class Bucket implements GuardedTransport {
  readonly objects = new Map<string, Buffer>();
  readonly uploads = new Map<string, Buffer>();
  readonly asked: Kind[] = [];
  before: (kind: Kind) => GuardedResponse | undefined = () => undefined;
  then: (kind: Kind) => void = () => undefined;

  request(url: URL, request: GuardedRequest): Promise<GuardedResponse> {
    const kind = kindOf(url, request);
    this.asked.push(kind);
    return Promise.resolve().then(() => {
      const refused = this.before(kind);
      if (refused) return refused;
      const answer = this.answer(kind, url.pathname, request);
      this.then(kind);
      return answer;
    });
  }

  private answer(kind: Kind, key: string, request: GuardedRequest): GuardedResponse {
    switch (kind) {
      case 'create':
        this.uploads.set(key, Buffer.alloc(0));
        return xml('<InitiateMultipartUploadResult><UploadId>u1</UploadId>');
      case 'part':
        this.uploads.set(key, Buffer.from(request.body as Uint8Array));
        return { status: 200, headers: { etag: '"part"' }, body: Buffer.alloc(0) };
      case 'uploads': {
        const [name] = [...this.uploads.keys()].map((each) => each.replace(/^\/[^/]+\//, ''));
        return xml(
          `<ListMultipartUploadsResult><Upload><Key>${name}</Key><UploadId>u1</UploadId></Upload>`,
        );
      }
      case 'parts':
        return xml(
          `<ListPartsResult><Part><PartNumber>1</PartNumber><Size>${String(this.uploads.get(key)?.length)}</Size></Part>`,
        );
      case 'complete': {
        this.objects.set(key, this.uploads.get(key) ?? Buffer.alloc(0));
        this.uploads.delete(key);
        return xml('<CompleteMultipartUploadResult><ETag>"whole"</ETag>');
      }
      case 'abort':
        this.uploads.delete(key);
        return { status: 204, headers: {}, body: Buffer.alloc(0) };
      case 'read':
        return { status: 200, headers: {}, body: this.objects.get(key) ?? Buffer.alloc(0) };
      case 'delete':
        this.objects.delete(key);
        return { status: 204, headers: {}, body: Buffer.alloc(0) };
    }
  }
}

function kindOf(url: URL, { method }: GuardedRequest): Kind {
  const upload = url.searchParams.has('uploadId');
  if (method === 'POST') return upload ? 'complete' : 'create';
  if (method === 'PUT') return 'part';
  if (method === 'DELETE') return upload ? 'abort' : 'delete';
  if (url.searchParams.has('uploads')) return 'uploads';
  return upload ? 'parts' : 'read';
}

function xml(open: string): GuardedResponse {
  const name = /^<(\w+)>/.exec(open)?.[1] ?? '';
  return {
    status: 200,
    headers: { 'content-type': 'application/xml' },
    body: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${open}</${name}>`),
  };
}

describe('what the test of a backup target leaves in the bucket', () => {
  let bucket: Bucket;
  const test = (retention: 'shipkeep' | 'bucket' = 'shipkeep') =>
    new S3TargetTester(bucket).test(
      {
        endpoint: 'https://s3.example.com',
        region: 'eu-west-3',
        bucket: 'acme-backups',
        prefix: 'shipkeep/',
        pathStyle: true,
      },
      { accessKeyId: 'fake-key', secretAccessKey: new Secret('sk_test_fake_secret') },
      retention,
    );
  const left = () => [bucket.objects.size, bucket.uploads.size];
  beforeEach(() => {
    bucket = new Bucket();
  });

  it('is nothing when every request is answered', async () => {
    await test();
    expect(bucket.asked).toEqual([
      ...['create', 'part', 'uploads', 'parts', 'complete', 'read', 'delete'],
      ...['create', 'abort'],
    ]);
    expect(left()).toEqual([0, 0]);
  });

  it('is nothing when the answer to the completion is lost: the object is there', async () => {
    bucket.then = (kind) => {
      if (kind === 'complete') throw new GuardedHttpsError('timeout');
    };
    await expect(test()).rejects.toMatchObject({ code: 'backup_target_unreachable' });
    expect(left()).toEqual([0, 0]);
  });

  it('is nothing when the deletion itself runs out of time', async () => {
    let late = true;
    bucket.before = (kind) => {
      if (kind !== 'delete' || !late) return undefined;
      late = false;
      throw new GuardedHttpsError('timeout');
    };
    await expect(test()).rejects.toMatchObject({ code: 'backup_target_unreachable' });
    expect(left()).toEqual([0, 0]);
  });

  it('is nothing when giving an upload up runs out of time', async () => {
    let late = true;
    bucket.before = (kind) => {
      if (kind !== 'abort' || !late) return undefined;
      late = false;
      throw new GuardedHttpsError('timeout');
    };
    await expect(test()).rejects.toMatchObject({ code: 'backup_target_unreachable' });
    expect(left()).toEqual([0, 0]);
  });

  it('is the object when the storage refuses to delete it, without asking twice', async () => {
    bucket.before = (kind) =>
      kind === 'delete' ? { status: 403, headers: {}, body: Buffer.alloc(0) } : undefined;
    await expect(test()).rejects.toMatchObject({ code: 'backup_target_delete_refused' });
    await test('bucket');
    expect(bucket.asked.filter((kind) => kind === 'delete')).toHaveLength(2);
    expect(left()).toEqual([2, 0]);
  });
});
