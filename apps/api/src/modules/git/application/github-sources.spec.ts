import { ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { describe, expect, it, vi } from 'vitest';

import type { RepositoryConfigChange } from '../../apps/application/ports';
import type { TokenScope } from '../domain/github-api';

import { GithubSources } from './github-sources';
import type { GitTransaction, GithubApi, GithubAppStore } from './ports';

const HEAD = 'a'.repeat(40);
const BLOB = 'b'.repeat(40);
const COMMIT = 'c'.repeat(40);
const location = {
  installationId: 7,
  repositoryId: 70,
  branch: 'main',
  configPath: 'shipkeep.yml',
};
/** An installation in place, of the App whose identifier is 1. */
const installed = (installationId: number) => ({ installationId, appId: 1, suspended: false });
/** The change's name, as RepositoryConfigs makes it, its marker, and its pull request's branch. */
const ID = 'ab'.repeat(32);
const MARKER = `Shipkeep-Change: ${ID}`;
const BRANCH = `shipkeep/config-${ID.slice(0, 16)}`;
const change = (mode: 'commit' | 'pull_request'): RepositoryConfigChange => ({
  changeId: ID,
  blobSha: BLOB,
  text: 'version: 1\n',
  title: 'Change the configuration of web',
  body: 'Made in Shipkeep.',
  mode,
});

/**
 * A repository whose file has blob BLOB at HEAD, on `main`. `refuse` makes GitHub refuse writes to
 * a branch; `existing` are branches there already, at a commit; `messages` are commits' messages;
 * `open` the pull requests open from a branch; `refuseBranch` makes GitHub refuse a new branch.
 */
function world(
  options: {
    refuse?: string;
    blobAfterRefusal?: string;
    existing?: Record<string, string>;
    messages?: Record<string, string>;
    open?: Record<string, { number: number; url: string }>;
    /**
     * The latest pull request of a branch whatever its state, as a lookup reads it: its branch
     * may have been deleted since (#703).
     */
    pullRequests?: Record<
      string,
      {
        number: number;
        url: string;
        headSha: string;
        state?: 'open' | 'closed';
        merged?: boolean;
        createdAt?: Date;
      }
    >;
    /** The branch's history from its head, newest first, when a lookup lists it. */
    history?: string[];
    refuseBranch?: boolean;
    /** GitHub refuses the pull request, as it does with 422. */
    refusePull?: boolean;
    /** The file's blob on main now, when it changed since the change was made; null without one. */
    mainBlob?: string | null;
    /** Branches holding commits main does not: moving them to its head is no fast-forward. */
    diverged?: string[];
  } = {},
) {
  const writes: { branch: string; message: string; blobSha: string | null }[] = [];
  const branches: string[] = [];
  const pulls: { head: string; base: string; title: string }[] = [];
  const scopes: TokenScope[] = [];
  const revoked: string[] = [];
  const forwarded: string[] = [];
  const heads: Record<string, string> = { main: HEAD, ...options.existing };
  const messages: Record<string, string> = { ...options.messages };
  let refused = false;
  const github = {
    appJwt: () => new Secret('jwt'),
    installationToken: (_jwt: Secret, _installation: number, scope: TokenScope) => {
      scopes.push(scope);
      return Promise.resolve({ token: new Secret('ghs_token_write'), expiresAt: new Date() });
    },
    repository: () =>
      Promise.resolve({
        installationId: 7,
        id: 70,
        fullName: 'acme-corp/web',
        defaultBranch: 'main',
        private: true,
      }),
    branchHead: (_token: Secret, _fullName: string, branch: string) =>
      Promise.resolve(heads[branch]),
    fileAt: (_token: Secret, _fullName: string, _path: string, ref: string) => {
      const onMain = options.mainBlob === undefined ? BLOB : options.mainBlob;
      const blobSha =
        refused && ref === 'main'
          ? (options.blobAfterRefusal ?? BLOB)
          : ref === HEAD || ref === 'main'
            ? onMain
            : BLOB;
      return Promise.resolve(
        blobSha === null ? undefined : { blobSha, text: 'version: 1\nname: web\n' },
      );
    },
    createBranch: (_token: Secret, _fullName: string, branch: string, commit: string) => {
      expect(commit).toBe(HEAD);
      if (options.refuseBranch) return Promise.resolve('refused' as const);
      if (heads[branch]) return Promise.resolve(false);
      heads[branch] = commit;
      branches.push(branch);
      return Promise.resolve(true);
    },
    commitMessage: (_token: Secret, _fullName: string, commit: string) =>
      Promise.resolve(messages[commit]),
    writeFile: (
      _token: Secret,
      _fullName: string,
      file: { branch: string; message: string; blobSha: string | null },
    ) => {
      if (file.branch === options.refuse) {
        refused = true;
        return Promise.resolve('refused' as const);
      }
      writes.push({ branch: file.branch, message: file.message, blobSha: file.blobSha });
      heads[file.branch] = COMMIT;
      messages[COMMIT] = file.message;
      return Promise.resolve({
        commitSha: COMMIT,
        url: `https://github.com/acme-corp/web/commit/${COMMIT}`,
      });
    },
    openPullRequestFrom: (_token: Secret, _fullName: string, head: string) =>
      Promise.resolve(options.open?.[head]),
    pullRequestFrom: (_token: Secret, _fullName: string, head: string, base: string) => {
      expect(base).toBe('main');
      const pull = options.pullRequests?.[head];
      return Promise.resolve(
        pull && {
          state: 'open' as const,
          merged: false,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          ...pull,
        },
      );
    },
    commits: (_token: Secret, _fullName: string, head: string, page: number) => {
      expect(head).toBe(heads['main']);
      if (options.history === undefined) return Promise.resolve(undefined);
      return Promise.resolve(
        (options.history ?? []).slice((page - 1) * 100, page * 100).map((sha) => ({
          sha,
          message: messages[sha] ?? 'Another change',
        })),
      );
    },
    openPullRequest: (
      _token: Secret,
      _fullName: string,
      request: { head: string; base: string; title: string },
    ) => {
      if (options.refusePull) return Promise.resolve('refused' as const);
      pulls.push({ head: request.head, base: request.base, title: request.title });
      return Promise.resolve({ number: 12, url: 'https://github.com/acme-corp/web/pull/12' });
    },
    fastForwardBranch: (_token: Secret, _fullName: string, branch: string, commit: string) => {
      if (options.diverged?.includes(branch) || !(branch in heads)) return Promise.resolve(false);
      forwarded.push(branch);
      heads[branch] = commit;
      return Promise.resolve(true);
    },
    revoke: (token: Secret) => {
      revoked.push(token.expose());
      return Promise.resolve(true);
    },
  } as unknown as GithubApi;
  const store = {
    credentials: () => Promise.resolve({ appId: 1, privateKey: new Secret('key') }),
    installations: () => Promise.resolve([installed(7)]),
  } as unknown as GithubAppStore;
  const transaction = {
    runTenant: (_org: string, work: () => Promise<unknown>) => work(),
  } as unknown as GitTransaction;
  return {
    sources: new GithubSources(store, github, transaction),
    writes,
    branches,
    pulls,
    scopes,
    revoked,
    forwarded,
    heads,
  };
}

describe("a change of a Git application's file, written to its repository (#214)", () => {
  it('commits on the branch in commit mode, with a write token given back', async () => {
    const w = world();
    expect(await w.sources.writeConfig('org', location, change('commit'))).toEqual({
      via: 'commit',
      commitSha: COMMIT,
      url: `https://github.com/acme-corp/web/commit/${COMMIT}`,
    });
    expect(w.writes).toEqual([
      {
        branch: 'main',
        message: `Change the configuration of web\n\nMade in Shipkeep.\n\n${MARKER}`,
        blobSha: BLOB,
      },
    ]);
    expect(w.pulls).toEqual([]);
    expect(w.scopes).toEqual([
      {
        repositoryIds: [70],
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      },
    ]);
    expect(w.revoked).toEqual(['ghs_token_write']);
  });

  it('opens a pull request from a branch named after the change in pull request mode', async () => {
    const w = world();
    const written = await w.sources.writeConfig('org', location, change('pull_request'));
    expect(written).toEqual({
      via: 'pull_request',
      commitSha: COMMIT,
      branch: BRANCH,
      number: 12,
      url: 'https://github.com/acme-corp/web/pull/12',
    });
    expect(w.branches).toEqual([BRANCH]);
    expect(w.writes.map((write) => write.branch)).toEqual(w.branches);
    expect(w.pulls).toEqual([
      { head: w.branches[0], base: 'main', title: 'Change the configuration of web' },
    ]);
  });

  it('makes a pull request of a commit a protected branch refuses, on an unchanged file', async () => {
    const w = world({ refuse: 'main' });
    expect(await w.sources.writeConfig('org', location, change('commit'))).toMatchObject({
      via: 'pull_request',
      number: 12,
    });
    expect(w.writes.map((write) => write.branch)).toEqual(w.branches);
  });

  it('writes nothing over a file changed since the change was made', async () => {
    // Refused because the file changed meanwhile: no pull request either.
    const raced = world({ refuse: 'main', blobAfterRefusal: 'd'.repeat(40) });
    await expect(
      raced.sources.writeConfig('org', location, change('commit')),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect(raced.pulls).toEqual([]);
    expect(raced.revoked).toHaveLength(1);
    // Changed before anything was written.
    const stale = world();
    await expect(
      stale.sources.writeConfig('org', location, {
        ...change('pull_request'),
        blobSha: 'e'.repeat(40),
      }),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect(stale.writes).toEqual([]);
    expect(stale.branches).toEqual([]);
  });

  // ADR 0039: the first file of an application is created, never written over one there already.
  it('creates no file where there is one, and says that rather than that it changed', async () => {
    const first = { ...change('commit'), blobSha: null };
    const there = world();
    await expect(there.sources.writeConfig('org', location, first)).rejects.toMatchObject({
      code: 'config_file_exists',
    });
    expect([there.writes, there.branches, there.pulls]).toEqual([[], [], []]);
    // None at the head, then one when GitHub refuses the commit.
    const raced = world({ refuse: 'main', mainBlob: null });
    await expect(raced.sources.writeConfig('org', location, first)).rejects.toMatchObject({
      code: 'config_file_exists',
    });
    expect([raced.writes, raced.branches, raced.pulls]).toEqual([[], [], []]);
    const none = world({ mainBlob: null });
    await none.sources.writeConfig('org', location, first);
    expect(none.writes).toMatchObject([{ branch: 'main', blobSha: null }]);
  });

  it('says what became of the pull request of a change, with a read token given back', async () => {
    const pull = { number: 9, url: 'https://github.com/acme-corp/web/pull/9' };
    const seen = async (found: { state?: 'open' | 'closed'; merged?: boolean }) => {
      const w = world({ pullRequests: { [BRANCH]: { ...pull, headSha: COMMIT, ...found } } });
      const answer = await w.sources.changePullRequest('org', location, ID);
      expect(w.scopes.map((scope) => scope.permissions)).toEqual([
        { contents: 'read', metadata: 'read', pull_requests: 'read' },
      ]);
      expect(w.revoked).toHaveLength(1);
      return answer;
    };
    expect(await seen({})).toEqual({ ...pull, state: 'open' });
    expect(await seen({ state: 'closed' })).toEqual({ ...pull, state: 'closed' });
    expect(await seen({ state: 'closed', merged: true })).toEqual({ ...pull, state: 'merged' });
    const none = world();
    expect(await none.sources.changePullRequest('org', location, ID)).toBeUndefined();
    // A name that is not one of a change names no branch: nothing is asked.
    expect(await none.sources.changePullRequest('org', location, '../x')).toBeUndefined();
    expect(none.scopes).toHaveLength(1);
  });

  // #214 review: a retry after an answer that never arrived finds what the first attempt wrote.
  it('takes up the pull request of an earlier attempt instead of opening another', async () => {
    const earlier = 'f'.repeat(40);
    const pull = { number: 7, url: 'https://github.com/acme-corp/web/pull/7' };
    const w = world({
      existing: { [BRANCH]: earlier },
      messages: { [earlier]: `Change the configuration of web\n\n${MARKER}` },
      open: { [BRANCH]: pull },
    });
    expect(await w.sources.writeConfig('org', location, change('pull_request'))).toEqual({
      via: 'pull_request',
      commitSha: earlier,
      branch: BRANCH,
      ...pull,
    });
    expect(w.writes).toEqual([]);
    expect(w.pulls).toEqual([]);
    // Its pull request closed meanwhile: another is opened from the same branch, not written again.
    const closed = world({
      existing: { [BRANCH]: earlier },
      messages: { [earlier]: `Change the configuration of web\n\n${MARKER}` },
    });
    await closed.sources.writeConfig('org', location, change('pull_request'));
    expect(closed.writes).toEqual([]);
    expect(closed.pulls).toEqual([
      { head: BRANCH, base: 'main', title: 'Change the configuration of web' },
    ]);
  });

  it('writes on the branch an earlier attempt made and left as it was', async () => {
    const w = world({ existing: { [BRANCH]: HEAD } });
    await w.sources.writeConfig('org', location, change('pull_request'));
    expect(w.writes.map((write) => write.branch)).toEqual([BRANCH]);
    expect(w.pulls).toHaveLength(1);
  });

  it('writes nothing over a branch of that name that holds something else', async () => {
    const other = 'd'.repeat(40);
    const w = world({
      existing: { [BRANCH]: other },
      messages: { [other]: "Someone else's commit" },
      diverged: [BRANCH],
    });
    await expect(
      w.sources.writeConfig('org', location, change('pull_request')),
    ).rejects.toMatchObject({ code: 'repository_refused_change' });
    expect(w.writes).toEqual([]);
    expect(w.pulls).toEqual([]);
  });

  it('answers a refused branch as a refused change, not as GitHub unavailable', async () => {
    const w = world({ refuseBranch: true });
    await expect(
      w.sources.writeConfig('org', location, change('pull_request')),
    ).rejects.toMatchObject({ code: 'repository_refused_change' });
    expect(w.writes).toEqual([]);
    expect(w.revoked).toHaveLength(1);
  });

  it('finds the commit of an earlier attempt at the head of the branch, with a read token', async () => {
    const committed = world({
      existing: { main: COMMIT },
      messages: { [COMMIT]: `Change the configuration of web\n\nMade in Shipkeep.\n\n${MARKER}` },
    });
    expect(await committed.sources.writtenChange('org', location, ID)).toEqual({
      via: 'commit',
      commitSha: COMMIT,
      url: `https://github.com/acme-corp/web/commit/${COMMIT}`,
    });
    expect(committed.scopes.map((scope) => scope.permissions)).toEqual([
      { contents: 'read', metadata: 'read', pull_requests: 'read' },
    ]);
    expect(committed.revoked).toHaveLength(1);
    // A head another change made, or another name, is not this change.
    const other = world({ messages: { [HEAD]: 'Fix the port' } });
    expect(await other.sources.writtenChange('org', location, ID)).toBeUndefined();
    expect(await committed.sources.writtenChange('org', location, 'cd'.repeat(32))).toBeUndefined();
  });

  it('refuses a location Git does not allow before any token is asked', async () => {
    const w = world();
    for (const bad of [
      { ...location, branch: 'a..b' },
      { ...location, configPath: '../shipkeep.yml' },
    ])
      await expect(w.sources.writeConfig('org', bad, change('commit'))).rejects.toMatchObject({
        code: 'invalid_repository_location',
      });
    expect(w.scopes).toEqual([]);
  });

  describe('what an earlier attempt of a change wrote, looked up before writing it again (#600)', () => {
    const ours = 'e'.repeat(40);
    const later = ['1'.repeat(40), '2'.repeat(40)];
    const message = `Change the configuration of web\n\nMade in Shipkeep.\n\n${MARKER}`;

    it('finds its pull request whatever became of it, its branch deleted included (CodeRabbit on #703)', async () => {
      const pull = { number: 9, url: 'https://github.com/acme-corp/web/pull/9' };
      // Merged or closed, its branch deleted: the pull request still names its head commit.
      const w = world({
        messages: { [ours]: message },
        pullRequests: { [BRANCH]: { ...pull, headSha: ours } },
      });
      expect(await w.sources.writtenChange('org', location, ID, HEAD)).toEqual({
        via: 'pull_request',
        commitSha: ours,
        branch: BRANCH,
        ...pull,
      });
      expect(w.scopes.map((scope) => scope.permissions)).toEqual([
        { contents: 'read', metadata: 'read', pull_requests: 'read' },
      ]);
      expect(w.revoked).toHaveLength(1);
      // The branch's name holds only 16 hex of the change's: its head commit must carry the
      // whole name, or it is another change's.
      const other = `Change it\n\nShipkeep-Change: ${ID.slice(0, 16)}${'0'.repeat(48)}`;
      const foreign = world({
        messages: { [ours]: other },
        pullRequests: { [BRANCH]: { ...pull, headSha: ours } },
        history: [HEAD],
      });
      expect(await foreign.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
      // A head commit GitHub no longer has, or a branch without a pull request, is not one.
      const gone = world({
        pullRequests: { [BRANCH]: { ...pull, headSha: ours } },
        history: [HEAD],
      });
      expect(await gone.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
      const unopened = world({
        existing: { [BRANCH]: ours },
        messages: { [ours]: message },
        history: [HEAD],
      });
      expect(await unopened.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
    });

    it('takes no closed, unmerged pull request from before the operation began for its own (CodeRabbit on #704)', async () => {
      const began = new Date('2026-12-18T12:00:00Z');
      const before = new Date('2026-12-18T11:00:00Z');
      const pull = { number: 9, url: 'https://github.com/acme-corp/web/pull/9', headSha: ours };
      const lookup = (state: 'open' | 'closed', merged: boolean, createdAt: Date, since?: Date) =>
        world({
          messages: { [ours]: message },
          pullRequests: { [BRANCH]: { ...pull, state, merged, createdAt } },
          history: [HEAD],
        }).sources.writtenChange('org', location, ID, HEAD, since);
      // Closed without being merged before this operation: an earlier, deliberate write that its
      // author closed. A change sent again must be able to open another.
      expect(await lookup('closed', false, before, began)).toBeUndefined();
      // Anything else is the change's: open, merged, made since, or no operation to compare with.
      expect(await lookup('open', false, before, began)).toMatchObject({ number: 9 });
      expect(await lookup('closed', true, before, began)).toMatchObject({ number: 9 });
      expect(await lookup('closed', false, new Date('2026-12-18T12:00:01Z'), began)).toMatchObject({
        number: 9,
      });
      expect(await lookup('closed', false, before)).toMatchObject({ number: 9 });
    });

    it('finds its commit among those since its base, once later commits moved the branch on', async () => {
      const w = world({
        existing: { main: later[1] ?? '' },
        messages: { [ours]: message },
        history: [...later].reverse().concat(ours, HEAD),
      });
      expect(await w.sources.writtenChange('org', location, ID, HEAD)).toEqual({
        via: 'commit',
        commitSha: ours,
        url: `https://github.com/acme-corp/web/commit/${ours}`,
      });
    });

    it('knows it is not there once it reaches the base, or the history ends, without it', async () => {
      const reached = world({
        existing: { main: later[0] ?? '' },
        history: [later[0] ?? '', HEAD],
      });
      expect(await reached.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
      // A commit carrying its name but older than its base is not this attempt's.
      const older = world({
        existing: { main: later[0] ?? '' },
        messages: { [ours]: message },
        history: [later[0] ?? '', HEAD, ours],
      });
      expect(await older.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
      const ended = world({ existing: { main: later[0] ?? '' }, history: [later[0] ?? ''] });
      expect(await ended.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
    });

    it('cannot tell past 250 commits since its base, and says so rather than answer', async () => {
      const many = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(40, '0'));
      const w = world({ existing: { main: many[0] ?? '' }, history: many });
      await expect(w.sources.writtenChange('org', location, ID, HEAD)).rejects.toMatchObject({
        kind: 'unavailable',
        code: 'config_change_lookup_incomplete',
      });
      expect(w.revoked).toHaveLength(1);
      // A head GitHub no longer knows, moved meanwhile, tells nothing either.
      const moved = world({ existing: { main: many[0] ?? '' } });
      await expect(moved.sources.writtenChange('org', location, ID, HEAD)).rejects.toMatchObject({
        code: 'config_change_lookup_incomplete',
      });
      // Found within them, it is found.
      const found = world({
        existing: { main: many[0] ?? '' },
        messages: { [many[249] ?? '']: message },
        history: many,
      });
      expect(await found.sources.writtenChange('org', location, ID, HEAD)).toMatchObject({
        commitSha: many[249],
      });
    });

    it('knows it is not there in a history that ends within 250 commits, and never reads the 251st (CodeRabbit on #703)', async () => {
      const many = Array.from({ length: 251 }, (_, index) => index.toString(16).padStart(40, '0'));
      // Exactly 250 commits, the last page short: the whole history was read.
      const exact = world({ existing: { main: many[0] ?? '' }, history: many.slice(0, 250) });
      expect(await exact.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
      // One more: the change could be the 251st, which the lookup does not read.
      const beyond = world({
        existing: { main: many[0] ?? '' },
        messages: { [many[250] ?? '']: message },
        history: many,
      });
      await expect(beyond.sources.writtenChange('org', location, ID, HEAD)).rejects.toMatchObject({
        code: 'config_change_lookup_incomplete',
      });
      // Two full pages and nothing after: ended too.
      const pages = world({ existing: { main: many[0] ?? '' }, history: many.slice(0, 200) });
      expect(await pages.sources.writtenChange('org', location, ID, HEAD)).toBeUndefined();
    });

    it('asks nothing for a base that is no commit', async () => {
      const w = world();
      for (const base of ['HEAD', 'main', `${HEAD}x`, ''])
        expect(await w.sources.writtenChange('org', location, ID, base)).toBeUndefined();
      expect(w.scopes).toEqual([]);
    });
  });

  // CodeRabbit on #704: GitHub can take the change's branch and commit, then refuse its pull request.
  describe('a pull request refused once the change is committed on its branch (#600)', () => {
    it('is never a refusal: the change exists on its branch, and its pull request is tried again', async () => {
      const w = world({ refusePull: true });
      await expect(
        w.sources.writeConfig('org', location, change('pull_request')),
      ).rejects.toMatchObject({ kind: 'unavailable', code: 'config_pull_request_refused' });
      expect(w.writes.map((write) => write.branch)).toEqual([BRANCH]);
      // Before its commit, a refusal is one: nothing of the change was written.
      const branchRefused = world({ refuseBranch: true });
      await expect(
        branchRefused.sources.writeConfig('org', location, change('pull_request')),
      ).rejects.toMatchObject({ code: 'repository_refused_change' });
    });

    it('opens it from the branch a later attempt finds holding the change, even once the file moved on', async () => {
      const ours = 'e'.repeat(40);
      for (const mode of ['pull_request', 'commit'] as const) {
        const w = world({
          existing: { [BRANCH]: ours },
          messages: { [ours]: `Change the configuration of web\n\n${MARKER}` },
          mainBlob: 'd'.repeat(40),
        });
        expect(await w.sources.writeConfig('org', location, change(mode))).toEqual({
          via: 'pull_request',
          commitSha: ours,
          branch: BRANCH,
          number: 12,
          url: 'https://github.com/acme-corp/web/pull/12',
        });
        expect([w.writes, w.branches]).toEqual([[], []]);
        expect(w.pulls).toEqual([
          { head: BRANCH, base: 'main', title: 'Change the configuration of web' },
        ]);
      }
      // A branch of that name holding something else is not taken up: the file decides.
      const foreign = world({
        existing: { [BRANCH]: ours },
        messages: { [ours]: 'Someone else' },
        mainBlob: 'd'.repeat(40),
      });
      await expect(
        foreign.sources.writeConfig('org', location, change('pull_request')),
      ).rejects.toMatchObject({ code: 'config_file_changed' });
    });
  });

  // CodeRabbit on #704: a branch made for a change that GitHub then refused is an effect outside.
  describe('a change branch that holds no change (#600)', () => {
    it('is left as it is when GitHub refuses the commit on it, and the refusal names it (CodeRabbit on #704)', async () => {
      // GitHub deletes a ref unconditionally: a branch another writer moved meanwhile would go.
      for (const existing of [{}, { [BRANCH]: HEAD }]) {
        const w = world({ refuse: BRANCH, existing });
        await expect(
          w.sources.writeConfig('org', location, change('pull_request')),
        ).rejects.toMatchObject({
          code: 'repository_refused_change',
          details: { branch: BRANCH, branchHead: HEAD },
        });
        expect(w.heads[BRANCH]).toBe(HEAD);
      }
      // Refused before any branch was made: it names none.
      const before = world({ refuseBranch: true });
      const refusal: unknown = await before.sources
        .writeConfig('org', location, change('pull_request'))
        .catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: 'repository_refused_change', details: undefined });
    });

    it('is moved up to the head when a later attempt finds it behind without the change, never failing on it', async () => {
      const older = 'f'.repeat(40);
      const w = world({ existing: { [BRANCH]: older } });
      expect(await w.sources.writeConfig('org', location, change('pull_request'))).toMatchObject({
        via: 'pull_request',
        commitSha: COMMIT,
        branch: BRANCH,
      });
      expect(w.forwarded).toEqual([BRANCH]);
      expect(w.writes.map((write) => write.branch)).toEqual([BRANCH]);
      // One holding commits the head does not have is never moved, nor written over.
      const foreign = world({ existing: { [BRANCH]: older }, diverged: [BRANCH] });
      await expect(
        foreign.sources.writeConfig('org', location, change('pull_request')),
      ).rejects.toMatchObject({ code: 'repository_refused_change' });
      expect(foreign.writes).toEqual([]);
    });
  });

  describe("the claim's fence on a change written for an operation (#600)", () => {
    it('starts no write once the fence closed, and stops between writes', async () => {
      const closed = world();
      await expect(
        closed.sources.writeConfig('org', location, change('pull_request'), {
          inTime: () => false,
        }),
      ).rejects.toThrow('lapse');
      expect([closed.branches, closed.writes, closed.pulls]).toEqual([[], [], []]);
      expect(closed.revoked).toHaveLength(1);
      // Open for the branch, closed before the commit.
      let left = 1;
      const midway = world();
      await expect(
        midway.sources.writeConfig('org', location, change('pull_request'), {
          inTime: () => left-- > 0,
        }),
      ).rejects.toThrow('lapse');
      expect(midway.branches).toEqual([BRANCH]);
      expect([midway.writes, midway.pulls]).toEqual([[], []]);
      // Open for the commit, closed before the pull request.
      let more = 2;
      const late = world();
      await expect(
        late.sources.writeConfig('org', location, change('pull_request'), {
          inTime: () => more-- > 0,
        }),
      ).rejects.toThrow('lapse');
      expect(late.writes).toHaveLength(1);
      expect(late.pulls).toEqual([]);
      // In commit mode, before the commit and before the pull request a refusal becomes.
      const commit = world();
      await expect(
        commit.sources.writeConfig('org', location, change('commit'), { inTime: () => false }),
      ).rejects.toThrow('lapse');
      expect(commit.writes).toEqual([]);
      let once = 1;
      const fallback = world({ refuse: 'main' });
      await expect(
        fallback.sources.writeConfig('org', location, change('commit'), {
          inTime: () => once-- > 0,
        }),
      ).rejects.toThrow('lapse');
      expect([fallback.branches, fallback.pulls]).toEqual([[], []]);
    });
  });
});

describe('finding the installation that reaches a repository now (#844)', () => {
  /** Installations in place, and what GitHub says of repository 70 for each. */
  function reached(answers: Record<number, 'reaches' | 'not included' | 'no answer'>) {
    const revoked: string[] = [];
    const scopes: TokenScope[] = [];
    const ids = Object.keys(answers).map(Number);
    const github = {
      appJwt: () => new Secret('jwt'),
      installationToken: (_jwt: Secret, id: number, scope: TokenScope) => {
        scopes.push(scope);
        if (answers[id] === 'no answer') return Promise.reject(new ServiceUnavailableException());
        return Promise.resolve(
          answers[id] === 'reaches'
            ? { token: new Secret(`ghs_token_${String(id)}`), expiresAt: new Date() }
            : undefined,
        );
      },
      repository: (_token: Secret, installationId: number, id: number) =>
        Promise.resolve({
          installationId,
          id,
          fullName: 'acme-corp/renamed',
          defaultBranch: 'main',
          private: true,
        }),
      revoke: (token: Secret) => {
        revoked.push(token.expose());
        return Promise.resolve(true);
      },
    } as unknown as GithubApi;
    const store = {
      credentials: () => Promise.resolve({ appId: 1, privateKey: new Secret('key') }),
      installations: () => Promise.resolve(ids.map(installed)),
    } as unknown as GithubAppStore;
    const transaction: GitTransaction = { runTenant: (_organization, work) => work() };
    return { sources: new GithubSources(store, github, transaction), revoked, scopes };
  }

  it('asks each installation for that repository alone, and revokes the token it read with', async () => {
    const { sources, revoked, scopes } = reached({ 7: 'not included', 8: 'reaches', 9: 'reaches' });
    expect(await sources.locate('org', 70)).toEqual({
      installationId: 8,
      fullName: 'acme-corp/renamed',
    });
    expect(revoked).toEqual(['ghs_token_8']);
    expect(scopes).toEqual(
      Array(2).fill({
        repositoryIds: [70],
        permissions: { contents: 'read', metadata: 'read' },
      }),
    );
  });

  it('says that no installation reaches it, unless one did not answer', async () => {
    await expect(reached({}).sources.locate('org', 70)).rejects.toMatchObject({
      code: 'github_repository_unavailable',
    });
    await expect(reached({ 7: 'not included' }).sources.locate('org', 70)).rejects.toMatchObject({
      code: 'github_repository_unavailable',
    });
    // GitHub's silence about one is not a refusal, and does not hide another that reaches it.
    await expect(
      reached({ 7: 'no answer', 8: 'not included' }).sources.locate('org', 70),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(await reached({ 7: 'no answer', 8: 'reaches' }).sources.locate('org', 70)).toMatchObject(
      { installationId: 8 },
    );
  });
});

describe('a look at a repository (ADR 0039)', () => {
  function looked(files: Record<string, string | number>, options: { slow?: boolean } = {}) {
    const asked: string[] = [];
    const revoked: string[] = [];
    const scopes: TokenScope[] = [];
    const github = {
      appJwt: () => new Secret('jwt'),
      installationToken: (_jwt: Secret, _installation: number, scope: TokenScope) => {
        scopes.push(scope);
        return Promise.resolve({ token: new Secret('ghs_token_look'), expiresAt: new Date() });
      },
      repository: () =>
        Promise.resolve({
          installationId: 7,
          id: 70,
          fullName: 'acme-corp/web',
          defaultBranch: 'trunk',
          private: true,
        }),
      branchHead: (_token: Secret, _fullName: string, branch: string) =>
        Promise.resolve(branch === 'gone' ? undefined : HEAD),
      tree: () => {
        if (options.slow) vi.advanceTimersByTime(21_000);
        return Promise.resolve({
          files: new Map(
            Object.entries(files).map(([path, content]) => [
              path,
              typeof content === 'number' ? content : content.length,
            ]),
          ),
          whole: true,
        });
      },
      text: (_token: Secret, _fullName: string, path: string, commit: string, max: number) => {
        asked.push(`${path}@${commit === HEAD ? 'head' : commit}:${String(max)}`);
        return Promise.resolve(files[path]);
      },
      revoke: (token: Secret) => {
        revoked.push(token.expose());
        return Promise.resolve(true);
      },
    } as unknown as GithubApi;
    const store = {
      credentials: () => Promise.resolve({ appId: 1, privateKey: new Secret('key') }),
      installations: () => Promise.resolve([installed(7)]),
    } as unknown as GithubAppStore;
    const transaction: GitTransaction = { runTenant: (_organization, work) => work() };
    return { sources: new GithubSources(store, github, transaction), asked, revoked, scopes };
  }
  const where = { installationId: 7, repositoryId: 70 };

  it('reads at the head of the default branch, with a token for that alone, revoked at the end', async () => {
    const { sources, asked, revoked, scopes } = looked({ Dockerfile: 'FROM x', 'big.txt': 70_000 });
    const seen = await sources.look('org', where, async (look) => {
      expect(revoked).toEqual([]);
      return {
        at: [look.fullName, look.branch, look.commitSha, look.whole],
        files: [...look.files],
        texts: [
          await look.text('Dockerfile'),
          await look.text('big.txt'),
          await look.text('../secret'),
        ],
      };
    });
    expect(seen).toEqual({
      at: ['acme-corp/web', 'trunk', HEAD, true],
      files: ['Dockerfile', 'big.txt'],
      texts: ['FROM x', undefined, undefined],
    });
    // Neither the large file nor the one that is not listed was asked for.
    expect(asked).toEqual(['Dockerfile@head:65536']);
    expect(scopes).toEqual([
      { repositoryIds: [70], permissions: { contents: 'read', metadata: 'read' } },
    ]);
    expect(revoked).toEqual(['ghs_token_look']);
  });

  it('revokes its token when the reader fails, and refuses a branch that is not one', async () => {
    const { sources, revoked } = looked({});
    await expect(
      sources.look('org', where, () => Promise.reject(new Error('reader'))),
    ).rejects.toThrow('reader');
    await expect(
      sources.look('org', { ...where, branch: 'gone' }, () => Promise.resolve()),
    ).rejects.toMatchObject({ code: 'github_branch_not_found' });
    expect(revoked).toHaveLength(2);
    await expect(
      sources.look('org', { ...where, branch: 'a..b' }, () => Promise.resolve()),
    ).rejects.toMatchObject({ code: 'invalid_branch' });
    expect(revoked).toHaveLength(2);
  });

  it('stops after 20 files, and after 20 seconds', async () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i)}`, 'x']));
    const { sources, asked } = looked(many);
    await expect(
      sources.look('org', where, async (look) => {
        for (const path of look.files) await look.text(path);
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(asked).toHaveLength(20);
    vi.useFakeTimers();
    try {
      await expect(
        looked(many, { slow: true }).sources.look('org', where, (look) => look.text('f0')),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    } finally {
      vi.useRealTimers();
    }
  });
});
