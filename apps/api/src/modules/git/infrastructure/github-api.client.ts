import { createSign } from 'node:crypto';

import { Secret } from '@shipkeep/domain';

import type { ShownStatus } from '../../apps/application/ports';
import type { GithubApi } from '../application/ports';
import { MAX_CONFIG_BYTES } from '@shipkeep/config-schema';

import {
  appJwtClaims,
  branchHeadOf,
  commitListOf,
  commitMessageOf,
  type GithubRepository,
  installationTokenOf,
  type ListedCommit,
  listedPullRequestOf,
  type ListedPullRequest,
  type OpenedPullRequest,
  openedPullRequestOf,
  type RepositoryFile,
  repositoryFileOf,
  repositoryOf,
  repositoryPageOf,
  type RepositoryTree,
  repositoryTreeOf,
  type TokenScope,
  validBranch,
  validCommit,
  validConfigPath,
  validFilePath,
  validFullName,
  validGitText,
  validRepository,
  type WrittenCommit,
  writtenCommitOf,
} from '../domain/github-api';
import { appRefused } from '../domain/github-app';
import { type InstallationRead, installationRead } from '../domain/github-webhook';

import {
  discardGithubAnswer,
  GithubAnswerTooLarge,
  githubUnavailable,
  readGithubAnswer,
} from './github-http';

const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
/** A page of 100 repositories is a few hundred kilobytes: GitHub sends many links for each. */
const MAX_ANSWER = 2 << 20;
/** A repository's whole tree, which GitHub cuts at 7 MB. */
const MAX_TREE = 8 << 20;
const PAGE = 100;
/** Commits a page of a branch's history holds: each is a few kilobytes, far below the bound. */
const COMMIT_PAGE = 100;

/** One request, without following redirects; production uses `fetch`. */
export type GithubFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * GitHub's REST API for an organization's App (ADR 0031): the App's JWT, installation tokens
 * scoped to what a call needs, the repositories an installation reaches, a branch's head, a file,
 * and the writes of a configuration change (#214): a branch, a commit of one file, a pull request.
 * Only `api.github.com`, no redirect, bounded answers, and GitHub's text never repeated. Every
 * name is checked before it goes into a URL or a body.
 */
export class GithubApiClient implements GithubApi {
  constructor(private readonly send: GithubFetch = (url, init) => fetch(url, init)) {}

  appJwt(appId: number, privateKey: Secret, now: Date): Secret {
    const header = base64url({ alg: 'RS256', typ: 'JWT' });
    const claims = base64url(appJwtClaims(appId, now));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    try {
      return new Secret(`${header}.${claims}.${signer.sign(privateKey.expose(), 'base64url')}`);
    } catch {
      // A key that does not sign is the stored App's problem, not the caller's request.
      throw githubUnavailable();
    }
  }

  async installation(
    jwt: Secret,
    appId: number,
    installationId: number,
    now: Date,
  ): Promise<InstallationRead | undefined> {
    if (!Number.isSafeInteger(installationId) || installationId <= 0) return undefined;
    const answer = await this.call(
      'GET',
      `/app/installations/${String(installationId)}`,
      jwt,
      undefined,
      'json',
      [401],
    );
    // GitHub no longer takes this App's key: the App was deleted there, or the key revoked.
    if (answer.status === 401) throw appRefused();
    // 404 for an identifier that is no installation, or one of another App.
    if (answer.status === 404) return undefined;
    const read =
      answer.status === 200 ? installationRead(answer.body, installationId, appId, now) : undefined;
    if (!read) throw githubUnavailable();
    return read;
  }

  async installationToken(
    jwt: Secret,
    installationId: number,
    scope: TokenScope,
  ): Promise<{ token: Secret; expiresAt: Date } | undefined> {
    const answer = await this.call(
      'POST',
      `/app/installations/${String(installationId)}/access_tokens`,
      jwt,
      {
        ...(scope.repositoryIds ? { repository_ids: scope.repositoryIds } : {}),
        permissions: scope.permissions,
      },
      'json',
      // GitHub answers 422 when a repository asked for is not in the installation.
      scope.repositoryIds ? [422] : [],
    );
    if (answer.status === 422) return undefined;
    const token = answer.status === 201 ? installationTokenOf(answer.body) : undefined;
    if (!token) throw githubUnavailable();
    return token;
  }

  async repositories(
    token: Secret,
    installationId: number,
    limit: number,
  ): Promise<{ repositories: GithubRepository[]; truncated: boolean }> {
    const repositories: GithubRepository[] = [];
    for (let page = 1; repositories.length < limit; page++) {
      const answer = await this.call(
        'GET',
        `/installation/repositories?per_page=${String(PAGE)}&page=${String(page)}`,
        token,
      );
      const read =
        answer.status === 200 ? repositoryPageOf(answer.body, installationId) : undefined;
      if (!read) throw githubUnavailable();
      repositories.push(...read.repositories);
      if (read.repositories.length < PAGE || repositories.length >= read.total)
        return {
          repositories: repositories.slice(0, limit),
          truncated: repositories.length > limit,
        };
    }
    return { repositories: repositories.slice(0, limit), truncated: true };
  }

  async branchHead(token: Secret, fullName: string, branch: string): Promise<string | undefined> {
    // Checked here too: a `.` or `..` segment would be resolved to another resource.
    if (!validRepository(fullName, branch)) return undefined;
    const answer = await this.call(
      'GET',
      `/repos/${fullName.split('/').map(encodeURIComponent).join('/')}/branches/${encodeURIComponent(branch)}`,
      token,
    );
    if (answer.status === 404) return undefined;
    const sha = answer.status === 200 ? branchHeadOf(answer.body) : undefined;
    if (!sha) throw githubUnavailable();
    return sha;
  }

  async repository(
    token: Secret,
    installationId: number,
    repositoryId: number,
  ): Promise<GithubRepository | undefined> {
    const answer = await this.call('GET', `/repositories/${String(repositoryId)}`, token);
    if (answer.status === 404) return undefined;
    const repository =
      answer.status === 200 ? repositoryOf(answer.body, installationId) : undefined;
    // An answer about another repository is not this one's.
    if (!repository || repository.id !== repositoryId) throw githubUnavailable();
    return repository;
  }

  async file(
    token: Secret,
    fullName: string,
    path: string,
    commit: string,
  ): Promise<string | undefined> {
    // Checked here too: each part becomes a URL path segment, and the commit a query value.
    if (!validFullName(fullName) || !validConfigPath(path) || !validCommit(commit))
      return undefined;
    const segments = [...fullName.split('/'), 'contents', ...path.split('/')]
      .map(encodeURIComponent)
      .join('/');
    const answer = await this.call(
      'GET',
      `/repos/${segments}?ref=${commit}`,
      token,
      undefined,
      'raw',
    );
    if (answer.status === 404) return undefined;
    if (answer.status !== 200 || typeof answer.body !== 'string') throw githubUnavailable();
    return answer.body;
  }

  async tree(token: Secret, fullName: string, commit: string): Promise<RepositoryTree> {
    if (!validFullName(fullName) || !validCommit(commit)) throw githubUnavailable();
    const path = `/repos/${repositoryPath(fullName)}/git/trees/${commit}`;
    const read = async (query: string): Promise<RepositoryTree> => {
      const answer = await this.call(
        'GET',
        `${path}${query}`,
        token,
        undefined,
        'json',
        [],
        MAX_TREE,
      );
      const tree = answer.status === 200 ? repositoryTreeOf(answer.body) : undefined;
      if (!tree) throw githubUnavailable();
      return tree;
    };
    try {
      const all = await read('?recursive=1');
      if (all.whole) return all;
    } catch (error: unknown) {
      if (!(error instanceof GithubAnswerTooLarge)) throw error;
    }
    // Any part of a list that was cut could be missing: only a directory's own is whole.
    return { files: (await read('')).files, whole: false };
  }

  async text(
    token: Secret,
    fullName: string,
    path: string,
    commit: string,
    maxBytes: number,
  ): Promise<string | undefined> {
    if (!validFullName(fullName) || !validFilePath(path) || !validCommit(commit)) return undefined;
    try {
      const answer = await this.call(
        'GET',
        `/repos/${contentsPath(fullName, path)}?ref=${commit}`,
        token,
        undefined,
        'raw',
        [],
        maxBytes,
      );
      return typeof answer.body === 'string' ? answer.body : undefined;
    } catch (error: unknown) {
      if (error instanceof GithubAnswerTooLarge) return undefined;
      throw error;
    }
  }

  async fileAt(
    token: Secret,
    fullName: string,
    path: string,
    ref: string,
  ): Promise<RepositoryFile | undefined> {
    if (
      !validFullName(fullName) ||
      !validConfigPath(path) ||
      !(validCommit(ref) || validBranch(ref))
    )
      return undefined;
    const answer = await this.call(
      'GET',
      `/repos/${contentsPath(fullName, path)}?ref=${encodeURIComponent(ref)}`,
      token,
    );
    if (answer.status === 404) return undefined;
    const file =
      answer.status === 200 ? repositoryFileOf(answer.body, MAX_CONFIG_BYTES) : undefined;
    if (!file) throw githubUnavailable();
    return file;
  }

  async createBranch(
    token: Secret,
    fullName: string,
    branch: string,
    commit: string,
  ): Promise<boolean | 'refused'> {
    if (!validRepository(fullName, branch) || !validCommit(commit)) throw githubUnavailable();
    // GitHub answers 422 when the reference exists already, among other refusals.
    const answer = await this.call(
      'POST',
      `/repos/${repositoryPath(fullName)}/git/refs`,
      token,
      { ref: `refs/heads/${branch}`, sha: commit },
      'json',
      [422],
    );
    if (answer.status === 201) return true;
    // 422 also answers a validation or abuse check: the name is taken only if the branch exists,
    // and GitHub refused the branch otherwise. Only a failure to ask is GitHub unavailable.
    if (answer.status === 422)
      return (await this.branchHead(token, fullName, branch)) !== undefined ? false : 'refused';
    throw githubUnavailable();
  }

  async fastForwardBranch(
    token: Secret,
    fullName: string,
    branch: string,
    commit: string,
  ): Promise<boolean> {
    if (!validRepository(fullName, branch) || !validCommit(commit)) throw githubUnavailable();
    // Never forced: GitHub refuses (422) an update that is no fast-forward, so a branch holding
    // commits `commit` does not have keeps them.
    const answer = await this.call(
      'PATCH',
      `/repos/${repositoryPath(fullName)}/git/refs/${refPath(branch)}`,
      token,
      { sha: commit, force: false },
      'json',
      [422],
    );
    if (answer.status === 200) return true;
    if (answer.status === 404 || answer.status === 422) return false;
    throw githubUnavailable();
  }

  async commitMessage(
    token: Secret,
    fullName: string,
    commit: string,
  ): Promise<string | undefined> {
    if (!validFullName(fullName) || !validCommit(commit)) throw githubUnavailable();
    const answer = await this.call(
      'GET',
      `/repos/${repositoryPath(fullName)}/git/commits/${commit}`,
      token,
    );
    if (answer.status === 404) return undefined;
    const message = commitMessageOf(answer.body);
    if (message === undefined) throw githubUnavailable();
    return message;
  }

  async openPullRequestFrom(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
  ): Promise<OpenedPullRequest | undefined> {
    const first = await this.latestPullRequest(token, fullName, head, base, 'open');
    if (first === undefined) return undefined;
    const opened = openedPullRequestOf(first);
    if (!opened) throw githubUnavailable();
    return opened;
  }

  async pullRequestFrom(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
  ): Promise<ListedPullRequest | undefined> {
    // GitHub filters by the head a pull request recorded, which outlives a deleted branch.
    const first = await this.latestPullRequest(token, fullName, head, base, 'all');
    if (first === undefined) return undefined;
    const listed = listedPullRequestOf(first);
    if (!listed) throw githubUnavailable();
    return listed;
  }

  /** The latest pull request of our own `head` branch into `base`, in that state, unchecked. */
  private async latestPullRequest(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
    state: 'open' | 'all',
  ): Promise<unknown> {
    if (!validRepository(fullName, head) || !validBranch(base)) throw githubUnavailable();
    const owner = fullName.slice(0, fullName.indexOf('/'));
    const query = new URLSearchParams({ state, head: `${owner}:${head}`, base, per_page: '1' });
    const answer = await this.call(
      'GET',
      `/repos/${repositoryPath(fullName)}/pulls?${query.toString()}`,
      token,
    );
    if (!Array.isArray(answer.body)) throw githubUnavailable();
    return (answer.body as unknown[])[0];
  }

  async commits(
    token: Secret,
    fullName: string,
    head: string,
    page: number,
  ): Promise<ListedCommit[] | undefined> {
    if (!validFullName(fullName) || !validCommit(head) || !Number.isSafeInteger(page) || page < 1)
      throw githubUnavailable();
    const query = new URLSearchParams({
      sha: head,
      per_page: String(COMMIT_PAGE),
      page: String(page),
    });
    const answer = await this.call(
      'GET',
      `/repos/${repositoryPath(fullName)}/commits?${query.toString()}`,
      token,
    );
    if (answer.status === 404) return undefined;
    const commits = commitListOf(answer.body);
    if (!commits) throw githubUnavailable();
    return commits;
  }

  async writeFile(
    token: Secret,
    fullName: string,
    change: {
      readonly branch: string;
      readonly path: string;
      readonly text: string;
      readonly blobSha: string | null;
      readonly message: string;
    },
  ): Promise<WrittenCommit | 'refused'> {
    if (
      !validRepository(fullName, change.branch) ||
      !validConfigPath(change.path) ||
      (change.blobSha !== null && !validCommit(change.blobSha)) ||
      !validGitText(change.message, 'text') ||
      new TextEncoder().encode(change.text).length > MAX_CONFIG_BYTES
    )
      throw githubUnavailable();
    // 409: the blob is no longer the file's, or a rule refuses the push; 422: GitHub refused the
    // change itself, as a protected branch does, or as a file that exists does without its blob.
    const answer = await this.call(
      'PUT',
      `/repos/${contentsPath(fullName, change.path)}`,
      token,
      {
        message: change.message,
        content: Buffer.from(change.text, 'utf8').toString('base64'),
        ...(change.blobSha === null ? {} : { sha: change.blobSha }),
        branch: change.branch,
      },
      'json',
      [409, 422],
    );
    if (answer.status === 409 || answer.status === 422) return 'refused';
    // 201: the file is new.
    const written =
      answer.status === (change.blobSha === null ? 201 : 200)
        ? writtenCommitOf(answer.body)
        : undefined;
    if (!written) throw githubUnavailable();
    return written;
  }

  async createStatus(
    token: Secret,
    fullName: string,
    status: ShownStatus,
  ): Promise<'shown' | 'refused'> {
    if (
      !validFullName(fullName) ||
      !validCommit(status.commitSha) ||
      !validGitText(status.context, 'title') ||
      !validGitText(status.description, 'title')
    )
      throw githubUnavailable();
    // 403: the App may not write statuses there, or the repository is archived; 404: it does not
    // reach the repository any more; 422: GitHub does not have the commit, or has a thousand
    // statuses of that name on it. None of them changes by sending it again.
    const answer = await this.call(
      'POST',
      `/repos/${repositoryPath(fullName)}/statuses/${status.commitSha}`,
      token,
      {
        state: status.state,
        target_url: status.url,
        description: status.description,
        context: status.context,
      },
      'json',
      [403, 422],
    );
    if (answer.status === 201) return 'shown';
    if ([403, 404, 422].includes(answer.status)) return 'refused';
    throw githubUnavailable();
  }

  async openPullRequest(
    token: Secret,
    fullName: string,
    request: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
    },
  ): Promise<OpenedPullRequest | 'refused'> {
    if (
      !validRepository(fullName, request.head) ||
      !validBranch(request.base) ||
      !validGitText(request.title, 'title') ||
      !validGitText(request.body, 'text')
    )
      throw githubUnavailable();
    // 422: GitHub refused it, as when a pull request of that branch is open already.
    const answer = await this.call(
      'POST',
      `/repos/${repositoryPath(fullName)}/pulls`,
      token,
      { title: request.title, head: request.head, base: request.base, body: request.body },
      'json',
      [422],
    );
    if (answer.status === 422) return 'refused';
    const opened = answer.status === 201 ? openedPullRequestOf(answer.body) : undefined;
    if (!opened) throw githubUnavailable();
    return opened;
  }

  async revoke(token: Secret): Promise<boolean> {
    // 401: the token is no longer valid, which is what was asked. A token not revoked still
    // expires within the hour; the caller decides whether to ask again.
    try {
      const { status } = await this.call(
        'DELETE',
        '/installation/token',
        token,
        undefined,
        'json',
        [401],
      );
      return status === 204 || status === 401 || status === 404;
    } catch {
      return false;
    }
  }

  /**
   * One call. A `raw` answer is a file's bytes as text, read up to the largest shipkeep.yml
   * unless `max` says otherwise; any other is JSON, read up to `MAX_ANSWER`.
   */
  private async call(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    credential: Secret,
    body?: object,
    kind: 'json' | 'raw' = 'json',
    /** Statuses answered without a body instead of being GitHub unavailable. */
    expected: readonly number[] = [],
    max = kind === 'raw' ? MAX_CONFIG_BYTES : MAX_ANSWER,
  ): Promise<{ status: number; body: unknown }> {
    let response: Response;
    try {
      response = await this.send(`${API}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          accept: kind === 'raw' ? 'application/vnd.github.raw' : 'application/vnd.github+json',
          authorization: `Bearer ${credential.expose()}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'shipkeep',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw githubUnavailable();
    }
    // GitHub asks to slow down with a 403 or a 429: it refused nothing.
    if (slowDown(response)) {
      await discardGithubAnswer(response);
      throw githubUnavailable();
    }
    if (response.status === 204 || response.status === 404 || expected.includes(response.status)) {
      await discardGithubAnswer(response);
      return { status: response.status, body: undefined };
    }
    if (response.status < 200 || response.status >= 300) {
      await discardGithubAnswer(response);
      throw githubUnavailable();
    }
    if (kind === 'raw')
      return { status: response.status, body: await readGithubAnswer(response, max) };
    const text = await readGithubAnswer(response, max);
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      throw githubUnavailable();
    }
  }
}

/** One of GitHub's rate limits: a wait to respect, or no request left. */
function slowDown({ status, headers }: Response): boolean {
  return (
    status === 429 ||
    (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'))
  );
}

/** `owner/name`, each part a URL path segment. */
function repositoryPath(fullName: string): string {
  return fullName.split('/').map(encodeURIComponent).join('/');
}

/** `heads/<branch>`, each part of the branch a URL path segment. */
function refPath(branch: string): string {
  return ['heads', ...branch.split('/')].map(encodeURIComponent).join('/');
}

/** `owner/name/contents/path`, each part a URL path segment. */
function contentsPath(fullName: string, path: string): string {
  return [...fullName.split('/'), 'contents', ...path.split('/')].map(encodeURIComponent).join('/');
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
