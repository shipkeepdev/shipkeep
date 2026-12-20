/**
 * What Shipkeep's releases publish on GitHub, read with the same care whoever asks (ADR 0028): only
 * HTTPS, only the hosts a release goes through, redirects included, bounded sizes and times.
 * Nothing read here is trusted: agents verify each release against its signature themselves.
 */

/** The hosts a release download may go through: GitHub, then its release storage. */
const HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export const MAX_RELEASE_REDIRECTS = 5;
/** A Sigstore bundle is about 10 KiB; the agent refuses one over 64 KiB. */
export const MAX_SIGSTORE_BUNDLE = 64 * 1024;

/** One GET, without following redirects; production uses `fetch`. */
export type ReleaseGet = (
  url: URL,
  signal: AbortSignal,
  headers?: Readonly<Record<string, string>>,
) => Promise<Response>;

export const fetchRelease: ReleaseGet = (url, signal, headers) =>
  fetch(url, { redirect: 'manual', signal, ...(headers ? { headers } : {}) });

const BUNDLE_MEDIA_TYPE = /^application\/vnd\.dev\.sigstore\.bundle\.v0\.[0-9]+\+json$/;

/** Why a read failed, in one word that repeats nothing GitHub sent. */
export class ReleaseReadError extends Error {}

/** A file of a release, through GitHub's redirects to its storage. */
export async function downloadReleaseFile(
  get: ReleaseGet,
  address: string,
  limit: number,
  timeoutMs: number,
): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = allowed(new URL(address));
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, signal);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || redirects >= MAX_RELEASE_REDIRECTS) throw new ReleaseReadError('redirect');
      url = allowed(new URL(location, url));
      continue;
    }
    return readAnswer(response, limit, signal);
  }
}

function allowed(url: URL): URL {
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.port !== '' && url.port !== '443') ||
    !HOSTS.has(url.hostname)
  )
    throw new ReleaseReadError('host');
  return url;
}

/** The body of a 200, of at most `limit` bytes; anything else is a failure. */
export async function readAnswer(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new ReleaseReadError('status');
  }
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit || !response.body) {
    await response.body?.cancel();
    throw new ReleaseReadError(response.body ? 'size' : 'body');
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    if (signal.aborted) {
      await reader.cancel();
      throw new ReleaseReadError('timeout');
    }
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ReleaseReadError('size');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** A JSON object that names a Sigstore bundle media type: the agent checks the rest. */
export function isSigstoreBundle(data: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      BUNDLE_MEDIA_TYPE.test(String((parsed as Record<string, unknown>)['mediaType']))
    );
  } catch {
    return false;
  }
}

/** The kind of a failure, for the log: an error's own text could repeat what GitHub sent. */
export function readFailure(error: unknown): string {
  if (error instanceof ReleaseReadError) return error.message;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  return 'network';
}
