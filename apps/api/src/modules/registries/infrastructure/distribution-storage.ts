import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import { AppConfig } from '../../../platform/config/app-config';
import { REGISTRY_TOKEN_KEY, type RegistryTokenKeyProvider } from '../../fleet/application/ports';
import type { ClaimFence } from '../../operations/application/ports';
import {
  type KeptTag,
  MAX_REGISTRY_TAGS,
  REGISTRY_SERVICE,
  type RegistryStorage,
} from '../application/ports';
import {
  compactToken,
  keepAccess,
  measureAccess,
  type RegistryAccess,
  REGISTRY_TOKEN_SECONDS,
  RETENTION_SUBJECT,
  retentionAccess,
  signingInput,
  tokenClaims,
} from '../domain/registry-token';

/** A repository name as Distribution writes it: lower-case path components. */
const REPOSITORY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*){0,4}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The manifests read, and put back under a tag: OCI's and Docker's, images and indexes. */
const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];
const TIMEOUT_MS = 10_000;
/** The largest answer read: a page of names. */
const MAX_ANSWER = 1 << 20;
const TAG_PAGE = 1000;
/** What a read-only registry, whose garbage collection runs, answers to a write. */
const READ_ONLY = 405;

/** What the registry answered: `text` and `type` as it sent them, with the JSON they hold. */
interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
  readonly type?: string;
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/**
 * The installation's registry over its HTTP API (ADR 0030), on the Compose network, with tokens
 * the control plane signs for itself: the catalog, and pull, delete or push on one repository at a
 * time. Names are checked before they go into a URL. A list ends with an empty page: the API may
 * answer a short one before the end.
 */
@Injectable()
export class DistributionStorage implements RegistryStorage {
  private readonly base: string;

  constructor(
    config: AppConfig,
    @Inject(REGISTRY_TOKEN_KEY) private readonly keys: RegistryTokenKeyProvider,
    @Inject(REGISTRY_SERVICE) private readonly service: string,
  ) {
    this.base = config.get('REGISTRY_URL').replace(/\/+$/, '');
  }

  async repositories(last: string | undefined, limit: number): Promise<string[]> {
    const query = new URLSearchParams({ n: String(limit) });
    if (last !== undefined) query.set('last', last);
    const answer = await this.call('GET', `/v2/_catalog?${query.toString()}`, undefined);
    const names = (answer.body as { repositories?: unknown } | undefined)?.repositories;
    return Array.isArray(names)
      ? names.filter((name): name is string => typeof name === 'string')
      : [];
  }

  async tags(repository: string, fence?: ClaimFence): Promise<string[]> {
    named(repository);
    const tags: string[] = [];
    let last: string | undefined;
    for (;;) {
      const query = new URLSearchParams({ n: String(TAG_PAGE) });
      if (last !== undefined) query.set('last', last);
      const answer = await this.call(
        'GET',
        `/v2/${repository}/tags/list?${query.toString()}`,
        repository,
        fence,
      );
      if (answer.status === 404) break;
      const page = (answer.body as { tags?: unknown } | undefined)?.tags;
      if (!Array.isArray(page) || page.length === 0) break;
      tags.push(...page.filter((tag): tag is string => typeof tag === 'string' && TAG.test(tag)));
      if (tags.length > MAX_REGISTRY_TAGS) throw new Error('the repository has too many tags');
      const next: unknown = page.at(-1);
      // A page that does not move past the last one would repeat forever.
      if (typeof next !== 'string' || next === last)
        throw new Error('the registry repeated a page');
      last = next;
    }
    return tags;
  }

  async deleteTag(repository: string, tag: string, fence?: ClaimFence): Promise<boolean> {
    named(repository);
    if (!TAG.test(tag)) throw new Error('not a tag');
    const answer = await this.call(
      'DELETE',
      `/v2/${repository}/manifests/${tag}`,
      repository,
      fence,
    );
    return answer.status !== 404;
  }

  async manifest(repository: string, reference: string): Promise<unknown> {
    named(repository);
    if (!TAG.test(reference) && !DIGEST.test(reference)) throw new Error('not a reference');
    return (await this.readManifest(repository, reference)).body;
  }

  async keepTag(repository: string, tag: string, digest: string): Promise<KeptTag> {
    named(repository);
    if (!TAG.test(tag) || !DIGEST.test(digest)) throw new Error('not a reference');
    const current = await this.readManifest(repository, tag);
    if (current.text !== undefined && sha256(current.text) === digest) return 'kept';
    const { status, text, type } = await this.readManifest(repository, digest);
    if (status === 404) return 'gone';
    // Put back as it was read: another manifest, or another type, would be another image.
    if (text === undefined || sha256(text) !== digest)
      throw new Error('the registry answered another manifest');
    if (type === undefined || !MANIFEST_TYPES.includes(type))
      throw new Error('the registry answered an unknown manifest type');
    const put = await this.call(
      'PUT',
      `/v2/${repository}/manifests/${tag}`,
      repository,
      undefined,
      { access: keepAccess(repository), headers: { 'content-type': type }, body: text },
    );
    return put.status === READ_ONLY ? 'gone' : 'restored';
  }

  private readManifest(repository: string, reference: string): Promise<Answer> {
    return this.call('GET', `/v2/${repository}/manifests/${reference}`, repository, undefined, {
      access: measureAccess(repository),
      headers: { accept: MANIFEST_TYPES.join(', ') },
    });
  }

  /**
   * One call with a token for the catalog, or for one repository. 404 is an answer, and so is the
   * refusal of a write by a read-only registry; any other status outside 2xx throws, without the
   * registry's text. Under a fence, the wait for the token
   * stops when it aborts, and the request is sent only if it is still in time once the token is
   * made: nothing is checked between that and the request's start. The request stops when the
   * fence aborts too.
   */
  private async call(
    method: 'GET' | 'DELETE' | 'PUT',
    path: string,
    repository: string | undefined,
    fence?: ClaimFence,
    manifest?: {
      readonly access: RegistryAccess[];
      readonly headers: Readonly<Record<string, string>>;
      readonly body?: string;
    },
  ): Promise<Answer> {
    const access = manifest?.access ?? retentionAccess(repository);
    const token = fence
      ? await untilAborted(this.token(access), fence.signal)
      : await this.token(access);
    if (fence && !fence.inTime()) throw new Error(LAPSED);
    const response = await fetch(`${this.base}${path}`, {
      method,
      redirect: 'error',
      headers: { ...manifest?.headers, authorization: `Bearer ${token}` },
      ...(manifest?.body === undefined ? {} : { body: manifest.body }),
      signal: fence
        ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), fence.signal])
        : AbortSignal.timeout(TIMEOUT_MS),
    });
    const status = response.status;
    if (status === 404 || (method === 'PUT' && status === READ_ONLY)) {
      await response.body?.cancel();
      return { status };
    }
    if (status < 200 || status >= 300) {
      await response.body?.cancel();
      throw new Error(`the registry answered ${String(status)}`);
    }
    if (method !== 'GET') {
      await response.body?.cancel();
      return { status };
    }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > MAX_ANSWER) {
      await response.body?.cancel();
      throw new Error('the registry answered too much');
    }
    const text = await response.text();
    if (text.length > MAX_ANSWER) throw new Error('the registry answered too much');
    const type = response.headers.get('content-type') ?? undefined;
    return { status, body: JSON.parse(text) as unknown, text, ...(type ? { type } : {}) };
  }

  /** A token of the control plane's own, for five minutes at most. */
  private async token(access: RegistryAccess[]): Promise<string> {
    const now = new Date();
    const key = await this.keys.registryKey();
    const claims = tokenClaims({
      service: this.service,
      subject: RETENTION_SUBJECT,
      access,
      id: uuidv7(),
      now,
      grantExpiresAt: new Date(now.getTime() + REGISTRY_TOKEN_SECONDS * 1000),
    });
    const input = signingInput(key.keyId, claims);
    const signature = await this.keys.signRegistryToken(Buffer.from(input, 'utf8'));
    return compactToken(input, signature);
  }
}

const LAPSED = 'the claim on this operation is about to lapse';

/** The work's value, or a rejection as soon as the signal aborts, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(LAPSED));
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      reject(new Error(LAPSED));
    };
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error instanceof Error ? error : new Error('the registry token could not be made'));
      },
    );
  });
}

function named(repository: string): void {
  if (!REPOSITORY.test(repository) || repository.length > 255) throw new Error('not a repository');
}
