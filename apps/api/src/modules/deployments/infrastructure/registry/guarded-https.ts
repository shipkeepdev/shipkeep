import { isIP } from 'node:net';

import {
  assertGuardedUrl,
  type GuardedFailure,
  GuardedHttps as Transport,
  GuardedHttpsError,
  guardedLookup,
  type GuardedRequest,
  type GuardedResponse,
  type Resolver,
} from '../../../../platform/net/guarded-https';

export type RegistryRequest = GuardedRequest & { readonly method: 'GET' | 'HEAD' };
export type RegistryResponse = GuardedResponse;
/** Outbound HTTP for registry calls; the production implementation is `GuardedHttps`. */
export interface RegistryTransport {
  request(url: URL, init: RegistryRequest): Promise<RegistryResponse>;
}

export class RegistryAccessError extends Error {}

const REASONS: Readonly<Record<GuardedFailure, string>> = {
  url: 'registry URLs must be plain https URLs',
  address: 'registry host resolves to a non-public address',
  timeout: 'registry request timed out',
  size: 'registry response too large',
  certificate: 'registry request failed',
  unreachable: 'registry request failed',
};

/** Refuses a registry host that is, or resolves to, an address that is not public. */
export type RegistryHostCheck = (host: string) => Promise<void>;

/**
 * The check for a registry that is named without being contacted (a reference pinned by digest):
 * the node will pull from it, so it must pass the same address policy as a registry we query.
 * `host` may carry a port.
 */
export function publicRegistryHost(resolve?: Resolver): RegistryHostCheck {
  const lookup = guardedLookup({ resolve });
  return (host) => {
    const url = new URL(`https://${host}/`);
    assertRegistryUrl(url);
    const name = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(name)) return Promise.resolve();
    return new Promise((done, fail) => {
      lookup(name, { all: true }, (error) => {
        if (error instanceof GuardedHttpsError) fail(inWords(error));
        else if (error) fail(new RegistryAccessError('registry host does not resolve'));
        else done();
      });
    });
  };
}

/** Checks what can be checked before connecting: HTTPS, no credentials, public IP literals. */
export function assertRegistryUrl(url: URL): void {
  try {
    assertGuardedUrl(url);
  } catch (error: unknown) {
    throw inWords(error);
  }
}

/** The guarded transport, with its failures said of a registry. */
export class GuardedHttps implements RegistryTransport {
  private readonly transport = new Transport();

  async request(url: URL, init: RegistryRequest): Promise<RegistryResponse> {
    try {
      return await this.transport.request(url, init);
    } catch (error: unknown) {
      throw inWords(error);
    }
  }
}

function inWords(error: unknown): RegistryAccessError {
  return new RegistryAccessError(
    error instanceof GuardedHttpsError ? REASONS[error.failure] : 'registry request failed',
  );
}
