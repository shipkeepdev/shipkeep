import { Readable } from 'node:stream';

import { S3Client } from '@aws-sdk/client-s3';

import type { GuardedRequest, GuardedTransport } from '../../../platform/net/guarded-https';
import type { BackupCredentials, BackupLocation } from '../domain/backup-target';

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

/** A target's storage, reached through the guarded transport alone. Destroy `s3` once done. */
export function s3Connection(
  transport: GuardedTransport,
  location: BackupLocation,
  credentials: BackupCredentials,
): { readonly s3: S3Client; readonly last: { readonly status: number | undefined } } {
  const last = new GuardedHandler(transport);
  const s3 = new S3Client({
    endpoint: location.endpoint,
    region: location.region,
    forcePathStyle: location.pathStyle,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey.expose(),
    },
    requestHandler: last,
    // One try: whoever asks tries again.
    maxAttempts: 1,
    // Not every compatible storage knows the checksums the SDK adds by default.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return { s3, last };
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
        // Small values in memory, never a stream.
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
