import { DomainError, Secret } from '@shipkeep/domain';

/** At most this many repositories are listed for an organization: pages of 100, five each. */
export const MAX_LISTED_REPOSITORIES = 500;

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
/**
 * An installation token is opaque: GitHub made it 40 characters, then about 520 with a JWT inside
 * (`ghs_APPID_JWT`, October 2026), and says its length varies. Only what a bearer token may hold
 * (RFC 6750) is checked, and the 4 KiB an agent takes for a build's.
 */
const TOKEN = /^[A-Za-z0-9._~+/-]{20,}=*$/;

/** A repository an installation can reach. */
export interface GithubRepository {
  readonly installationId: number;
  readonly id: number;
  /** `owner/name`. */
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly private: boolean;
}

/** What an installation token may do: what a call needs, nothing more (ADR 0031). */
export interface TokenScope {
  readonly repositoryIds?: readonly number[];
  readonly permissions: Readonly<Record<string, 'read' | 'write'>>;
}

/** The App's JWT claims (GitHub: at most ten minutes, issued a minute back for clock drift). */
export function appJwtClaims(appId: number, now: Date): { iat: number; exp: number; iss: string } {
  const seconds = Math.floor(now.getTime() / 1000);
  return { iat: seconds - 60, exp: seconds + 9 * 60, iss: String(appId) };
}

/** An installation token GitHub answered, or undefined when the answer cannot be one. */
export function installationTokenOf(raw: unknown): { token: Secret; expiresAt: Date } | undefined {
  const value = record(raw);
  const token = value?.['token'];
  const expiresAt =
    typeof value?.['expires_at'] === 'string' ? new Date(value['expires_at']) : null;
  if (
    typeof token !== 'string' ||
    token.length > 4096 ||
    !TOKEN.test(token) ||
    !expiresAt ||
    !Number.isFinite(expiresAt.getTime())
  )
    return undefined;
  return { token: new Secret(token), expiresAt };
}

/**
 * One page of an installation's repositories, or undefined when the page is not one. An entry
 * whose names Git or GitHub could not have given is left out, not the page.
 */
export function repositoryPageOf(
  raw: unknown,
  installationId: number,
): { total: number; repositories: GithubRepository[] } | undefined {
  const value = record(raw);
  const total = value?.['total_count'];
  const list = value?.['repositories'];
  if (
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(list)
  )
    return undefined;
  const repositories: GithubRepository[] = [];
  for (const item of list as unknown[]) {
    const repository = repositoryOf(item, installationId);
    if (repository) repositories.push(repository);
  }
  return { total, repositories };
}

/** A repository as GitHub describes it, or undefined when its names or identifier are not valid. */
export function repositoryOf(raw: unknown, installationId: number): GithubRepository | undefined {
  const repository = record(raw);
  const id = repository?.['id'];
  const fullName = repository?.['full_name'];
  const defaultBranch = repository?.['default_branch'];
  const isPrivate = repository?.['private'];
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof fullName !== 'string' ||
    !validFullName(fullName) ||
    typeof defaultBranch !== 'string' ||
    !validBranch(defaultBranch) ||
    typeof isPrivate !== 'boolean'
  )
    return undefined;
  return { installationId, id, fullName, defaultBranch, private: isPrivate };
}

/** A full commit hash, as GitHub names commits. */
export function validCommit(sha: string): boolean {
  return SHA.test(sha);
}

/**
 * Where shipkeep.yml is in a repository: a relative path of at most 255 bytes, ending in `.yml` or
 * `.yaml`, without an empty, `.` or `..` segment, a backslash or a control character. A URL built
 * from it then names that file and nothing else.
 */
export function validConfigPath(path: string): boolean {
  return (
    new TextEncoder().encode(path).length <= 255 && /\.ya?ml$/.test(path) && validFilePath(path)
  );
}

/**
 * A file's path as GitHub lists it: relative, at most 1024 bytes, without an empty, `.` or `..`
 * segment, a backslash or a control character. A URL built from it then names that file alone.
 */
export function validFilePath(path: string): boolean {
  return (
    path.length >= 1 &&
    new TextEncoder().encode(path).length <= 1024 &&
    // eslint-disable-next-line no-control-regex -- control characters are what is refused
    !/[\u0000-\u001f\u007f\\]/.test(path) &&
    path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

/** The regular files of a repository at a commit, each with its size in bytes (ADR 0039). */
export interface RepositoryTree {
  readonly files: ReadonlyMap<string, number>;
  /** False when the list stops before the end. */
  readonly whole: boolean;
}

/**
 * A tree as the Git data API describes it, or undefined when it is not one. Links, submodules and
 * directories are left out, and so is an entry whose path Shipkeep would not ask for.
 */
export function repositoryTreeOf(raw: unknown): RepositoryTree | undefined {
  const value = record(raw);
  const entries = value?.['tree'];
  const truncated = value?.['truncated'];
  if (!Array.isArray(entries) || typeof truncated !== 'boolean') return undefined;
  const files = new Map<string, number>();
  for (const item of entries as unknown[]) {
    const entry = record(item);
    const path = entry?.['path'];
    const size = entry?.['size'];
    if (
      entry?.['type'] === 'blob' &&
      (entry['mode'] === '100644' || entry['mode'] === '100755') &&
      typeof path === 'string' &&
      validFilePath(path) &&
      typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      size >= 0
    )
      files.set(path, size);
  }
  return { files, whole: !truncated };
}

/** The commit a branch points to, or undefined. */
export function branchHeadOf(raw: unknown): string | undefined {
  const sha = record(record(raw)?.['commit'])?.['sha'];
  return typeof sha === 'string' && SHA.test(sha) ? sha : undefined;
}

/** A repository's `owner/name`: GitHub names, and never `.` or `..`, which a URL would resolve. */
export function validFullName(fullName: string): boolean {
  const parts = fullName.split('/');
  if (parts.length !== 2) return false;
  const [owner = '', name = ''] = parts;
  return OWNER.test(owner) && NAME.test(name) && name !== '.' && name !== '..';
}

/**
 * A branch name as Git allows it (`git check-ref-format`): letters of any script, digits and most
 * punctuation, but no control character, space, `~^:?*[\`, `..`, `@{`, empty or dot-led
 * component, leading or trailing `/`, or final `.lock` or `.`.
 */
export function validBranch(branch: string): boolean {
  return (
    branch.length >= 1 &&
    branch.length <= 255 &&
    // eslint-disable-next-line no-control-regex -- control characters are what is refused
    !/[\u0000-\u0020\u007f~^:?*[\\]/.test(branch) &&
    !branch.includes('..') &&
    !branch.includes('@{') &&
    branch !== '@' &&
    !branch.endsWith('.lock') &&
    !branch.endsWith('.') &&
    branch.split('/').every((part) => part.length > 0 && !part.startsWith('.'))
  );
}

/** A repository and a branch, as a request may name them. */
export function validRepository(fullName: string, branch: string): boolean {
  return validFullName(fullName) && validBranch(branch);
}

/**
 * A file of a repository at a branch or a commit (#214): its text, and the blob GitHub asks for to
 * replace it, so that a write over a file someone changed meanwhile is refused.
 */
export interface RepositoryFile {
  readonly blobSha: string;
  readonly text: string;
}

/** A commit GitHub made, and its page. */
export interface WrittenCommit {
  readonly commitSha: string;
  readonly url: string;
}

/** A pull request GitHub opened, and its page. */
export interface OpenedPullRequest {
  readonly number: number;
  readonly url: string;
}

/**
 * A file as the contents API describes it, or undefined when it is not a UTF-8 file of at most
 * `maxBytes`. GitHub sends its bytes in base64, cut into lines.
 */
export function repositoryFileOf(raw: unknown, maxBytes: number): RepositoryFile | undefined {
  const value = record(raw);
  const sha = value?.['sha'];
  const content = value?.['content'];
  if (
    value?.['type'] !== 'file' ||
    value['encoding'] !== 'base64' ||
    typeof sha !== 'string' ||
    !SHA.test(sha) ||
    typeof content !== 'string' ||
    !/^[A-Za-z0-9+/=\n]*$/.test(content)
  )
    return undefined;
  const bytes = Buffer.from(content.replaceAll('\n', ''), 'base64');
  if (bytes.length > maxBytes) return undefined;
  try {
    return { blobSha: sha, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return undefined;
  }
}

/** The commit a write through the contents API made, or undefined. */
export function writtenCommitOf(raw: unknown): WrittenCommit | undefined {
  const commit = record(record(raw)?.['commit']);
  const sha = commit?.['sha'];
  const url = githubPage(commit?.['html_url']);
  return typeof sha === 'string' && SHA.test(sha) && url ? { commitSha: sha, url } : undefined;
}

/** The pull request GitHub opened, or undefined. */
export function openedPullRequestOf(raw: unknown): OpenedPullRequest | undefined {
  const value = record(raw);
  const number = value?.['number'];
  const url = githubPage(value?.['html_url']);
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 && url
    ? { number, url }
    : undefined;
}

/**
 * A pull request whatever its state, with the commit at its head, which outlives its branch, and
 * whether it was closed without being merged, and when it was opened (#704).
 */
export interface ListedPullRequest extends OpenedPullRequest {
  readonly headSha: string;
  readonly state: 'open' | 'closed';
  readonly merged: boolean;
  readonly createdAt: Date;
}

/** A pull request GitHub listed, or undefined when it is not one with all of that (#703). */
export function listedPullRequestOf(raw: unknown): ListedPullRequest | undefined {
  const opened = openedPullRequestOf(raw);
  const value = record(raw);
  const headSha = record(value?.['head'])?.['sha'];
  const state = value?.['state'];
  const mergedAt = value?.['merged_at'];
  const createdAt =
    typeof value?.['created_at'] === 'string' ? new Date(value['created_at']) : null;
  if (
    !opened ||
    typeof headSha !== 'string' ||
    !SHA.test(headSha) ||
    (state !== 'open' && state !== 'closed') ||
    (mergedAt !== null && mergedAt !== undefined && typeof mergedAt !== 'string') ||
    !createdAt ||
    !Number.isFinite(createdAt.getTime())
  )
    return undefined;
  return { ...opened, headSha, state, merged: typeof mergedAt === 'string', createdAt };
}

/** The message of a commit, as the Git data API describes it; undefined when it has none. */
export function commitMessageOf(raw: unknown): string | undefined {
  const message = record(raw)?.['message'];
  return typeof message === 'string' && message.length <= 65_536 ? message : undefined;
}

/**
 * More commits came after a change's base than a lookup reads (#600): whether an earlier attempt
 * wrote the change is not known yet, which is not a refusal.
 */
export class ChangeLookupIncomplete extends DomainError {
  readonly kind = 'unavailable' as const;
  readonly code = 'config_change_lookup_incomplete';

  constructor() {
    super('Too many commits came after this change to tell yet whether it was written.');
  }
}

/**
 * The change is committed on its own branch, and GitHub refused its pull request (#600): the
 * change exists outside, so this is never a refusal of it. A later attempt opens the pull
 * request from that branch.
 */
export class ChangePartlyWritten extends DomainError {
  readonly kind = 'unavailable' as const;
  readonly code = 'config_pull_request_refused';

  constructor() {
    super('The change is committed on its own branch, but GitHub refused its pull request.');
  }
}

/** A commit of a branch's history, as GitHub lists it: its hash and its whole message. */
export interface ListedCommit {
  readonly sha: string;
  readonly message: string;
}

/**
 * A page of a branch's commits (#600), or undefined when any entry is not one: a lookup that
 * skipped an entry could miss the commit it looks for.
 */
export function commitListOf(raw: unknown): ListedCommit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const commits: ListedCommit[] = [];
  for (const item of raw as unknown[]) {
    const sha = record(item)?.['sha'];
    const message = commitMessageOf(record(item)?.['commit']);
    if (typeof sha !== 'string' || !SHA.test(sha) || message === undefined) return undefined;
    commits.push({ sha, message });
  }
  return commits;
}

/**
 * A commit message, or a pull request's title or text, as Shipkeep writes them: bounded, and
 * without control characters other than line breaks in a text.
 */
export function validGitText(text: string, kind: 'title' | 'text'): boolean {
  const limit = kind === 'title' ? 256 : 4096;
  return (
    text.trim().length > 0 &&
    text.length <= limit &&
    // eslint-disable-next-line no-control-regex -- control characters are what is refused
    !(kind === 'title' ? /[\u0000-\u001f\u007f]/ : /[\u0000-\u0009\u000b-\u001f\u007f]/).test(text)
  );
}

/** A page of github.com GitHub links to, and nothing else: never another host or a credential. */
function githubPage(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.port === '' &&
      !url.username &&
      !url.password
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
