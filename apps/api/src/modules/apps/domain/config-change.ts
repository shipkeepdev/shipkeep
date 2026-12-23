import { MAX_CONFIG_BYTES } from '@shipkeep/config-schema';
import { isTenantId } from '@shipkeep/domain';

import { validBranch, validConfigPath, validFullName } from '../../git/domain/github-api';

/**
 * A change of a Git application's shipkeep.yml, or its creation (ADR 0039), recorded before GitHub
 * is asked (ADR 0036, #600): what is written, where, against which file, and who asked. Never a
 * credential: the token that writes it is minted when the change is made, used once and revoked
 * (ADR 0031).
 */
export interface ConfigChangeIntent {
  readonly applicationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  /** The application's name: its commit's title, and its audit. */
  readonly name: string;
  /** Who asked: checked again before the change is made, and named by its audit. */
  readonly actor: {
    readonly userId: string;
    readonly securityVersion: number;
    readonly ip: string;
  };
  readonly location: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly branch: string;
    readonly configPath: string;
  };
  /** The repository's `owner/name` when the change was made, for its audit. */
  readonly fullName: string;
  /** The branch's head the change was made against: an earlier attempt's commit comes after it. */
  readonly base: string;
  /** The change's own name, which its commits and its pull request's branch carry (#214). */
  readonly changeId: string;
  /** The file's blob the change replaces; null for a file that does not exist yet. */
  readonly blobSha: string | null;
  /** The file's text with the change. */
  readonly text: string;
  readonly mode: 'commit' | 'pull_request';
}

/** Where a change went: a commit on the branch, or a pull request into it. */
export type ConfigChangeResult =
  | { readonly via: 'commit'; readonly commitSha: string; readonly url: string }
  | {
      readonly via: 'pull_request';
      readonly commitSha: string;
      readonly url: string;
      readonly number: number;
      readonly branch: string;
    };

const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const SHA = /^[0-9a-f]{40}$/;
const CHANGE_ID = /^[0-9a-f]{64}$/;
/** An address as the API reads it from a request, or `unknown`. */
const IP = /^[0-9A-Za-z.:%_-]{1,64}$/;
const CHANGE_BRANCH = /^shipkeep\/config-[0-9a-f]{16}$/;

/** A stored change's intent, or undefined when it is not one this control plane writes. */
export function configChangeIntent(value: unknown): ConfigChangeIntent | undefined {
  const intent = storedIntent(value);
  return typeof intent?.blobSha === 'string' ? intent : undefined;
}

/** The same for a creation: it names no file to replace. */
export function configCreationIntent(value: unknown): ConfigChangeIntent | undefined {
  const intent = storedIntent(value);
  return intent?.blobSha === null ? intent : undefined;
}

function storedIntent(value: unknown): ConfigChangeIntent | undefined {
  const intent = record(value);
  const actor = record(intent?.['actor']);
  const location = record(intent?.['location']);
  if (!intent || !actor || !location) return undefined;
  const { applicationId, projectId, environmentId, name, fullName, base, changeId, blobSha } =
    intent;
  const { text, mode } = intent;
  const { userId, securityVersion, ip } = actor;
  const { installationId, repositoryId, branch, configPath } = location;
  if (
    !isTenantId(applicationId) ||
    !isTenantId(projectId) ||
    !isTenantId(environmentId) ||
    typeof name !== 'string' ||
    !NAME.test(name) ||
    !isTenantId(userId) ||
    typeof securityVersion !== 'number' ||
    !Number.isSafeInteger(securityVersion) ||
    securityVersion < 0 ||
    typeof ip !== 'string' ||
    !IP.test(ip) ||
    !positive(installationId) ||
    !positive(repositoryId) ||
    typeof branch !== 'string' ||
    !validBranch(branch) ||
    typeof configPath !== 'string' ||
    !validConfigPath(configPath) ||
    typeof fullName !== 'string' ||
    !validFullName(fullName) ||
    typeof base !== 'string' ||
    !SHA.test(base) ||
    typeof changeId !== 'string' ||
    !CHANGE_ID.test(changeId) ||
    (blobSha !== null && (typeof blobSha !== 'string' || !SHA.test(blobSha))) ||
    typeof text !== 'string' ||
    new TextEncoder().encode(text).length > MAX_CONFIG_BYTES ||
    (mode !== 'commit' && mode !== 'pull_request')
  )
    return undefined;
  return {
    applicationId,
    projectId,
    environmentId,
    name,
    actor: { userId, securityVersion, ip },
    location: { installationId, repositoryId, branch, configPath },
    fullName,
    base,
    changeId,
    blobSha,
    text,
    mode,
  };
}

/** A stored change's result, or undefined when it is not one this control plane writes. */
export function configChangeResult(value: unknown): ConfigChangeResult | undefined {
  const result = record(value);
  if (!result) return undefined;
  const { via, commitSha, url, number, branch } = result;
  if (typeof commitSha !== 'string' || !SHA.test(commitSha) || !githubPage(url)) return undefined;
  if (via === 'commit') return { via, commitSha, url };
  if (
    via !== 'pull_request' ||
    !positive(number) ||
    typeof branch !== 'string' ||
    !CHANGE_BRANCH.test(branch)
  )
    return undefined;
  return { via, commitSha, url, number, branch };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** A page of github.com, and nothing else. */
function githubPage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 2048 &&
    value.startsWith('https://github.com/') &&
    !/\s/.test(value)
  );
}
