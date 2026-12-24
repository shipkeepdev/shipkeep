import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConflictError, InvalidInputError, type Secret } from '@shipkeep/domain';

import type {
  ChangePullRequest,
  RepositoryConfig,
  RepositoryConfigChange,
  RepositoryConfigFile,
  RepositoryLocation,
  RepositoryLook,
  RepositorySource,
  ShownStatus,
  WriteFence,
  WrittenConfigChange,
} from '../../apps/application/ports';
import { configFileChanged, configFileExists } from '../../apps/domain/config-file';
import {
  ChangeLookupIncomplete,
  ChangePartlyWritten,
  type OpenedPullRequest,
  type TokenScope,
  validBranch,
  validCommit,
  validConfigPath,
} from '../domain/github-api';
import { appMissing } from '../domain/github-app';

import {
  GIT_TRANSACTION,
  GITHUB_API,
  GITHUB_APP_STORE,
  type GitTransaction,
  type GithubApi,
  type GithubAppStore,
} from './ports';

/**
 * A Git application's shipkeep.yml, read through a GitHub App of the organization (ADR 0031). The
 * installation must be one of its Apps' that GitHub has not suspended, and it is read as the App it
 * belongs to (ADR 0042). Each read mints a token for the one repository with `contents: read`, and
 * revokes it once read. The repository is found by GitHub's identifier, so a renamed repository is
 * still the same one, and a repository the installation no longer reaches is refused. GitHub is
 * asked outside any transaction.
 */
@Injectable()
export class GithubSources implements RepositorySource {
  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    @Inject(GITHUB_API) private readonly github: GithubApi,
    @Inject(GIT_TRANSACTION) private readonly transaction: GitTransaction,
  ) {}

  async read(
    organizationId: string,
    location: RepositoryLocation,
    commit?: string,
  ): Promise<RepositoryConfig> {
    if (!validBranch(location.branch))
      throw new InvalidInputError('invalid_branch', 'This is not a branch name Git allows.');
    if (!validConfigPath(location.configPath))
      throw new InvalidInputError(
        'invalid_config_path',
        'The configuration path must be a relative path to a .yml or .yaml file, without .. segments.',
      );
    if (commit !== undefined && !validCommit(commit))
      throw new InvalidInputError('invalid_commit', 'This is not a full commit hash.');
    const { token } = await this.mint(organizationId, location);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const head =
        commit ?? (await this.github.branchHead(token, repository.fullName, location.branch));
      if (!head)
        throw new InvalidInputError(
          'github_branch_not_found',
          'This branch does not exist in the repository.',
          { branch: location.branch },
        );
      const text = await this.github.file(token, repository.fullName, location.configPath, head);
      if (text === undefined)
        throw new InvalidInputError(
          'github_config_not_found',
          'The repository has no file at this path on that commit.',
          { configPath: location.configPath, commit: head },
        );
      return { fullName: repository.fullName, commitSha: head, text };
    } finally {
      await this.github.revoke(token);
    }
  }

  async readForChange(
    organizationId: string,
    location: RepositoryLocation,
  ): Promise<RepositoryConfigFile> {
    if (!validBranch(location.branch) || !validConfigPath(location.configPath))
      throw new InvalidInputError(
        'invalid_repository_location',
        'This application names a branch or a path Git does not allow.',
      );
    const { token } = await this.mint(organizationId, location);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const head = await this.github.branchHead(token, repository.fullName, location.branch);
      if (!head)
        throw new InvalidInputError(
          'github_branch_not_found',
          'This branch does not exist in the repository.',
          { branch: location.branch },
        );
      // At the head's commit, not the branch: the file and the commit are read together.
      const file = await this.github.fileAt(token, repository.fullName, location.configPath, head);
      if (!file)
        throw new InvalidInputError(
          'github_config_not_found',
          'The repository has no file at this path on that commit.',
          { configPath: location.configPath, commit: head },
        );
      return {
        fullName: repository.fullName,
        commitSha: head,
        text: file.text,
        blobSha: file.blobSha,
      };
    } finally {
      await this.github.revoke(token);
    }
  }

  async look<T>(
    organizationId: string,
    location: { installationId: number; repositoryId: number; branch?: string },
    reader: (look: RepositoryLook) => Promise<T>,
  ): Promise<T> {
    if (location.branch !== undefined && !validBranch(location.branch))
      throw new InvalidInputError('invalid_branch', 'This is not a branch name Git allows.');
    const lapses = Date.now() + LOOK_MS;
    const { token } = await this.mint(organizationId, location);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const { fullName } = repository;
      const branch = location.branch ?? repository.defaultBranch;
      const commitSha = await this.github.branchHead(token, fullName, branch);
      if (!commitSha)
        throw new InvalidInputError(
          'github_branch_not_found',
          'This branch does not exist in the repository.',
          { branch },
        );
      const { files, whole } = await this.github.tree(token, fullName, commitSha);
      let read = 0;
      return await reader({
        fullName,
        branch,
        commitSha,
        files: files.keys(),
        whole,
        text: async (path) => {
          // The size is known before the file is asked for: a large one costs nothing.
          if ((files.get(path) ?? Infinity) > MAX_LOOK_BYTES) return undefined;
          if (++read > MAX_LOOK_FILES || Date.now() > lapses)
            throw new ServiceUnavailableException(
              'Reading this repository took too long. Try again in a moment.',
            );
          return this.github.text(token, fullName, path, commitSha, MAX_LOOK_BYTES);
        },
      });
    } finally {
      await this.github.revoke(token);
    }
  }

  async writeConfig(
    organizationId: string,
    location: RepositoryLocation,
    change: RepositoryConfigChange,
    fence?: WriteFence,
  ): Promise<WrittenConfigChange> {
    if (!validBranch(location.branch) || !validConfigPath(location.configPath))
      throw new InvalidInputError(
        'invalid_repository_location',
        'This application names a branch or a path Git does not allow.',
      );
    // Made by RepositoryConfigs: anything else is a programming error, not a request's.
    if (!CHANGE_ID.test(change.changeId)) throw new Error('a configuration change has no name');
    // Checked right before each write: none starts once another attempt may take over (#600).
    const inTime = () => {
      if (fence && !fence.inTime()) throw new Error('the claim on this change is about to lapse');
    };
    const { token } = await this.mint(organizationId, location, WRITE);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const { fullName } = repository;
      // Every commit of the change carries its name (#214): an attempt that repeats an earlier one
      // finds what that one wrote.
      const marker = changeMarker(change.changeId);
      // The pull request's branch is named after the change, so a repeated attempt finds it.
      const branch = changeBranch(change.changeId);
      // An earlier attempt committed the change on its branch: only its pull request may be
      // missing, and it is opened from there, whatever the file did since (CodeRabbit on #704).
      const committed = await this.github.branchHead(token, fullName, branch);
      if (
        committed &&
        (await this.github.commitMessage(token, fullName, committed))?.includes(marker)
      )
        return await this.pullRequest(token, fullName, branch, committed, location, change, inTime);
      const head = await this.github.branchHead(token, fullName, location.branch);
      if (!head)
        throw new InvalidInputError(
          'github_branch_not_found',
          'This branch does not exist in the repository.',
          { branch: location.branch },
        );
      const current = await this.github.fileAt(token, fullName, location.configPath, head);
      const moved = () => (change.blobSha === null ? configFileExists() : configFileChanged());
      if ((current?.blobSha ?? null) !== change.blobSha) throw moved();
      const message = `${change.title}\n\n${change.body}\n\n${marker}`;
      const file = {
        path: location.configPath,
        text: change.text,
        blobSha: change.blobSha,
        message,
      };
      if (change.mode === 'commit') {
        inTime();
        const written = await this.github.writeFile(token, fullName, {
          ...file,
          branch: location.branch,
        });
        if (written !== 'refused') return { via: 'commit', ...written };
        // Refused: the file changed meanwhile, or a rule protects the branch. On an unchanged
        // file the change becomes a pull request, the more reversible (ADR 0031).
        const now = await this.github.fileAt(token, fullName, location.configPath, location.branch);
        if ((now?.blobSha ?? null) !== change.blobSha) throw moved();
      }
      inTime();
      const created = await this.github.createBranch(token, fullName, branch, head);
      if (created === 'refused') throw refusedChange();
      let commitSha: string;
      let at = created ? head : await this.github.branchHead(token, fullName, branch);
      if (
        at &&
        at !== head &&
        !(await this.github.commitMessage(token, fullName, at))?.includes(marker)
      ) {
        // A branch of the change's name an earlier attempt left behind, at an older head, without
        // the change: moved up to the head, only as a fast-forward, so a branch holding commits the
        // head does not have is never moved nor written over (CodeRabbit on #704).
        inTime();
        if (!(await this.github.fastForwardBranch(token, fullName, branch, head)))
          throw refusedChange();
        at = head;
      }
      if (at === head) {
        // A new branch, or one an earlier attempt made but did not write to yet.
        inTime();
        const written = await this.github.writeFile(token, fullName, { ...file, branch });
        // Nothing of the change is on its branch, which stays at the head: GitHub deletes a ref
        // unconditionally, so it is left rather than risk deleting what another writer put there,
        // and named in the refusal so that whoever records it says so (CodeRabbit on #704). A
        // later attempt takes it up again.
        if (written === 'refused') throw refusedChange({ branch, branchHead: head });
        commitSha = written.commitSha;
      } else if (at) {
        // An earlier attempt committed the change there meanwhile.
        commitSha = at;
      } else {
        // The branch went meanwhile: nothing is written.
        throw refusedChange();
      }
      return await this.pullRequest(token, fullName, branch, commitSha, location, change, inTime);
    } finally {
      await this.github.revoke(token);
    }
  }

  /**
   * The pull request of a change committed on its branch: the open one, or a new one. A refusal
   * now is not one of the change, which exists on its branch: it is tried again later.
   */
  private async pullRequest(
    token: Secret,
    fullName: string,
    branch: string,
    commitSha: string,
    location: RepositoryLocation,
    change: RepositoryConfigChange,
    inTime: () => void,
  ): Promise<WrittenConfigChange> {
    let opened: OpenedPullRequest | 'refused' | undefined = await this.github.openPullRequestFrom(
      token,
      fullName,
      branch,
      location.branch,
    );
    if (!opened) {
      inTime();
      opened = await this.github.openPullRequest(token, fullName, {
        head: branch,
        base: location.branch,
        title: change.title,
        body: change.body,
      });
    }
    if (opened === 'refused') throw new ChangePartlyWritten();
    return { via: 'pull_request', commitSha, branch, ...opened };
  }

  async writtenChange(
    organizationId: string,
    location: RepositoryLocation,
    changeId: string,
    base?: string,
    since?: Date,
  ): Promise<WrittenConfigChange | undefined> {
    if (
      !validBranch(location.branch) ||
      !CHANGE_ID.test(changeId) ||
      (base !== undefined && !validCommit(base))
    )
      return undefined;
    const { token } = await this.mint(organizationId, location, LOOKUP);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const { fullName } = repository;
      const marker = changeMarker(changeId);
      // Its pull request, whatever became of it since, its branch deleted included: the branch
      // is named after the change, and the pull request's head commit must carry the change's
      // whole name, not only the 16 hex its branch keeps (CodeRabbit on #703).
      const branch = changeBranch(changeId);
      const pull = await this.github.pullRequestFrom(token, fullName, branch, location.branch);
      // One closed without being merged before the operation began was an earlier, deliberate
      // write its author closed: sent again, the change opens another (CodeRabbit on #704).
      const earlier =
        since !== undefined &&
        pull?.state === 'closed' &&
        !pull.merged &&
        pull.createdAt.getTime() < since.getTime();
      if (
        pull &&
        !earlier &&
        (await this.github.commitMessage(token, fullName, pull.headSha))?.includes(marker)
      )
        return {
          via: 'pull_request',
          commitSha: pull.headSha,
          branch,
          number: pull.number,
          url: pull.url,
        };
      const head = await this.github.branchHead(token, fullName, location.branch);
      if (!head) return undefined;
      const commit =
        base === undefined
          ? (await this.github.commitMessage(token, fullName, head))?.includes(marker)
            ? head
            : undefined
          : await this.since(token, fullName, head, base, marker);
      return commit
        ? {
            via: 'commit',
            commitSha: commit,
            url: `https://github.com/${fullName}/commit/${commit}`,
          }
        : undefined;
    } finally {
      await this.github.revoke(token);
    }
  }

  async changePullRequest(
    organizationId: string,
    location: RepositoryLocation,
    changeId: string,
  ): Promise<ChangePullRequest | undefined> {
    if (!validBranch(location.branch) || !CHANGE_ID.test(changeId)) return undefined;
    const { token } = await this.mint(organizationId, location, LOOKUP);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) throw unreachable();
      const pull = await this.github.pullRequestFrom(
        token,
        repository.fullName,
        changeBranch(changeId),
        location.branch,
      );
      return (
        pull && {
          number: pull.number,
          url: pull.url,
          state: pull.merged ? 'merged' : pull.state,
        }
      );
    } finally {
      await this.github.revoke(token);
    }
  }

  /**
   * The commit carrying `marker` among the branch's commits since `base`, newest first, so that
   * later commits never hide it (#600). Reaching `base`, or the history's end, without it: it is
   * not there. Past MAX_LOOKUP_COMMITS without either, nobody can tell yet.
   */
  private async since(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
    marker: string,
  ): Promise<string | undefined> {
    let seen = 0;
    for (let page = 1; ; page++) {
      const commits = await this.github.commits(token, fullName, head, page);
      // The head moved away meanwhile: the history read so far tells nothing.
      if (!commits) throw new ChangeLookupIncomplete();
      for (const commit of commits) {
        // A candidate past the bound is never read: the change could be it.
        if (seen === MAX_LOOKUP_COMMITS) throw new ChangeLookupIncomplete();
        seen++;
        if (commit.sha === base) return undefined;
        if (commit.message.includes(marker)) return commit.sha;
      }
      // A short page ends the history, even one that ends right at the bound (CodeRabbit on #703).
      if (commits.length < COMMIT_PAGE) return undefined;
    }
  }

  async buildAccess(
    organizationId: string,
    location: { installationId: number; repositoryId: number },
  ): Promise<{ url: string; token: Secret; expiresAt: Date }> {
    const minted = await this.mint(organizationId, location);
    let fullName: string | undefined;
    try {
      fullName = (
        await this.github.repository(minted.token, location.installationId, location.repositoryId)
      )?.fullName;
    } catch (error: unknown) {
      await this.github.revoke(minted.token);
      throw error;
    }
    if (!fullName) {
      await this.github.revoke(minted.token);
      throw unreachable();
    }
    return { url: `https://github.com/${fullName}.git`, ...minted };
  }

  async revoke(token: Secret): Promise<boolean> {
    return this.github.revoke(token);
  }

  async showStatus(
    organizationId: string,
    location: { installationId: number; repositoryId: number },
    status: ShownStatus,
  ): Promise<boolean> {
    const { token } = await this.mint(organizationId, location, SHOW);
    try {
      const repository = await this.github.repository(
        token,
        location.installationId,
        location.repositoryId,
      );
      if (!repository) return false;
      return (await this.github.createStatus(token, repository.fullName, status)) === 'shown';
    } finally {
      await this.github.revoke(token);
    }
  }

  installations(organizationId: string): Promise<number[]> {
    return this.transaction.runTenant(organizationId, async () =>
      (await this.store.installations(organizationId))
        .filter(({ suspended }) => !suspended)
        .map(({ installationId }) => installationId),
    );
  }

  async locate(
    organizationId: string,
    repositoryId: number,
  ): Promise<{ installationId: number; fullName: string }> {
    let unanswered: ServiceUnavailableException | ConflictError | undefined;
    for (const installationId of await this.installations(organizationId))
      try {
        const { token } = await this.mint(organizationId, { installationId, repositoryId });
        try {
          const found = await this.github.repository(token, installationId, repositoryId);
          if (found) return { installationId, fullName: found.fullName };
        } finally {
          await this.github.revoke(token);
        }
      } catch (error: unknown) {
        // This installation does not include the repository, or has just gone: another one may.
        if (error instanceof InvalidInputError) continue;
        // One GitHub does not answer for, or whose App can no longer be used, must not hide another
        // that reaches it.
        if (!(error instanceof ServiceUnavailableException || error instanceof ConflictError))
          throw error;
        unanswered = error;
      }
    throw unanswered ?? unreachable();
  }

  /**
   * A token of the App an installation belongs to, that reads one repository's contents, once the
   * installation is checked. GitHub is asked outside any transaction.
   */
  private async mint(
    organizationId: string,
    location: { installationId: number; repositoryId: number },
    permissions: TokenScope['permissions'] = READ,
  ): Promise<{ token: Secret; expiresAt: Date }> {
    const app = await this.transaction.runTenant(organizationId, async () => {
      const installation = (await this.store.installations(organizationId)).find(
        ({ installationId }) => installationId === location.installationId,
      );
      if (installation && !installation.suspended)
        return this.store.credentials(organizationId, installation.appId);
      if ((await this.store.apps(organizationId)).length === 0) throw appMissing();
      return undefined;
    });
    if (!app)
      throw new InvalidInputError(
        'github_installation_unavailable',
        'The GitHub App is not installed there, or GitHub suspended or removed that installation.',
      );
    const jwt = this.github.appJwt(app.appId, app.privateKey, new Date());
    const minted = await this.github.installationToken(jwt, location.installationId, {
      repositoryIds: [location.repositoryId],
      permissions,
    });
    // GitHub refuses a token for a repository the installation does not include.
    if (!minted) throw unreachable();
    return minted;
  }
}

/** A change's name, as `RepositoryConfigs` makes it: a SHA-256 in hex. */
const CHANGE_ID = /^[0-9a-f]{64}$/;

/** The line every commit of a change carries, at the end of its message. */
function changeMarker(changeId: string): string {
  return `Shipkeep-Change: ${changeId}`;
}

/** The branch of a change's pull request, named after the change. */
function changeBranch(changeId: string): string {
  return `shipkeep/config-${changeId.slice(0, 16)}`;
}

/** The commits a lookup reads since a change's base, at most (ADR 0036), and how many a page has. */
const MAX_LOOKUP_COMMITS = 250;
const COMMIT_PAGE = 100;

/** What one look at a repository reads at most (ADR 0039): files, bytes of each, and time. */
const MAX_LOOK_FILES = 20;
const MAX_LOOK_BYTES = 64 * 1024;
const LOOK_MS = 20_000;

/** What reading a repository's file needs, and what writing a change of it needs (ADR 0031). */
const READ: TokenScope['permissions'] = { contents: 'read', metadata: 'read' };
/** What looking up an earlier attempt of a change needs: its commits, and its pull request. */
const LOOKUP: TokenScope['permissions'] = {
  contents: 'read',
  metadata: 'read',
  pull_requests: 'read',
};
const WRITE: TokenScope['permissions'] = {
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
};

/** What showing a deployment on its commit needs (#845). */
const SHOW: TokenScope['permissions'] = { statuses: 'write', metadata: 'read' };

/** GitHub took the branch but not the change: a rule of the repository refuses it. */
function refusedChange(left?: { branch: string; branchHead: string }): ConflictError {
  return new ConflictError(
    'repository_refused_change',
    'GitHub refused the change: a rule of the repository may forbid it. Change the file in the repository.',
    left,
  );
}

function unreachable(): InvalidInputError {
  return new InvalidInputError(
    'github_repository_unavailable',
    'The GitHub App does not reach this repository: add it to the installation on GitHub.',
  );
}
