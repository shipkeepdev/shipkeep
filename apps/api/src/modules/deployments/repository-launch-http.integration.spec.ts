import { createHash } from 'node:crypto';

import { ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { parse } from 'yaml';

import { auditLog } from '../../testing/audit-log';
import { noGithubWrites } from '../../testing/github-writes';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { RepositoryReadings } from '../apps/application/repository-readings';
import {
  GITHUB_API,
  GITHUB_MANIFESTS,
  type GithubApi,
  type GithubManifests,
} from '../git/application/ports';
import { ExternalOperations } from '../operations/application/external-operations';

import { PushDeployments } from './application/push-deployments';

/** A key-shaped value that is no key, put together here so that no scanner reads the source as one. */
function fakePem(body: string): string {
  const armor = (edge: string, kind = 'PRIVATE') => `-----${edge} RSA ${kind} KEY-----`;
  return `${armor('BEGIN')}\n${body}\n${armor('END')}\n`;
}

const sha = (value: string) => createHash('sha1').update(value).digest('hex');
const DOCKERFILE = 'FROM node:22-alpine\nCOPY . .\nEXPOSE 3000\nCMD ["node", "server.js"]\n';
const SECRET = 'sk_test_fake_value_nobody_uses';

/** A repository as GitHub keeps it: commits, branches and pull requests, in memory. */
class Repository {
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
  ) {
    this.fullName = `acme-corp/r${String(id)}`;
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
 * ADR 0039, section 2: an application created from a repository without a shipkeep.yml, its project,
 * its environment, its secrets and its file with it, then deployed, over HTTP with PostgreSQL and a
 * GitHub kept in memory.
 */
describe('one-click deployment over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let readings = new RepositoryReadings();
  /** The time that the readings are counted at, when a test must not cross a minute. */
  let readingsAt: number | undefined;
  const repositories = new Map<number, Repository>();
  let nextId = 700;
  let nextSlug = 1;
  /** A repository of its own for each test. */
  const repository = (files: Record<string, string> = { Dockerfile: DOCKERFILE }) => {
    const made = new Repository(++nextId, files);
    repositories.set(made.id, made);
    return made;
  };
  const named = (fullName: string) => {
    const found = [...repositories.values()].find((one) => one.fullName === fullName);
    if (!found) throw new Error('No such repository.');
    return found;
  };
  const manifests: GithubManifests = {
    convert: () =>
      Promise.resolve({
        id: 737373,
        slug: 'shipkeep-launch-a1b2c3',
        name: 'Shipkeep launch a1b2c3',
        owner: { login: 'acme-corp' },
        client_id: 'Iv23liFakeLaunch',
        client_secret: 'sk_test_fake_client_secret',
        webhook_secret: 'whsec_test_fake_webhook_secret',
        pem: fakePem('MIIEfakeKeyMaterialForShipkeepTests=='),
      }),
  };
  const github: GithubApi = {
    ...noGithubWrites,
    appJwt: (appId) => new Secret(`jwt-for-${String(appId)}`),
    installationToken: () =>
      Promise.resolve({
        token: new Secret('ghs_token_for_launch'),
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    repositories: () => Promise.resolve({ repositories: [], truncated: false }),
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

  interface Launched {
    application: {
      id: string;
      name: string;
      config: object;
      repository: { commitSha: string; configPath: string; pendingFile: object | null };
    };
    projectId: string;
    environmentId: string;
    deploymentId: string | null;
  }
  const path = () => `${fixture.root}/repository-applications`;
  const config = (name = 'storefront', extra: object = {}) => ({
    version: 1,
    name,
    build: { type: 'dockerfile', context: '.', dockerfile: 'Dockerfile' },
    run: { port: 3000 },
    auto_domain: true,
    ...extra,
  });
  /** A request for a new project, deployed on each push. */
  const request = (repo: Repository, extra: object = {}) => ({
    installationId: 31,
    repositoryId: repo.id,
    config: config(),
    newProject: { name: 'Storefront', slug: `storefront-${String(nextSlug++)}` },
    newEnvironment: { name: 'production' },
    ...extra,
  });
  /** The project's environment made with the fixture, `repo` written to by commits. */
  const existing = { projectId: '', environmentId: '' };
  const launch = async (body: object, actor: 'owner' | 'projectAdmin' = 'owner') =>
    (await fixture.post(path(), actor, body).expect(201)).body as Launched;
  const refused = async (body: object, status: number, code: string, actor = 'owner' as const) => {
    const answer = await fixture.post(path(), actor, body).expect(status);
    expect(answer.body).toMatchObject({ code });
    return answer.body as Record<string, unknown>;
  };
  const deployments = async (applicationId: string) =>
    (
      await admin.query<{ trigger: string; actor_id: string | null; commit_sha: string }>(
        `SELECT d.trigger, d.actor_id, r.commit_sha FROM deployments d JOIN releases r ON r.id = d.release_id
         WHERE d.application_id = $1 ORDER BY d.started_at`,
        [applicationId],
      )
    ).rows;
  const applicationOf = async ({ projectId, environmentId, application }: Launched) =>
    (
      await fixture
        .get(
          `${fixture.root}/projects/${projectId}/environments/${environmentId}/applications/${application.id}`,
        )
        .expect(200)
    ).body as Launched['application'];
  const actions = async (since: Date) =>
    (
      await auditLog().findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((event) => event.action);
  const push = (repo: Repository, commit = repo.head) =>
    fixture.app.get(PushDeployments).handle({
      organizationId: fixture.organizationId,
      installationId: 31,
      repositoryId: repo.id,
      branch: 'main',
      commit,
      pusher: 'octocat',
    });
  const finish = (applicationId: string) =>
    admin.query(
      "UPDATE deployments SET state = 'succeeded', finished_at = now(), updated_at = now() WHERE application_id = $1 AND finished_at IS NULL",
      [applicationId],
    );
  const operationOf = async (applicationId: string) => {
    const { rows } = await admin.query<{ id: string; state: string; row: string }>(
      `SELECT id, state, row_to_json(o)::text AS row FROM external_operations o
       WHERE application_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [applicationId],
    );
    return rows.at(0);
  };
  const counts = async () => {
    const { rows } = await admin.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM projects) || '/' || (SELECT count(*) FROM environments) || '/' ||
         (SELECT count(*) FROM applications) || '/' || (SELECT count(*) FROM secrets) || '/' ||
         (SELECT count(*) FROM external_operations) AS n`,
    );
    return rows.at(0)?.n;
  };
  const writeMode = (mode: 'commit' | 'pull_request') =>
    admin.query('UPDATE projects SET git_write_mode = $1 WHERE id = $2', [mode, fixture.projectId]);

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: manifests },
      { token: GITHUB_API, value: github },
      {
        token: RepositoryReadings,
        value: {
          admit: (id: string, now: number) => {
            readings.admit(id, readingsAt ?? now);
          },
        },
      },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const creation = await fixture
      .post(`${fixture.root}/github-app/manifests`, 'owner', { owner: 'user' })
      .expect(201);
    const state = new URL((creation.body as { url: string }).url).searchParams.get('state');
    await fixture.post(`${fixture.root}/github-app`, 'owner', { code: 'c', state }).expect(201);
    await admin.query(
      `INSERT INTO github_installations (organization_id, installation_id, account_login, account_type,
         repository_selection, suspended_at, created_at, updated_at)
       VALUES ($1, 31, 'acme-corp', 'Organization', 'selected', NULL, now(), now())`,
      [fixture.organizationId],
    );
    Object.assign(existing, {
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
    });
  });
  beforeEach(async () => {
    readings = new RepositoryReadings();
    readingsAt = undefined;
    await fixture.prisma.identityThrottle.deleteMany();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('creates the project, the environment, the application and its secret, proposes the file and deploys its commit', async () => {
    const repo = repository({ Dockerfile: DOCKERFILE, '.env.example': 'API_KEY=changeme\n' });
    const since = new Date();
    const answer = await launch(
      request(repo, {
        config: config('storefront', { secrets: ['API_KEY'] }),
        secrets: [{ name: 'API_KEY', value: SECRET }],
      }),
    );
    // One pull request, whose only commit adds the file.
    expect(repo.written).toBe(1);
    expect(repo.pulls).toHaveLength(1);
    const pull = repo.pulls.at(0);
    expect(pull).toMatchObject({ title: 'Deploy storefront with Shipkeep', state: 'open' });
    expect(repo.head).not.toBe(pull?.headSha);
    const written = repo.at(pull?.headSha ?? '');
    expect([...written.keys()]).toEqual(['Dockerfile', '.env.example', 'shipkeep.yml']);
    expect(parse(written.get('shipkeep.yml') ?? '')).toEqual(
      config('storefront', { secrets: ['API_KEY'] }),
    );
    // Its commit is what is deployed, as who asked.
    expect(answer.application).toMatchObject({
      name: 'storefront',
      repository: {
        fullName: repo.fullName,
        branch: 'main',
        configPath: 'shipkeep.yml',
        commitSha: pull?.headSha,
        pendingFile: {
          state: 'proposed',
          refusal: null,
          pullRequestUrl: `https://github.com/${repo.fullName}/pull/1`,
        },
      },
    });
    expect(answer.deploymentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await deployments(answer.application.id)).toEqual([
      { trigger: 'manual', actor_id: fixture.actors.owner.id, commit_sha: pull?.headSha },
    ]);
    const { rows } = await admin.query(
      `SELECT p.git_write_mode, e.name, e.protected FROM environments e JOIN projects p ON p.id = e.project_id
       WHERE e.id = $1`,
      [answer.environmentId],
    );
    expect(rows).toEqual([
      { git_write_mode: 'pull_request', name: 'production', protected: false },
    ]);
    expect(await actions(since)).toEqual([
      'project.created',
      'environment.created',
      'secret.set',
      'application.created',
      'application.config_written',
      'release.created',
      'deployment.queued',
    ]);
    // The value is in no answer, no operation, no audit event and no file of the repository.
    const events = await auditLog().findMany({ where: { createdAt: { gte: since } } });
    const operation = await operationOf(answer.application.id);
    expect(operation?.state).toBe('completed');
    for (const text of [
      JSON.stringify(answer),
      JSON.stringify(events),
      operation?.row ?? '',
      [...written.values()].join('\n'),
      pull?.body ?? '',
    ])
      expect(text).not.toContain(SECRET);
  });

  it('deploys nothing for a push until the pull request is merged, then each push', async () => {
    const repo = repository();
    const answer = await launch(request(repo));
    const { id } = answer.application;
    await finish(id);
    // The branch has no shipkeep.yml yet.
    repo.commit('main', { 'README.md': 'Hello' }, 'Add a README');
    await push(repo);
    expect(await deployments(id)).toHaveLength(1);
    expect((await applicationOf(answer)).repository.pendingFile).toMatchObject({
      state: 'proposed',
    });
    const merged = repo.merge(1);
    await push(repo);
    expect(await deployments(id)).toEqual([
      expect.objectContaining({ trigger: 'manual' }),
      { trigger: 'webhook', actor_id: null, commit_sha: merged },
    ]);
    expect((await applicationOf(answer)).repository).toMatchObject({
      commitSha: merged,
      pendingFile: null,
    });
  });

  it('commits the file on the branch when the new project says so, and its own push deploys nothing more', async () => {
    const repo = repository();
    const body = request(repo);
    const answer = await launch({
      ...body,
      newProject: { ...body.newProject, gitWriteMode: 'commit' },
    });
    expect(repo.pulls).toEqual([]);
    expect(repo.at('main').has('shipkeep.yml')).toBe(true);
    expect(answer.application.repository).toMatchObject({
      commitSha: repo.head,
      pendingFile: null,
    });
    await push(repo);
    expect(await deployments(answer.application.id)).toEqual([
      { trigger: 'manual', actor_id: fixture.actors.owner.id, commit_sha: repo.head },
    ]);
  });

  it('deploys once when the push of its own commit is handled before GitHub answers', async () => {
    const repo = repository();
    repo.afterWrite = () => push(repo);
    const body = request(repo);
    const answer = await launch({
      ...body,
      newProject: { ...body.newProject, gitWriteMode: 'commit' },
    });
    expect(await deployments(answer.application.id)).toEqual([
      { trigger: 'webhook', actor_id: null, commit_sha: repo.head },
    ]);
    expect(answer.deploymentId).not.toBeNull();
    // A protected environment holds the push: who asked deploys the commit.
    const held = repository();
    held.afterWrite = () => push(held);
    const other = request(held);
    const protectedOne = await launch({
      ...other,
      newProject: { ...other.newProject, gitWriteMode: 'commit' },
      newEnvironment: { name: 'production', deployEachPush: false },
    });
    expect(await deployments(protectedOne.application.id)).toEqual([
      { trigger: 'manual', actor_id: fixture.actors.owner.id, commit_sha: held.head },
    ]);
  });

  it('uses the shipkeep.yml of the directory as it is, and never replaces it', async () => {
    const file = JSON.stringify(config('api'));
    const repo = repository({ 'api/Dockerfile': DOCKERFILE, 'api/shipkeep.yml': file });
    await refused(request(repo, { directory: 'api' }), 409, 'config_file_exists');
    const { config: _written, ...body } = request(repo, { directory: 'api' });
    const answer = await launch(body);
    expect(answer.application).toMatchObject({
      name: 'api',
      repository: { configPath: 'api/shipkeep.yml', commitSha: repo.head, pendingFile: null },
    });
    expect(await deployments(answer.application.id)).toHaveLength(1);
    const environment = `projects/${answer.projectId}/environments/${answer.environmentId}`;
    const releases = await fixture
      .get(`${fixture.root}/${environment}/applications/${answer.application.id}/releases`, 'owner')
      .expect(200);
    expect(releases.body).toMatchObject({ items: [{ number: 1, commitSha: repo.head }] });
    expect(repo.written).toBe(0);
    expect(await operationOf(answer.application.id)).toBeUndefined();
    // Without one, the file reviewed is needed.
    const bare = repository();
    const { config: _none, ...without } = request(bare);
    await refused(without, 409, 'repository_config_missing');
    await refused(request(bare, { directory: 'web' }), 400, 'repository_directory_unknown');
  });

  it('keeps the application when GitHub refuses the file, says why, and deploys once a person adds it', async () => {
    const repo = repository();
    repo.refuses = 'everything';
    const answer = await launch(request(repo));
    expect(answer.deploymentId).toBeNull();
    expect(answer.application.repository.pendingFile).toEqual({
      state: 'refused',
      refusal: 'repository_refused_change',
      pullRequestUrl: null,
    });
    const url = `${fixture.root}/projects/${answer.projectId}/environments/${answer.environmentId}/applications/${answer.application.id}/deployments`;
    const deploy = await fixture.post(url, 'owner', {}).expect(409);
    expect(deploy.body).toMatchObject({ code: 'repository_config_missing' });
    expect(await deployments(answer.application.id)).toEqual([]);
    const pushed = repo.commit('main', { 'shipkeep.yml': JSON.stringify(config()) }, 'Add it');
    await push(repo);
    expect(await deployments(answer.application.id)).toEqual([
      { trigger: 'webhook', actor_id: null, commit_sha: pushed },
    ]);
    expect((await applicationOf(answer)).repository.pendingFile).toBeNull();
  });

  const creationOf = ({ projectId, environmentId, application }: Launched) =>
    `${fixture.root}/projects/${projectId}/environments/${environmentId}/applications/${application.id}/repository-config/creation`;

  it('shows the file GitHub refused, and writes it again once it takes it', async () => {
    const repo = repository();
    repo.refuses = 'everything';
    const answer = await launch(request(repo));
    const url = creationOf(answer);
    const shown = (await fixture.get(url).expect(200)).body as { text: string };
    expect(shown).toMatchObject({
      state: 'refused',
      refusal: 'repository_refused_change',
      branch: 'main',
      configPath: 'shipkeep.yml',
      pullRequest: null,
    });
    expect(parse(shown.text)).toEqual(config());
    // Refused again: the application says so again.
    const refusedAgain = await fixture.post(url, 'owner', {}).expect(201);
    expect(refusedAgain.body).toMatchObject({
      deploymentId: null,
      application: { repository: { pendingFile: { state: 'refused' } } },
    });
    repo.refuses = undefined;
    // The branch moved on meanwhile: the file is proposed on what it holds now.
    repo.commit('main', { 'README.md': 'Hello' }, 'Add a README');
    const key = uuidv7();
    const send = () => fixture.post(url, 'owner', {}).set('Idempotency-Key', key).expect(201);
    const written = (await send()).body as Launched;
    expect(written.application.repository.pendingFile).toMatchObject({ state: 'proposed' });
    expect(await deployments(answer.application.id)).toEqual([
      {
        trigger: 'manual',
        actor_id: fixture.actors.owner.id,
        commit_sha: repo.pulls.at(0)?.headSha,
      },
    ]);
    expect(repo.at(repo.pulls.at(0)?.headSha ?? '').has('README.md')).toBe(true);
    const again = await send();
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.body).toEqual(written);
    expect([repo.written, repo.pulls.length]).toEqual([1, 1]);
  });

  it('opens the pull request again once it was closed, and deploys nothing more', async () => {
    const repo = repository();
    const answer = await launch(request(repo));
    await finish(answer.application.id);
    const url = creationOf(answer);
    const pullRequest = async () =>
      ((await fixture.get(url).expect(200)).body as { pullRequest: object }).pullRequest;
    expect(await pullRequest()).toMatchObject({ number: 1, state: 'open' });
    // Asked for again while it is open: it is the same one.
    await fixture.post(url, 'owner', {}).expect(201);
    expect(repo.pulls).toHaveLength(1);
    Object.assign(repo.pulls[0] ?? {}, { state: 'closed' });
    expect(await pullRequest()).toMatchObject({ number: 1, state: 'closed' });
    const opened = (await fixture.post(url, 'owner', {}).expect(201)).body as Launched;
    expect(opened.application.repository.pendingFile).toMatchObject({
      state: 'proposed',
      pullRequestUrl: `https://github.com/${repo.fullName}/pull/2`,
    });
    expect(await pullRequest()).toMatchObject({ number: 2, state: 'open' });
    // The same commit: what runs is what it was.
    expect(await deployments(answer.application.id)).toHaveLength(1);
    // Its branch deleted on GitHub as well: the file is written again, and that commit deployed.
    const second = repo.pulls.at(1);
    Object.assign(second ?? {}, { state: 'closed' });
    repo.branches.delete(second?.head ?? '');
    await fixture.post(url, 'owner', {}).expect(201);
    expect(repo.pulls).toHaveLength(3);
    expect((await deployments(answer.application.id)).map((one) => one.commit_sha)).toEqual([
      second?.headSha,
      repo.pulls.at(2)?.headSha,
    ]);
  });

  it('uses the file the branch holds by now, as who asked, when no push said so', async () => {
    const repo = repository();
    const answer = await launch(request(repo));
    const { id } = answer.application;
    await finish(id);
    const merged = repo.merge(1);
    expect((await fixture.get(creationOf(answer)).expect(200)).body).toMatchObject({
      pullRequest: { state: 'merged' },
    });
    const since = new Date();
    const used = (await fixture.post(creationOf(answer), 'owner', {}).expect(201)).body as Launched;
    expect(used.application.repository).toMatchObject({ commitSha: merged, pendingFile: null });
    expect(await deployments(id)).toEqual([
      expect.objectContaining({ trigger: 'manual' }),
      { trigger: 'manual', actor_id: fixture.actors.owner.id, commit_sha: merged },
    ]);
    const events = await auditLog().findMany({ where: { createdAt: { gte: since } } });
    expect(events.map(({ action, actorId }) => [action, actorId])).toEqual(
      ['application.updated', 'release.created', 'deployment.queued'].map((action) => [
        action,
        fixture.actors.owner.id,
      ]),
    );
    // Its push, late, deploys nothing more. Nothing waits to be written any longer.
    await push(repo);
    expect(await deployments(id)).toHaveLength(2);
    for (const call of [
      () => fixture.get(creationOf(answer)),
      () => fixture.post(creationOf(answer), 'owner', {}),
    ])
      expect((await call().expect(409)).body).toMatchObject({ code: 'repository_config_present' });
  });

  it('refuses a second writing while one is under way, and those who may not deploy', async () => {
    const repo = repository();
    repo.unavailable = 1;
    const { newProject: _project, newEnvironment: _environment, ...place } = request(repo);
    const answer = await launch({ ...place, ...existing, config: config('waiting') });
    const url = creationOf(answer);
    expect(answer.application.repository.pendingFile).toMatchObject({ state: 'writing' });
    expect((await fixture.post(url, 'owner', {}).expect(409)).body).toMatchObject({
      code: 'repository_config_being_written',
    });
    await fixture.post(url, 'environmentViewer', {}).expect(404);
    await fixture.get(url, 'environmentViewer').expect(200);
    await fixture.get(url, 'outsider').expect(404);
    expect(repo.written).toBe(0);
  });

  it('proposes the file when a rule of the repository refuses a commit on the branch', async () => {
    const repo = repository();
    repo.refuses = 'commits';
    const body = request(repo);
    const answer = await launch({
      ...body,
      newProject: { ...body.newProject, gitWriteMode: 'commit' },
    });
    expect(answer.application.repository.pendingFile).toMatchObject({ state: 'proposed' });
    expect(answer.deploymentId).not.toBeNull();
  });

  it('leaves the file to recovery while GitHub cannot be reached, which deploys it as who asked', async () => {
    const repo = repository();
    repo.unavailable = 1;
    const answer = await launch(request(repo));
    expect(answer).toMatchObject({
      deploymentId: null,
      application: { repository: { pendingFile: { state: 'writing', refusal: null } } },
    });
    const { id } = answer.application;
    const operation = await operationOf(id);
    expect(operation?.state).toBe('pending');
    await fixture.app.get(ExternalOperations).run(fixture.organizationId, operation?.id ?? '');
    expect(repo.pulls).toHaveLength(1);
    expect(await deployments(id)).toEqual([
      {
        trigger: 'manual',
        actor_id: fixture.actors.owner.id,
        commit_sha: repo.pulls.at(0)?.headSha,
      },
    ]);
    expect((await applicationOf(answer)).repository.pendingFile).toMatchObject({
      state: 'proposed',
    });
  });

  it('writes the file and records it, without a deployment, when what it needs went meanwhile', async () => {
    const repo = repository();
    const body = request(repo, {
      config: config('storefront', { secrets: ['API_KEY'] }),
      secrets: [{ name: 'API_KEY', value: SECRET }],
    });
    repo.afterWrite = () =>
      admin.query(
        'DELETE FROM secrets WHERE environment_id IN (SELECT environment_id FROM applications WHERE repository_id = $1)',
        [repo.id],
      );
    const answer = await launch(body);
    expect(answer.deploymentId).toBeNull();
    expect(answer.application.repository.pendingFile).toMatchObject({ state: 'proposed' });
    expect((await operationOf(answer.application.id))?.state).toBe('completed');
  });

  it('answers a retry with the application the first request created, and writes nothing again', async () => {
    const repo = repository();
    const body = request(repo, {
      config: config('storefront', { secrets: ['API_KEY'] }),
      secrets: [{ name: 'API_KEY', value: SECRET }],
    });
    const key = uuidv7();
    const send = (sent: object) => fixture.post(path(), 'owner', sent).set('Idempotency-Key', key);
    const answers = await Promise.all([send(body), send(body)]);
    expect(answers.map(({ status }) => status)).toEqual([201, 201]);
    const again = await send(body).expect(201);
    expect(again.headers['idempotency-replayed']).toBe('true');
    const ids = [...answers, again].map((one) => (one.body as Launched).application.id);
    expect(new Set(ids).size).toBe(1);
    expect((again.body as Launched).deploymentId).not.toBeNull();
    expect([repo.written, repo.pulls.length]).toEqual([1, 1]);
    // Another value under the same key is another request.
    const other = await send({ ...body, secrets: [{ name: 'API_KEY', value: 'other' }] }).expect(
      409,
    );
    expect(other.body).toMatchObject({ code: 'idempotency_key_reused' });
  });

  // Each has looked for an earlier request with its key before the other wrote the file.
  it('answers two requests with one key alike when one finds the file that the other wrote', async () => {
    const repo = repository();
    const body = request(repo);
    const committed = { ...body, newProject: { ...body.newProject, gitWriteMode: 'commit' } };
    const key = uuidv7();
    const send = () =>
      fixture.post(path(), 'owner', committed).set('Idempotency-Key', key).expect(201);
    let other: Awaited<ReturnType<typeof send>> | undefined;
    repo.beforeLook = async () => {
      other = await send();
    };
    const late = await send();
    expect(late.headers['idempotency-replayed']).toBe('true');
    expect(late.body).toEqual(other?.body);
    expect(repo.written).toBe(1);
    // The same when a file is written again.
    const refusing = repository();
    refusing.refuses = 'everything';
    const second = request(refusing);
    const answer = await launch({
      ...second,
      newProject: { ...second.newProject, gitWriteMode: 'commit' },
    });
    refusing.refuses = undefined;
    const retry = uuidv7();
    const write = () =>
      fixture.post(creationOf(answer), 'owner', {}).set('Idempotency-Key', retry).expect(201);
    refusing.beforeLook = async () => {
      other = await write();
    };
    const again = await write();
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.body).toEqual(other?.body);
    expect(await deployments(answer.application.id)).toHaveLength(1);
  });

  it('answers a retry with the application whose file GitHub refused', async () => {
    const repo = repository();
    repo.refuses = 'everything';
    const body = request(repo);
    const key = uuidv7();
    const send = () => fixture.post(path(), 'owner', body).set('Idempotency-Key', key).expect(201);
    const first = await send();
    const again = await send();
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect((again.body as Launched).application.repository.pendingFile).toMatchObject({
      state: 'refused',
    });
  });

  it('keeps nothing, and writes nothing to GitHub, when a step refuses', async () => {
    const repo = repository();
    const before = await counts();
    // A secret the configuration names and nobody gave.
    await refused(
      request(repo, { config: config('storefront', { secrets: ['API_KEY'] }) }),
      409,
      'secrets_missing',
    );
    await refused(
      request(repo, { config: { ...config(), name: 'Not a name' } }),
      400,
      'invalid_application_config',
    );
    await refused(
      request(repo, {
        secrets: [
          { name: 'API_KEY', value: 'a' },
          { name: 'API_KEY', value: 'b' },
        ],
      }),
      400,
      'secret_given_twice',
    );
    expect(await counts()).toBe(before);
    expect([repo.written, repo.pulls.length, repo.branches.size]).toEqual([0, 0, 1]);
  });

  it('uses an existing environment, and never replaces a secret it has', async () => {
    const repo = repository();
    await fixture
      .post(`${fixture.environment}/secrets`, 'owner', { name: 'SHARED', value: 'kept' })
      .expect(200);
    const { newProject: _project, newEnvironment: _environment, ...place } = request(repo);
    const body = {
      ...place,
      ...existing,
      config: config('storefront', { secrets: ['SHARED'] }),
    };
    expect(
      await refused(
        { ...body, secrets: [{ name: 'SHARED', value: 'replaced' }] },
        409,
        'secret_already_set',
      ),
    ).toMatchObject({ details: { names: ['SHARED'] } });
    await writeMode('commit');
    try {
      const answer = await launch(body, 'projectAdmin');
      expect(answer).toMatchObject(existing);
      expect(repo.at('main').has('shipkeep.yml')).toBe(true);
      expect(await deployments(answer.application.id)).toHaveLength(1);
    } finally {
      await writeMode('pull_request');
    }
    await refused({ ...body, repositoryId: repository().id }, 409, 'application_name_taken');
  });

  it('never replaces a secret that a list does not show, nor one set at the same moment', async () => {
    const repo = repository();
    const { newProject: _project, newEnvironment: _environment, ...place } = request(repo);
    const { body: crowded } = await fixture
      .post(`${fixture.root}/projects/${existing.projectId}/environments`, 'owner', {
        name: 'crowded',
      })
      .expect(201);
    const environmentId = (crowded as { id: string }).id;
    const add = (client: Client, name: string, count: number) =>
      client.query(
        `INSERT INTO secrets (id, organization_id, project_id, environment_id, name, value_enc, version, created_at, updated_at)
         SELECT gen_random_uuid(), $1, $2, $3, $4 || n, '\\x00', 1, now(), now() FROM generate_series(1, $5::int) n`,
        [fixture.organizationId, existing.projectId, environmentId, name, count],
      );
    // A list of secrets stops at 500 names.
    await add(admin, 'A', 500);
    await add(admin, 'Z', 2);
    const body = (name: string) => ({
      ...place,
      projectId: existing.projectId,
      environmentId,
      config: config('storefront', { secrets: [name] }),
      secrets: [
        { name, value: SECRET },
        { name: 'FREE', value: SECRET },
      ],
    });
    expect(await refused(body('Z2'), 409, 'secret_already_set')).toMatchObject({
      details: { names: ['Z2'] },
    });
    const writer = new Client({ connectionString: fixture.databaseUrl });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      await add(writer, 'RACE', 1);
      const answer = refused(body('RACE1'), 409, 'secret_already_set');
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%secrets%'",
              )
            ).rowCount,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      await writer.query('COMMIT');
      expect(await answer).toMatchObject({ details: { names: ['RACE1'] } });
    } finally {
      await writer.end();
    }
    const { rows } = await admin.query(
      'SELECT name, version FROM secrets WHERE environment_id = $1 AND (version > 1 OR name = $2)',
      [environmentId, 'FREE'],
    );
    expect(rows).toEqual([]);
    expect(repo.written).toBe(0);
  });

  it('checks what the place needs before GitHub is asked', async () => {
    const repo = repository();
    const before = await counts();
    const { newProject, newEnvironment, ...rest } = request(repo);
    // A new project is for those who may create one, a new environment for the project's admins.
    for (const actor of ['projectAdmin', 'projectDeveloper', 'environmentViewer'] as const)
      await fixture.post(path(), actor, { ...rest, newProject, newEnvironment }).expect(404);
    for (const actor of ['projectDeveloper', 'environmentAdmin'] as const)
      await fixture
        .post(path(), actor, { ...rest, projectId: existing.projectId, newEnvironment })
        .expect(404);
    for (const actor of ['projectViewer', 'environmentViewer', 'outsider'] as const)
      await fixture.post(path(), actor, { ...rest, ...existing }).expect(404);
    await fixture
      .post(`/api/v1/organizations/${fixture.foreignId}/repository-applications`, 'admin', {
        ...rest,
        newProject,
        newEnvironment,
      })
      .expect(404);
    expect(await counts()).toBe(before);
    expect(repo.branches.size).toBe(1);
    const made = await launch(
      { ...rest, projectId: existing.projectId, newEnvironment: { name: 'staging' } },
      'projectAdmin',
    );
    expect(made.projectId).toBe(existing.projectId);
    expect(made.deploymentId).not.toBeNull();
  });

  it('refuses a body that names no place, two places, or something else than what it says', async () => {
    const repo = repository();
    const { newProject, newEnvironment, ...rest } = request(repo);
    for (const place of [
      {},
      { newProject },
      { newEnvironment },
      { projectId: existing.projectId },
      { environmentId: existing.environmentId },
      { ...existing, newEnvironment },
      { ...existing, newProject },
      { newProject, environmentId: existing.environmentId },
      { projectId: existing.projectId, newProject, newEnvironment },
    ])
      await refused({ ...rest, ...place }, 400, 'invalid_launch_place');
    for (const body of [
      { ...rest, newProject: [], newEnvironment },
      { ...rest, newProject: 'web', newEnvironment },
      { ...rest, newProject: { ...newProject, protected: false }, newEnvironment },
      { ...rest, newProject, newEnvironment: { name: '../x' } },
      { ...rest, newProject, newEnvironment: { name: 'x', deployEachPush: 'no' } },
      { ...rest, newProject, newEnvironment, config: null },
      { ...rest, newProject, newEnvironment, config: [] },
      { ...rest, newProject, newEnvironment, secrets: [{ name: 'lower', value: 'x' }] },
      { ...rest, newProject, newEnvironment, secrets: [{ name: 'A', value: '' }] },
      { ...rest, newProject, newEnvironment, secrets: { name: 'A', value: 'x' } },
      { ...rest, newProject, newEnvironment, directory: null },
      { ...rest, newProject, newEnvironment, branch: '' },
    ])
      await fixture.post(path(), 'owner', body).expect(400);
    await refused(
      { ...rest, newProject, newEnvironment, directory: '../../etc' },
      400,
      'repository_directory_unknown',
    );
    expect(repo.branches.size).toBe(1);
  });

  it('bounds the readings of repositories, with those of the proposals', async () => {
    const repo = repository();
    readingsAt = Date.now();
    for (let index = 0; index < 10; index++)
      await fixture
        .post(`${fixture.root}/repository-proposals`, 'owner', {
          installationId: 31,
          repositoryId: repo.id,
        })
        .expect(200);
    await fixture.post(path(), 'owner', request(repo)).expect(429);
    expect(repo.branches.size).toBe(1);
  });
});
