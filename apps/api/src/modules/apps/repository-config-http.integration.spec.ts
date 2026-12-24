import { createHash } from 'node:crypto';

import { Secret } from '@shipkeep/domain';
import { MAX_CONFIG_BYTES } from '@shipkeep/config-schema';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { parse } from 'yaml';

import { ServiceUnavailableException } from '@nestjs/common';

import { auditLog } from '../../testing/audit-log';
import { AppConfig } from '../../platform/config/app-config';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ExternalOperations } from '../operations/application/external-operations';
import { ExternalOperationsWorker } from '../operations/infrastructure/operation-recovery';
import { noGithubWrites } from '../../testing/github-writes';
import { tenantHttpFixture } from '../../testing/tenant-http';
import {
  GITHUB_API,
  GITHUB_MANIFESTS,
  type GithubApi,
  type GithubManifests,
} from '../git/application/ports';
import type { TokenScope } from '../git/domain/github-api';

/** A key-shaped value that is no key, put together here so that no scanner reads the source as one. */
function fakePem(body: string): string {
  const armor = (edge: string, kind = 'PRIVATE') => `-----${edge} RSA ${kind} KEY-----`;
  return `${armor('BEGIN')}\n${body}\n${armor('END')}\n`;
}

const HEAD = 'a'.repeat(40);
const IMAGE = `ghcr.io/acme/storefront@sha256:${'c'.repeat(64)}`;
const FILE = `# The storefront: every push to main deploys it.
version: 1
name: storefront
build:
  type: image
  image: "${IMAGE}"
run:
  port: 3000
scale:
  replicas: 1 # scale later
`;
const blobOf = (text: string) => createHash('sha1').update(text).digest('hex');
/** The hash of the n-th commit the fake GitHub takes. */
const commitOf = (n: number) => n.toString(16).padStart(40, 'e');

/**
 * Issue #214: a Git application's shipkeep.yml as its repository holds it, whether the
 * application runs it, and what a change from the interface would write, over HTTP with
 * PostgreSQL and a fake GitHub.
 */
describe("a Git application's shipkeep.yml over HTTP", () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const scopes: TokenScope[] = [];
  const revoked: string[] = [];
  let file = FILE;
  /** Branches GitHub refuses a commit on, as a protected branch does. */
  const protectedBranches = new Set<string>();
  // The branch's head and each commit's message: a commit on main moves it on, as GitHub would.
  let mainHead = HEAD;
  const messages = new Map<string, string>([[HEAD, 'Add shipkeep.yml']]);
  const written: { branch: string; text: string }[] = [];
  const pulls: { head: string; base: string; title: string; body: string }[] = [];
  // #600: main's history from its head, newest first, which a lookup lists.
  let history = [HEAD];
  /** Each change's own branch, at its head, and the pull request open from it. */
  const changeBranches = new Map<string, string>();
  const openPulls = new Map<
    string,
    { number: number; url: string; state: 'open' | 'closed'; createdAt: Date }
  >();
  /** The number of the next pull request, refusals of commits on change branches, failures. */
  let nextPull = 7;
  let refuseBranchCommits = false;
  let failOpens = 0;
  const forwarded: string[] = [];
  /** GitHub slow on each file read and write, within its client's 10 seconds a request. */
  let slowMs = 0;
  /** Whether each GitHub call ran inside an SQL transaction, and whether the account was free. */
  const ambient: boolean[] = [];
  const accountLocked: boolean[] = [];
  /** Writes GitHub fails before taking them, and writes it takes but whose answer is lost. */
  let failWrites = 0;
  let loseAnswers = 0;
  const probe = async () => {
    ambient.push(fixture.app.get(PrismaUnitOfWork).inTransaction());
    if (slowMs) await new Promise((resolve) => setTimeout(resolve, slowMs));
  };
  const manifests: GithubManifests = {
    convert: () =>
      Promise.resolve({
        id: 727272,
        slug: 'shipkeep-sync-d4e5f6',
        name: 'Shipkeep sync d4e5f6',
        owner: { login: 'acme-corp' },
        client_id: 'Iv23liFakeSync',
        client_secret: 'sk_test_fake_client_secret',
        webhook_secret: 'whsec_test_fake_webhook_secret',
        pem: fakePem('MIIEfakeKeyMaterialForShipkeepTests=='),
      }),
  };
  const github: GithubApi = {
    appJwt: (appId) => new Secret(`jwt-for-${String(appId)}`),
    installationToken: (_jwt, _installationId, scope) => {
      scopes.push(scope);
      return Promise.resolve({
        token: new Secret(`ghs_token_${String(scopes.length)}`),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    },
    repositories: () => Promise.resolve({ repositories: [], truncated: false }),
    repository: (_token, installationId, repositoryId) =>
      Promise.resolve({
        installationId,
        id: repositoryId,
        fullName: 'acme-corp/storefront',
        defaultBranch: 'main',
        private: true,
      }),
    branchHead: (_token, _fullName, branch) =>
      Promise.resolve(branch === 'main' ? mainHead : changeBranches.get(branch)),
    // One-click deployment (ADR 0039) is not what these tests are about.
    tree: () => Promise.reject(new Error('no tree')),
    text: () => Promise.resolve(undefined),
    file: () => Promise.resolve(file),
    ...noGithubWrites,
    fileAt: async (_token, _fullName, path, ref) => {
      await probe();
      return path === 'shipkeep.yml' && (ref === mainHead || ref === 'main')
        ? { blobSha: blobOf(file), text: file }
        : undefined;
    },
    // A change's branch and pull request stay on GitHub: an attempt that comes again finds them.
    createBranch: (_token, _fullName, branch, commit) => {
      if (changeBranches.has(branch)) return Promise.resolve(false);
      changeBranches.set(branch, commit);
      return Promise.resolve(true);
    },
    commitMessage: (_token, _fullName, commit) => Promise.resolve(messages.get(commit)),
    openPullRequestFrom: (_token, _fullName, head) => {
      const pull = openPulls.get(head);
      return Promise.resolve(
        pull?.state === 'open' ? { number: pull.number, url: pull.url } : undefined,
      );
    },
    pullRequestFrom: (_token, _fullName, head) => {
      const pull = openPulls.get(head);
      const headSha = changeBranches.get(head);
      return Promise.resolve(pull && headSha ? { ...pull, headSha, merged: false } : undefined);
    },
    fastForwardBranch: (_token, _fullName, branch, commit) => {
      if (!changeBranches.has(branch)) return Promise.resolve(false);
      forwarded.push(branch);
      changeBranches.set(branch, commit);
      return Promise.resolve(true);
    },
    commits: (_token, _fullName, head, page) =>
      Promise.resolve(
        head === mainHead
          ? history
              .slice((page - 1) * 100, page * 100)
              .map((sha) => ({ sha, message: messages.get(sha) ?? 'Another change' }))
          : undefined,
      ),
    writeFile: async (_token, _fullName, change) => {
      await probe();
      // Who asked holds no lock on their account while GitHub is waited for.
      try {
        await admin.query('BEGIN');
        await admin.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT', [
          fixture.actors.owner.id,
        ]);
        accountLocked.push(false);
      } catch {
        accountLocked.push(true);
      } finally {
        await admin.query('ROLLBACK');
      }
      if (failWrites > 0) {
        failWrites--;
        throw new ServiceUnavailableException('GitHub could not be reached.');
      }
      if (protectedBranches.has(change.branch)) return 'refused';
      if (refuseBranchCommits && change.branch !== 'main') return 'refused';
      written.push({ branch: change.branch, text: change.text });
      // Each commit its own hash, as GitHub gives.
      const sha = commitOf(written.length);
      messages.set(sha, change.message);
      if (change.branch === 'main') {
        file = change.text;
        mainHead = sha;
        history = [mainHead, ...history];
      } else changeBranches.set(change.branch, sha);
      if (loseAnswers > 0) {
        // GitHub took it; its answer never came back.
        loseAnswers--;
        throw new ServiceUnavailableException('GitHub could not be reached.');
      }
      return {
        commitSha: sha,
        url: `https://github.com/acme-corp/storefront/commit/${sha}`,
      };
    },
    openPullRequest: async (_token, _fullName, request) => {
      await probe();
      if (failOpens > 0) {
        failOpens--;
        throw new ServiceUnavailableException('GitHub could not be reached.');
      }
      pulls.push({ ...request });
      const opened = {
        number: nextPull,
        url: `https://github.com/acme-corp/storefront/pull/${String(nextPull)}`,
      };
      openPulls.set(request.head, { ...opened, state: 'open', createdAt: new Date() });
      return opened;
    },
    revoke: (token) => {
      revoked.push(token.expose());
      return Promise.resolve(true);
    },
  };
  let applicationId = '';
  const path = () => `${fixture.environment}/applications/${applicationId}/repository-config`;
  const document = () =>
    parse(file) as { scale: Record<string, unknown> } & Record<string, unknown>;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: manifests },
      { token: GITHUB_API, value: github },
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
         repository_selection, suspended_at, created_at, updated_at, app_id)
       SELECT $1, 31, 'acme-corp', 'Organization', 'selected', NULL, now(), now(), app_id
       FROM github_apps WHERE organization_id = $1`,
      [fixture.organizationId],
    );
    const created = await fixture
      .post(`${fixture.environment}/applications/github`, 'owner', {
        installationId: 31,
        repositoryId: 601,
        branch: 'main',
      })
      .expect(201);
    applicationId = (created.body as { id: string }).id;
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('shows the file, and whether the application runs it', async () => {
    const shown = await fixture.get(path(), 'owner').expect(200);
    expect(shown.body).toEqual({
      fullName: 'acme-corp/storefront',
      branch: 'main',
      configPath: 'shipkeep.yml',
      commitSha: HEAD,
      blobSha: blobOf(FILE),
      text: FILE,
      appliedCommitSha: HEAD,
      valid: true,
      applied: true,
    });
    // One repository, its contents read only, the token given back.
    expect(scopes.at(-1)).toEqual({
      repositoryIds: [601],
      permissions: { contents: 'read', metadata: 'read' },
    });
    expect(revoked).toHaveLength(scopes.length);

    // Changed in the repository and not applied yet: drift.
    file = FILE.replace('replicas: 1', 'replicas: 2');
    expect((await fixture.get(path(), 'owner').expect(200)).body).toMatchObject({
      blobSha: blobOf(file),
      valid: true,
      applied: false,
    });
    // A file this application cannot run is shown, and said invalid: another name, or the
    // control plane's own name as a domain, which a change of it would be refused for too.
    file = FILE.replace('name: storefront', 'name: another-app');
    expect((await fixture.get(path(), 'owner').expect(200)).body).toMatchObject({
      valid: false,
      applied: false,
    });
    const controlPlane = new URL(fixture.app.get(AppConfig).get('API_PUBLIC_URL')).hostname;
    file = `${FILE}domains: [${controlPlane}]\n`;
    expect((await fixture.get(path(), 'owner').expect(200)).body).toMatchObject({
      valid: false,
      applied: false,
    });
    file = FILE;
    await fixture.get(path(), 'outsider').expect(404);
  });

  it('previews a change: the text written, with its comments, and the lines it changes', async () => {
    const next = document();
    next.scale['replicas'] = 3;
    const preview = await fixture
      .post(`${path()}/preview`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .expect(200);
    const body = preview.body as {
      changedText: string;
      diff: unknown[];
      blobSha: string;
      writeMode: string;
    };
    expect(body.blobSha).toBe(blobOf(FILE));
    expect(body.writeMode).toBe('pull_request');
    expect(body.changedText).toBe(FILE.replace('replicas: 1 #', 'replicas: 3 #'));
    expect(body.diff).toEqual([
      { kind: 'skipped', count: 6 },
      { kind: 'same', text: 'run:' },
      { kind: 'same', text: '  port: 3000' },
      { kind: 'same', text: 'scale:' },
      { kind: 'removed', text: '  replicas: 1 # scale later' },
      { kind: 'added', text: '  replicas: 3 # scale later' },
    ]);
  });

  it('refuses a change made against another text, invalid, renamed or not allowed', async () => {
    const next = document();
    const refused = async (body: object, status: number, code: string) => {
      const answer = await fixture.post(`${path()}/preview`, 'owner', body).expect(status);
      expect(answer.body).toMatchObject({ code });
    };
    // The file changed since it was read.
    await refused({ config: next, blobSha: 'f'.repeat(40) }, 409, 'config_file_changed');
    await refused(
      { config: { ...next, run: { port: 'x' } }, blobSha: blobOf(FILE) },
      400,
      'invalid_application_config',
    );
    await refused(
      { config: { ...next, name: 'renamed' }, blobSha: blobOf(FILE) },
      400,
      'application_name_immutable',
    );
    // Comments kept around a longer value would take the file over its size.
    // The file at exactly its largest size: one more byte is refused.
    const padded = `${FILE}#${'x'.repeat(MAX_CONFIG_BYTES - FILE.length - 2)}\n`;
    file = padded;
    const longer = document();
    longer.scale['replicas'] = 10;
    await refused({ config: longer, blobSha: blobOf(padded) }, 400, 'config_file_too_large');
    file = FILE;
    for (const blobSha of ['HEAD', '', 'A'.repeat(40)])
      await fixture.post(`${path()}/preview`, 'owner', { config: next, blobSha }).expect(400);
    await fixture
      .post(`${path()}/preview`, 'outsider', { config: next, blobSha: blobOf(FILE) })
      .expect(404);
  });

  it('refuses both for an application that runs an image', async () => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'image-app',
          build: { type: 'image', image: IMAGE },
          run: { port: 80 },
        },
      })
      .expect(201);
    const imagePath = `${fixture.environment}/applications/${(created.body as { id: string }).id}/repository-config`;
    expect((await fixture.get(imagePath, 'owner').expect(409)).body).toMatchObject({
      code: 'application_not_from_repository',
    });
  });
  it('writes a change as a pull request by default, audited, and leaves the application alone', async () => {
    const next = document();
    next.scale['replicas'] = 3;
    const before = (
      await fixture.get(`${fixture.environment}/applications/${applicationId}`, 'owner').expect(200)
    ).body as { configSha: string };
    const answer = await fixture
      .post(`${path()}/changes`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .expect(201);
    expect(answer.body).toMatchObject({
      via: 'pull_request',
      number: 7,
      url: 'https://github.com/acme-corp/storefront/pull/7',
      commitSha: commitOf(written.length),
    });
    const branch = (answer.body as { branch: string }).branch;
    expect(branch).toMatch(/^shipkeep\/config-[0-9a-f]{16}$/);
    expect(written.at(-1)).toEqual({
      branch,
      text: FILE.replace('replicas: 1 #', 'replicas: 3 #'),
    });
    expect(pulls.at(-1)).toMatchObject({
      head: branch,
      base: 'main',
      title: 'Change the configuration of storefront',
    });
    // No person goes to GitHub: the audit log keeps who asked.
    expect(JSON.stringify(pulls.at(-1))).not.toContain('@');
    expect(scopes.at(-1)).toEqual({
      repositoryIds: [601],
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
    expect(revoked).toHaveLength(scopes.length);
    const events = await auditLog().findMany({
      where: { action: 'application.config_written', targetId: applicationId },
    });
    expect(events.map((event) => [event.actorId, event.metadata])).toEqual([
      [
        fixture.actors.owner.id,
        expect.objectContaining({
          via: 'pull_request',
          pullRequest: 7,
          pullRequestBranch: branch,
          fromCommit: HEAD,
          url: 'https://github.com/acme-corp/storefront/pull/7',
        }),
      ],
    ]);
    // The repository's push applies it, like any other: nothing changed in Shipkeep yet.
    const after = (
      await fixture.get(`${fixture.environment}/applications/${applicationId}`, 'owner').expect(200)
    ).body as { configSha: string };
    expect(after.configSha).toBe(before.configSha);
  });

  it('commits when the project says so, and makes a pull request of what a protected branch refuses', async () => {
    await admin.query(`UPDATE projects SET git_write_mode = 'commit' WHERE id = $1`, [
      fixture.projectId,
    ]);
    const next = document();
    next.scale['replicas'] = 2;
    const committed = await fixture
      .post(`${path()}/changes`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .expect(201);
    expect(committed.body).toMatchObject({ via: 'commit', commitSha: commitOf(written.length) });
    expect(written.at(-1)).toMatchObject({ branch: 'main' });
    // Sent again, as after an answer that never arrived: the branch moved on by this very change,
    // which is answered with its commit, not written twice.
    const count = written.length;
    const again = await fixture
      .post(`${path()}/changes`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .expect(201);
    expect(again.body).toEqual(committed.body);
    expect(written).toHaveLength(count);
    // On the file as it is now, a protected branch makes a pull request of another change.
    protectedBranches.add('main');
    const later = document();
    later.scale['replicas'] = 6;
    const pulled = await fixture
      .post(`${path()}/changes`, 'owner', { config: later, blobSha: blobOf(file) })
      .expect(201);
    expect(pulled.body).toMatchObject({ via: 'pull_request', number: 7 });
    protectedBranches.clear();
    file = FILE;
    mainHead = HEAD;
    await admin.query(`UPDATE projects SET git_write_mode = 'pull_request' WHERE id = $1`, [
      fixture.projectId,
    ]);
  });

  it('answers a retry with the same key once more, and writes nothing again', async () => {
    const next = document();
    next.scale['replicas'] = 4;
    // A large configuration too: its retry is matched by the body's digest.
    next['env'] = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`SETTING_${String(index)}`, 'x'.repeat(250)]),
    );
    const key = uuidv7();
    const count = written.length;
    const first = await fixture
      .post(`${path()}/changes`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .set('Idempotency-Key', key)
      .expect(201);
    const again = await fixture
      .post(`${path()}/changes`, 'owner', { config: next, blobSha: blobOf(FILE) })
      .set('Idempotency-Key', key)
      .expect(201);
    expect(again.body).toEqual(first.body);
    expect(written).toHaveLength(count + 1);
  });

  it('writes nothing for a change that changes nothing, or made against another text', async () => {
    const count = written.length;
    expect(
      (
        await fixture
          .post(`${path()}/changes`, 'owner', { config: document(), blobSha: blobOf(FILE) })
          .expect(400)
      ).body,
    ).toMatchObject({ code: 'config_unchanged' });
    const next = document();
    next.scale['replicas'] = 5;
    expect(
      (
        await fixture
          .post(`${path()}/changes`, 'owner', { config: next, blobSha: 'f'.repeat(40) })
          .expect(409)
      ).body,
    ).toMatchObject({ code: 'config_file_changed' });
    await fixture
      .post(`${path()}/changes`, 'outsider', { config: next, blobSha: blobOf(FILE) })
      .expect(404);
    expect(written).toHaveLength(count);
  });

  // #600, ADR 0036: a change is a durable external operation. GitHub is asked outside any SQL
  // transaction, and what it took is recorded once, even when the request could not record it.
  describe('as a durable operation (#600)', () => {
    const changes = () => `${path()}/changes`;
    const latest = async () => {
      const rows = await admin.query<{ id: string; state: string; attempts: number }>(
        `SELECT id, state, attempts FROM external_operations
         WHERE kind = 'repository_config_change' ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
      expect(rows.rows).toHaveLength(1);
      const [row] = rows.rows;
      return row;
    };
    const state = async (id: string) =>
      (
        await admin.query<{ state: string }>(
          'SELECT state FROM external_operations WHERE id = $1',
          [id],
        )
      ).rows[0]?.state;
    const audited = async (id: string) =>
      (
        await auditLog().findMany({
          where: { action: 'application.config_written', targetId: applicationId },
        })
      ).filter((event) => (event.metadata as Record<string, unknown>)['operationId'] === id);
    const change = (replicas: number) => {
      const next = document();
      next.scale['replicas'] = replicas;
      return { config: next, blobSha: blobOf(FILE) };
    };

    it('writes a slow but valid change outside any transaction, with no lock on the account', async () => {
      ambient.length = 0;
      accountLocked.length = 0;
      const count = written.length;
      // Two reads and a write of 5.5 seconds each: more than the 10 seconds of a transaction.
      slowMs = 5_500;
      let answer: { body: unknown };
      try {
        answer = await fixture
          .post(changes(), 'owner', change(7))
          .set('Idempotency-Key', uuidv7())
          .expect(201);
      } finally {
        slowMs = 0;
      }
      expect(answer.body).toMatchObject({ via: 'pull_request', number: 7 });
      expect(written).toHaveLength(count + 1);
      expect(ambient.length).toBeGreaterThanOrEqual(4);
      expect(ambient.filter(Boolean)).toEqual([]);
      expect(accountLocked).toEqual([false]);
      const operation = await latest();
      expect(operation).toMatchObject({ state: 'completed', attempts: 1 });
      expect(await audited(operation.id)).toHaveLength(1);
    });

    it('records once what GitHub took while the audit store was down, without the user sending it again', async () => {
      const key = uuidv7();
      const count = written.length;
      await admin.query(
        `ALTER TABLE audit_events ADD CONSTRAINT test_reject_config_written
           CHECK (action <> 'application.config_written') NOT VALID`,
      );
      let id: string;
      try {
        const refused = await fixture
          .post(changes(), 'owner', change(8))
          .set('Idempotency-Key', key)
          .expect(503);
        expect(refused.body).toMatchObject({ code: 'config_written_unrecorded' });
        // Neither the store's error nor any credential reaches the answer.
        expect(JSON.stringify(refused.body)).not.toMatch(/test_reject|audit_events|ghs_|jwt-for/);
        ({ id } = await latest());
        expect(await state(id)).toBe('applied');
      } finally {
        await admin.query('ALTER TABLE audit_events DROP CONSTRAINT test_reject_config_written');
      }
      expect(written).toHaveLength(count + 1);
      // Recovery's job, made due now rather than in two minutes, is run by the worker.
      await admin.query(
        `UPDATE shipkeep_jobs.job SET start_after = now()
         WHERE name = 'external-operations' AND data->>'operationId' = $1`,
        [id],
      );
      await fixture.app.get(ExternalOperationsWorker).start();
      await expect.poll(() => state(id), { timeout: 30_000, interval: 250 }).toBe('completed');
      expect(await audited(id)).toHaveLength(1);
      expect(written).toHaveLength(count + 1);
      // The same key now answers what was written, and writes nothing again.
      const again = await fixture
        .post(changes(), 'owner', change(8))
        .set('Idempotency-Key', key)
        .expect(201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toMatchObject({ via: 'pull_request', number: 7 });
      expect(written).toHaveLength(count + 1);
      expect(await audited(id)).toHaveLength(1);
    });

    it('finds the commit GitHub took when its answer was lost, even once the branch moved on', async () => {
      await admin.query(`UPDATE projects SET git_write_mode = 'commit' WHERE id = $1`, [
        fixture.projectId,
      ]);
      const count = written.length;
      loseAnswers = 1;
      try {
        await fixture
          .post(changes(), 'owner', change(9))
          .set('Idempotency-Key', uuidv7())
          .expect(503);
        const { id } = await latest();
        expect(await state(id)).toBe('pending');
        expect(written).toHaveLength(count + 1);
        // Someone pushed after it before recovery came.
        messages.set('f'.repeat(40), 'Fix the port');
        mainHead = 'f'.repeat(40);
        history = [mainHead, ...history];
        // Recovery, after a restart: from the stored operation alone.
        const ended = await fixture.app.get(ExternalOperations).run(fixture.organizationId, id);
        expect(ended).toMatchObject({
          state: 'completed',
          result: { via: 'commit', commitSha: commitOf(count + 1) },
        });
        expect(written).toHaveLength(count + 1);
        expect(await audited(id)).toHaveLength(1);
      } finally {
        loseAnswers = 0;
        file = FILE;
        mainHead = HEAD;
        history = [HEAD];
        await admin.query(`UPDATE projects SET git_write_mode = 'pull_request' WHERE id = $1`, [
          fixture.projectId,
        ]);
      }
    });

    it('answers identical requests at once with one change, and refuses the key with another body', async () => {
      const key = uuidv7();
      const count = written.length;
      const opened = pulls.length;
      slowMs = 300;
      let answers: { status: number; body: unknown; headers: Record<string, string> }[];
      try {
        answers = await Promise.all(
          [0, 1].map(() =>
            fixture.post(changes(), 'owner', change(10)).set('Idempotency-Key', key).then(),
          ),
        );
      } finally {
        slowMs = 0;
      }
      expect(answers.map((answer) => answer.status)).toEqual([201, 201]);
      expect(answers[1]?.body).toEqual(answers[0]?.body);
      expect(answers.map((answer) => answer.headers['idempotency-replayed']).sort()).toEqual([
        'false',
        'true',
      ]);
      expect([written.length, pulls.length]).toEqual([count + 1, opened + 1]);
      const reused = await fixture
        .post(changes(), 'owner', change(11))
        .set('Idempotency-Key', key)
        .expect(409);
      expect(reused.body).toMatchObject({ code: 'idempotency_key_reused' });
      expect(written).toHaveLength(count + 1);
    });

    it('checks again who asked before each write: a withdrawn permission or a revoked credential stops it', async () => {
      const operations = fixture.app.get(ExternalOperations);
      const { id: userId, membershipId } = fixture.actors.environmentAdmin;
      const count = written.length;
      failWrites = 1;
      await fixture
        .post(changes(), 'environmentAdmin', change(12))
        .set('Idempotency-Key', uuidv7())
        .expect(503);
      const { id } = await latest();
      expect(await state(id)).toBe('pending');
      // Their role in the environment is withdrawn: recovery writes nothing.
      await admin.query(`UPDATE role_bindings SET role = 'viewer' WHERE membership_id = $1`, [
        membershipId,
      ]);
      await expect(operations.run(fixture.organizationId, id)).rejects.toThrow();
      // Given back, while their password changed: their credentials are revoked.
      await admin.query(`UPDATE role_bindings SET role = 'admin' WHERE membership_id = $1`, [
        membershipId,
      ]);
      await admin.query('UPDATE users SET security_version = security_version + 1 WHERE id = $1', [
        userId,
      ]);
      try {
        await expect(operations.run(fixture.organizationId, id)).rejects.toThrow();
      } finally {
        await admin.query(
          'UPDATE users SET security_version = security_version - 1 WHERE id = $1',
          [userId],
        );
      }
      expect(await state(id)).toBe('pending');
      expect(written).toHaveLength(count);
      // Once they may again, it is written, and audited as theirs.
      expect((await operations.run(fixture.organizationId, id)).state).toBe('completed');
      expect(written).toHaveLength(count + 1);
      expect((await audited(id)).map((event) => event.actorId)).toEqual([userId]);
    });

    it('keeps no credential in the operation of a change it writes', async () => {
      const key = uuidv7();
      await fixture.post(changes(), 'owner', change(15)).set('Idempotency-Key', key).expect(201);
      const { id } = await latest();
      const rows = await admin.query<{ row: string }>(
        'SELECT row_to_json(o)::text AS row FROM external_operations o WHERE id = $1',
        [id],
      );
      // The row is there: the check below cannot pass on nothing.
      expect(rows.rows).toHaveLength(1);
      const row = rows.rows[0]?.row ?? '';
      expect(row).toContain('"actor"');
      for (const secret of ['ghs_token', 'jwt-for-', 'sk_test_fake', 'whsec_test', 'MIIEfake', key])
        expect(row).not.toContain(secret);
    });

    // CodeRabbit on #704.
    it('audits once a change two users sent: written as the first, repeated as the second', async () => {
      const count = written.length;
      const opened = pulls.length;
      const first = await fixture
        .post(changes(), 'owner', change(16))
        .set('Idempotency-Key', uuidv7())
        .expect(201);
      const { id: writer } = await latest();
      // Another user, another key: GitHub holds the change already.
      const second = await fixture
        .post(changes(), 'environmentAdmin', change(16))
        .set('Idempotency-Key', uuidv7())
        .expect(201);
      const { id: repeater } = await latest();
      expect(second.body).toEqual(first.body);
      expect([written.length, pulls.length]).toEqual([count + 1, opened + 1]);
      const events = await auditLog().findMany({
        where: {
          action: { in: ['application.config_written', 'application.config_write_repeated'] },
          targetId: applicationId,
        },
      });
      const of = (id: string) =>
        events
          .filter((event) => (event.metadata as Record<string, unknown>)['operationId'] === id)
          .map((event) => [event.action, event.actorId]);
      expect(of(writer)).toEqual([['application.config_written', fixture.actors.owner.id]]);
      expect(of(repeater)).toEqual([
        ['application.config_write_repeated', fixture.actors.environmentAdmin.id],
      ]);
    });

    // CodeRabbit on #704.
    it('leaves the branch of a commit GitHub refused, records it, and takes it up when the change is sent again', async () => {
      const key = uuidv7();
      refuseBranchCommits = true;
      let refused: { body: { details?: { branch?: string; branchHead?: string } } };
      try {
        refused = await fixture
          .post(changes(), 'owner', change(21))
          .set('Idempotency-Key', key)
          .expect(409);
      } finally {
        refuseBranchCommits = false;
      }
      const { id } = await latest();
      const branch = refused.body.details?.branch ?? '';
      expect(refused.body).toMatchObject({
        code: 'repository_refused_change',
        details: {
          branch: expect.stringMatching(/^shipkeep\/config-[0-9a-f]{16}$/) as string,
          branchHead: HEAD,
        },
      });
      // Left on GitHub, at the head, holding nothing of the change, and recorded as such.
      expect(changeBranches.get(branch)).toBe(HEAD);
      const failed = await auditLog().findMany({
        where: { action: 'application.config_write_failed', targetId: applicationId },
      });
      expect(
        failed.find((event) => (event.metadata as Record<string, unknown>)['operationId'] === id)
          ?.metadata,
      ).toMatchObject({
        code: 'repository_refused_change',
        leftBranch: branch,
        leftBranchHead: HEAD,
      });
      // Someone pushes to main; the change, sent again, moves its branch up and is written.
      messages.set('b'.repeat(40), 'Bump the README');
      mainHead = 'b'.repeat(40);
      history = [mainHead, ...history];
      try {
        const again = await fixture
          .post(changes(), 'owner', change(21))
          .set('Idempotency-Key', key)
          .expect(201);
        expect(again.body).toMatchObject({ via: 'pull_request', branch });
        expect(forwarded).toEqual([branch]);
      } finally {
        mainHead = HEAD;
        history = [HEAD];
      }
    });

    it('opens a new pull request for a change sent again after its first was closed, even after a failed attempt', async () => {
      const first = await fixture
        .post(changes(), 'owner', change(22))
        .set('Idempotency-Key', uuidv7())
        .expect(201);
      const { branch } = first.body as { branch: string };
      // Its author closes it, without merging.
      const closed = openPulls.get(branch);
      if (!closed) throw new Error('no pull request');
      openPulls.set(branch, {
        ...closed,
        state: 'closed',
        createdAt: new Date(Date.now() - 60_000),
      });
      // Sent again: opening its new pull request fails once.
      nextPull = 8;
      failOpens = 1;
      try {
        await fixture
          .post(changes(), 'owner', change(22))
          .set('Idempotency-Key', uuidv7())
          .expect(503);
        const { id } = await latest();
        // Recovery takes the closed one for no result of this operation: it opens its own.
        const ended = await fixture.app.get(ExternalOperations).run(fixture.organizationId, id);
        expect(ended).toMatchObject({ state: 'completed', result: { number: 8 } });
        expect((await audited(id)).map((event) => event.action)).toEqual([
          'application.config_written',
        ]);
      } finally {
        nextPull = 7;
        failOpens = 0;
      }
    });

    it('records the commit GitHub took for someone whose role went before recovery came', async () => {
      const operations = fixture.app.get(ExternalOperations);
      const { id: userId, membershipId } = fixture.actors.environmentAdmin;
      await admin.query(`UPDATE projects SET git_write_mode = 'commit' WHERE id = $1`, [
        fixture.projectId,
      ]);
      const count = written.length;
      loseAnswers = 1;
      try {
        await fixture
          .post(changes(), 'environmentAdmin', change(17))
          .set('Idempotency-Key', uuidv7())
          .expect(503);
        const { id } = await latest();
        await admin.query(`UPDATE role_bindings SET role = 'viewer' WHERE membership_id = $1`, [
          membershipId,
        ]);
        // Looking is read only, in the operation's own repository: no right to write is needed.
        expect((await operations.run(fixture.organizationId, id)).state).toBe('completed');
        expect(written).toHaveLength(count + 1);
        expect((await audited(id)).map((event) => event.actorId)).toEqual([userId]);
      } finally {
        loseAnswers = 0;
        await admin.query(`UPDATE role_bindings SET role = 'admin' WHERE membership_id = $1`, [
          membershipId,
        ]);
        file = FILE;
        mainHead = HEAD;
        history = [HEAD];
        await admin.query(`UPDATE projects SET git_write_mode = 'pull_request' WHERE id = $1`, [
          fixture.projectId,
        ]);
      }
    });
  });
});
