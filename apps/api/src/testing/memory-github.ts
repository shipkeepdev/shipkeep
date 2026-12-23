import { createHash } from 'node:crypto';

import { ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import type { GithubApi } from '../modules/git/application/ports';

import { noGithubWrites } from './github-writes';

const sha = (value: string) => createHash('sha1').update(value).digest('hex');

/** A repository as GitHub keeps it: commits, branches and pull requests, in memory. */
export class MemoryRepository {
  readonly fullName: string;
  readonly commits = new Map<
    string,
    { message: string; parent: string | null; files: Map<string, string> }
  >();
  readonly branches = new Map<string, string>();
  readonly pulls: {
    number: number;
    head: string;
    headSha: string;
    title: string;
    body: string;
    state: 'open' | 'closed';
    merged: boolean;
    createdAt: Date;
  }[] = [];
  /** Commits written through the API. */
  written = 0;
  /** What GitHub does not take: a commit on the branch, a new branch, or anything for a while. */
  refuses: 'commits' | 'everything' | undefined;
  unavailable = 0;
  /** Runs once GitHub took a commit, before it answers. */
  afterWrite: ((commit: string) => Promise<unknown>) | undefined;
  /** Runs once, before GitHub says where a branch is. */
  beforeLook: (() => Promise<unknown>) | undefined;

  constructor(
    readonly id: number,
    files: Record<string, string>,
    name = `r${String(id)}`,
  ) {
    this.fullName = `acme-corp/${name}`;
    this.commit('main', files, 'First commit');
  }

  get head(): string {
    return this.branches.get('main') ?? '';
  }

  /** Adds `files` to what `branch` holds. */
  commit(branch: string, files: Record<string, string>, message: string): string {
    const parent = this.branches.get(branch) ?? null;
    const all = new Map([...this.at(parent), ...Object.entries(files)]);
    const commit = sha(`${this.fullName}/${String(this.commits.size)}/${message}`);
    this.commits.set(commit, { message, parent, files: all });
    this.branches.set(branch, commit);
    return commit;
  }

  at(ref: string | null): Map<string, string> {
    return (
      this.commits.get(this.branches.get(ref ?? '') ?? ref ?? '')?.files ??
      new Map<string, string>()
    );
  }

  /** What merging the pull request on GitHub leaves on main. */
  merge(number: number): string {
    const pull = this.pulls.find((one) => one.number === number);
    if (!pull) throw new Error('No such pull request.');
    Object.assign(pull, { state: 'closed', merged: true });
    return this.commit(
      'main',
      Object.fromEntries(this.at(pull.headSha)),
      `Merge #${String(number)}`,
    );
  }
}

/**
 * GitHub's API over repositories kept in memory, writes included: what a suite that reads and writes
 * repositories needs of it. `GithubStandIn` answers over HTTP, for the App and its installations.
 */
export function memoryGithub(repositories: ReadonlyMap<number, MemoryRepository>): GithubApi {
  const named = (fullName: string) => {
    const found = [...repositories.values()].find((one) => one.fullName === fullName);
    if (!found) throw new Error('No such repository.');
    return found;
  };
  return {
    ...noGithubWrites,
    appJwt: (appId) => new Secret(`jwt-for-${String(appId)}`),
    installationToken: () =>
      Promise.resolve({
        token: new Secret('ghs_token_for_launch'),
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    repositories: (_token, installationId) =>
      Promise.resolve({
        repositories: [...repositories.values()].map(({ id, fullName }) => ({
          installationId,
          id,
          fullName,
          defaultBranch: 'main',
          private: true,
        })),
        truncated: false,
      }),
    repository: (_token, installationId, id) => {
      const found = repositories.get(id);
      return Promise.resolve(
        found && {
          installationId,
          id,
          fullName: found.fullName,
          defaultBranch: 'main',
          private: true,
        },
      );
    },
    branchHead: async (_token, fullName, branch) => {
      const repo = named(fullName);
      const { beforeLook } = repo;
      repo.beforeLook = undefined;
      await beforeLook?.();
      return repo.branches.get(branch);
    },
    tree: (_token, fullName, commit) =>
      Promise.resolve({
        files: new Map([...named(fullName).at(commit)].map(([path, text]) => [path, text.length])),
        whole: true,
      }),
    text: (_token, fullName, path, commit) => Promise.resolve(named(fullName).at(commit).get(path)),
    file: (_token, fullName, path, commit) => Promise.resolve(named(fullName).at(commit).get(path)),
    fileAt: (_token, fullName, path, ref) => {
      const text = named(fullName).at(ref).get(path);
      return Promise.resolve(text === undefined ? undefined : { blobSha: sha(text), text });
    },
    createBranch: (_token, fullName, branch, commit) => {
      const repo = named(fullName);
      if (repo.refuses === 'everything') return Promise.resolve('refused');
      if (repo.branches.has(branch)) return Promise.resolve(false);
      repo.branches.set(branch, commit);
      return Promise.resolve(true);
    },
    commitMessage: (_token, fullName, commit) =>
      Promise.resolve(named(fullName).commits.get(commit)?.message),
    writeFile: async (_token, fullName, { branch, path, text, blobSha, message }) => {
      const repo = named(fullName);
      if (repo.unavailable > 0) {
        repo.unavailable--;
        throw new ServiceUnavailableException('GitHub could not be reached.');
      }
      if (repo.refuses && branch === 'main') return 'refused';
      const now = repo.at(branch).get(path);
      if ((now === undefined ? null : sha(now)) !== blobSha) return 'refused';
      const commit = repo.commit(branch, { [path]: text }, message);
      repo.written++;
      await repo.afterWrite?.(commit);
      return { commitSha: commit, url: `https://github.com/${fullName}/commit/${commit}` };
    },
    openPullRequestFrom: (_token, fullName, head) => {
      const open = named(fullName).pulls.find((one) => one.head === head && one.state === 'open');
      return Promise.resolve(
        open && {
          number: open.number,
          url: `https://github.com/${fullName}/pull/${String(open.number)}`,
        },
      );
    },
    openPullRequest: (_token, fullName, { head, title, body }) => {
      const repo = named(fullName);
      const number = repo.pulls.length + 1;
      repo.pulls.push({
        number,
        head,
        headSha: repo.branches.get(head) ?? '',
        title,
        body,
        state: 'open',
        merged: false,
        createdAt: new Date(),
      });
      return Promise.resolve({
        number,
        url: `https://github.com/${fullName}/pull/${String(number)}`,
      });
    },
    pullRequestFrom: (_token, fullName, head) => {
      const pull = named(fullName)
        .pulls.filter((one) => one.head === head)
        .at(-1);
      return Promise.resolve(
        pull && {
          number: pull.number,
          url: `https://github.com/${fullName}/pull/${String(pull.number)}`,
          headSha: pull.headSha,
          state: pull.state,
          merged: pull.merged,
          createdAt: pull.createdAt,
        },
      );
    },
    commits: (_token, fullName, head) => {
      const repo = named(fullName);
      const listed: { sha: string; message: string }[] = [];
      for (let at: string | null = head; at !== null;) {
        const commit = repo.commits.get(at);
        if (!commit) break;
        listed.push({ sha: at, message: commit.message });
        at = commit.parent;
      }
      return Promise.resolve(listed);
    },
    revoke: () => Promise.resolve(true),
  };
}
