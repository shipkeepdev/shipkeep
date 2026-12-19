import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

import type { AddressPolicy } from './private-networks';
import { isPublicAddress } from './public-address';

/**
 * Why a guarded request failed, in fixed words. What the peer, the resolver or TLS said may quote
 * a host, a URL or a header, so it never leaves this file.
 */
export type GuardedFailure =
  /** Not a plain https URL. */
  | 'url'
  /** The host is, or resolves to, an address the policy refuses. */
  | 'address'
  | 'timeout'
  /** More than the answer may hold. */
  | 'size'
  /** Not trusted, expired, or for another name. */
  | 'certificate'
  | 'unreachable';

export class GuardedHttpsError extends Error {
  constructor(readonly failure: GuardedFailure) {
    super(`guarded request failed: ${failure}`);
    this.name = 'GuardedHttpsError';
  }
}

export interface GuardedRequest {
  readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string | undefined;
  /** The caller's own deadline, beside the limit of each request. */
  readonly signal?: AbortSignal | undefined;
}
export interface GuardedResponse {
  readonly status: number;
  /** Lower-case header names; repeated headers are joined by `, `. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Buffer;
}
/** Outbound HTTPS on a user's behalf; the production implementation is `GuardedHttps`. */
export interface GuardedTransport {
  request(url: URL, init: GuardedRequest): Promise<GuardedResponse>;
}

export const GUARDED_LIMITS = { timeoutMs: 10_000, maxBodyBytes: 1024 * 1024 } as const;

export type Resolver = (
  hostname: string,
  options: { all: true; verbatim: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface GuardOptions {
  /** The addresses it may connect to: public ones unless the operator opened others. */
  readonly allows?: AddressPolicy | undefined;
  readonly resolve?: Resolver | undefined;
}

/**
 * DNS lookup for guarded sockets: refuses the host when any of its addresses is, so a name cannot
 * point the control plane at internal services (SSRF), and the socket connects only to an address
 * this function vetted (no second resolution to rebind).
 */
export function guardedLookup(options: GuardOptions = {}): LookupFunction {
  const { allows = isPublicAddress } = options;
  const resolve: Resolver = options.resolve ?? dnsLookup;
  return (hostname, { all }, callback) => {
    resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      const [first] = addresses;
      if (!addresses.length || addresses.some((entry) => !allows(entry.address))) {
        callback(new GuardedHttpsError('address'), '', 0);
        return;
      }
      if (all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };
}

/** Checks what can be checked before connecting: HTTPS, no credentials, allowed IP literals. */
export function assertGuardedUrl(url: URL, allows: AddressPolicy = isPublicAddress): void {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || !host)
    throw new GuardedHttpsError('url');
  if (isIP(host) && !allows(host)) throw new GuardedHttpsError('address');
}

/** HTTPS with SSRF guards, no redirects, and bounded time and response size. */
export class GuardedHttps implements GuardedTransport {
  private readonly lookup: LookupFunction;

  constructor(
    private readonly options: GuardOptions & {
      readonly limits?: { readonly timeoutMs: number; readonly maxBodyBytes: number } | undefined;
      /** Certificates to trust in place of the system's, for tests. */
      readonly ca?: string | undefined;
    } = {},
  ) {
    this.lookup = guardedLookup(options);
  }

  async request(url: URL, init: GuardedRequest): Promise<GuardedResponse> {
    assertGuardedUrl(url, this.options.allows);
    const limits = this.options.limits ?? GUARDED_LIMITS;
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    return new Promise((resolve, reject) => {
      const fail = (error: Error): void => {
        if (error instanceof GuardedHttpsError) reject(error);
        else if (signal.aborted) reject(new GuardedHttpsError('timeout'));
        else reject(new GuardedHttpsError(isCertificate(error) ? 'certificate' : 'unreachable'));
      };
      const outgoing = request(
        url,
        {
          method: init.method,
          headers: { ...init.headers, 'User-Agent': 'shipkeep-control-plane' },
          lookup: this.lookup,
          agent: false,
          maxHeaderSize: 16 * 1024,
          signal,
          ...(this.options.ca ? { ca: this.options.ca } : {}),
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          let size = 0;
          incoming.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > limits.maxBodyBytes) {
              // Said first: what the socket reports once destroyed would hide the reason.
              fail(new GuardedHttpsError('size'));
              outgoing.destroy();
              return;
            }
            chunks.push(chunk);
          });
          incoming.on('end', () => {
            const headers: Record<string, string | undefined> = {};
            for (const [name, value] of Object.entries(incoming.headers))
              headers[name] = Array.isArray(value) ? value.join(', ') : value;
            resolve({ status: incoming.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
          });
          incoming.on('error', fail);
        },
      );
      outgoing.on('error', fail);
      outgoing.end(init.body);
    });
  }
}

/** What OpenSSL and Node answer for a certificate that does not verify. */
function isCertificate(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? '';
  return (
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    /^(CERT_|CRL_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|INVALID_(CA|PURPOSE)|HOSTNAME_MISMATCH)/.test(
      code,
    )
  );
}
