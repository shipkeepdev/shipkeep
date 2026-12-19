import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3';

import {
  type GuardedFailure,
  GuardedHttpsError,
  type GuardedRequest,
  type GuardedTransport,
} from '../../../platform/net/guarded-https';
import type { BackupTargetTester } from '../application/ports';
import {
  type BackupCredentials,
  type BackupLocation,
  type BackupRetention,
  BackupTargetTestError,
  type BackupTestFailure,
} from '../domain/backup-target';

/** The whole test. A browser waits 20 seconds, and the answer to a creation holds its key. */
const TEST_MS = 15_000;
/** What a failed test still takes to remove what it left. */
const CLEANUP_MS = 3_000;

const UNREACHED: Readonly<Record<GuardedFailure, BackupTestFailure>> = {
  url: 'address_refused',
  address: 'address_refused',
  certificate: 'certificate_refused',
  timeout: 'unreachable',
  unreachable: 'unreachable',
  size: 'storage_failed',
};
/** Error codes of S3 that blame the key itself, or the region its signature names. */
const CREDENTIAL_CODES: ReadonlySet<string> = new Set([
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'AuthorizationHeaderMalformed',
  'InvalidToken',
  'ExpiredToken',
  'RequestTimeTooSkewed',
]);

/** A signed request, as the SDK hands it to what sends it. */
interface SignedRequest {
  readonly protocol: string;
  readonly hostname: string;
  readonly port?: number;
  readonly path: string;
  readonly method: string;
  readonly query?: Readonly<Record<string, string | string[] | null>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}
type Step = 'write' | 'read' | 'delete';

/**
 * The test of a backup target (ADR 0038, section 6), with the calls a backup makes: an upload in
 * parts, its completion, a read and a deletion. Every request goes through the guarded transport,
 * which resolves and checks the address, refuses to follow a redirect and bounds time and size.
 */
export class S3TargetTester implements BackupTargetTester {
  constructor(private readonly transport: GuardedTransport) {}

  async test(
    location: BackupLocation,
    credentials: BackupCredentials,
    retention: BackupRetention,
  ): Promise<void> {
    const guarded = new GuardedHandler(this.transport);
    const s3 = new S3Client({
      endpoint: location.endpoint,
      region: location.region,
      forcePathStyle: location.pathStyle,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey.expose(),
      },
      requestHandler: guarded,
      // One try: the person who saves the target tries again.
      maxAttempts: 1,
      // Not every compatible storage knows the checksums the SDK adds by default.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    const deadline = { abortSignal: AbortSignal.timeout(TEST_MS) };
    const cleanup = () => ({ abortSignal: AbortSignal.timeout(CLEANUP_MS) });
    const object = {
      Bucket: location.bucket,
      // A name that says what it is, should it stay.
      Key: `${location.prefix}shipkeep-target-test-${randomUUID()}`,
    };
    /** Removes the object after a failure, in a time of its own. The failure is what is said. */
    const removed = () =>
      s3.send(new DeleteObjectCommand(object), cleanup()).catch(() => undefined);
    const content = Buffer.from(`Shipkeep tested this backup target. ${randomUUID()}\n`);
    const attempt = async <T>(step: Step, work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error: unknown) {
        throw new BackupTargetTestError(failureOf(step, error, guarded.status));
      }
    };
    try {
      const upload = await attempt('write', () =>
        s3.send(new CreateMultipartUploadCommand(object), deadline),
      );
      const part = { ...object, UploadId: upload.UploadId };
      try {
        await attempt('write', async () => {
          const { ETag } = await s3.send(
            new UploadPartCommand({
              ...part,
              PartNumber: 1,
              Body: content,
              // Required by a bucket that locks its objects.
              ContentMD5: createHash('md5').update(content).digest('base64'),
            }),
            deadline,
          );
          await s3.send(
            new CompleteMultipartUploadCommand({
              ...part,
              MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] },
            }),
            deadline,
          );
        });
      } catch (error: unknown) {
        await s3.send(new AbortMultipartUploadCommand(part), cleanup()).catch(() => undefined);
        // The storage may have completed it, and only its answer been lost.
        await removed();
        throw error;
      }
      try {
        const read = await attempt('read', async () => {
          const answer = await s3.send(new GetObjectCommand(object), deadline);
          return answer.Body?.transformToByteArray();
        });
        if (!read || !content.equals(read)) throw new BackupTargetTestError('content_changed');
      } catch (error: unknown) {
        await removed();
        throw error;
      }
      try {
        await attempt('delete', () => s3.send(new DeleteObjectCommand(object), deadline));
      } catch (error: unknown) {
        if (!(error instanceof BackupTargetTestError) || error.failure !== 'delete_refused') {
          // It may have had only what was left of the test's time.
          await removed();
          throw error;
        }
        // The bucket removes old backups itself, and this object with them.
        if (retention !== 'bucket') throw error;
      }
    } finally {
      s3.destroy();
    }
  }
}

/** What went wrong, from the status and the storage's error code alone: never its text. */
function failureOf(step: Step, error: unknown, status: number | undefined): BackupTestFailure {
  if (error instanceof GuardedHttpsError) return UNREACHED[error.failure];
  const code = error instanceof S3ServiceException ? error.name : '';
  if (status === undefined) return 'storage_failed';
  if (status >= 300 && status < 400) return 'redirected';
  if (status === 401 || CREDENTIAL_CODES.has(code)) return 'credentials_refused';
  if (status === 403) return `${step}_refused`;
  if (status === 404) return step === 'read' ? 'content_changed' : 'bucket_not_found';
  if (step === 'write' && (status === 405 || status === 501)) return 'multipart_refused';
  return 'storage_failed';
}

/**
 * The SDK's requests over the guarded transport. It keeps the status of the last answer: an error
 * whose body is not the XML the SDK expects has none.
 */
class GuardedHandler {
  status: number | undefined;

  constructor(private readonly transport: GuardedTransport) {}

  async handle(
    request: SignedRequest,
    options?: { readonly abortSignal?: unknown },
  ): Promise<{
    response: { statusCode: number; headers: Record<string, string>; body: Readable };
  }> {
    this.status = undefined;
    const search = Object.entries(request.query ?? {})
      .flatMap(([name, value]) =>
        [value].flat().map((one) => `${escaped(name)}=${escaped(one ?? '')}`),
      )
      .join('&');
    const host = `${request.hostname}${request.port ? `:${String(request.port)}` : ''}`;
    const answer = await this.transport.request(
      new URL(`${request.protocol}//${host}${request.path}${search && `?${search}`}`),
      {
        method: request.method as GuardedRequest['method'],
        headers: request.headers,
        // The test sends small values in memory, never a stream.
        body: request.body as GuardedRequest['body'],
        signal: options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined,
      },
    );
    this.status = answer.status;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(answer.headers))
      if (value !== undefined) headers[name] = value;
    return {
      response: { statusCode: answer.status, headers, body: Readable.from([answer.body]) },
    };
  }
  updateHttpClientConfig(): void {
    // The guarded transport has no setting the SDK may change.
  }
  httpHandlerConfigs(): Record<string, never> {
    return {};
  }
}

/** Percent-encoding as AWS signatures count it: everything but letters, digits and `-._~`. */
function escaped(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
