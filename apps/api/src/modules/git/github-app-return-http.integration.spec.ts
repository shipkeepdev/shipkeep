import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { GithubStandIn, type StandInDelivery } from '../../testing/github-stand-in';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { GITHUB_API, GITHUB_MANIFESTS } from './application/ports';
import { githubAppLockKey } from './infrastructure/github-app-lock';
import { GithubApiClient } from './infrastructure/github-api.client';
import { GithubManifestClient } from './infrastructure/github-manifest.client';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const CONFIG = (name: string) =>
  `version: 1\nname: ${name}\nbuild: { type: image, image: "ghcr.io/acme/billing@sha256:${'c'.repeat(64)}" }\nrun:\n  port: 3000\n`;

/**
 * #844 (ADR 0031) over HTTP, with PostgreSQL, the runtime role, Shipkeep's own GitHub clients and
 * a stand-in that answers them as GitHub documents.
 */
describe('coming back from GitHub, and replacing its App', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const github = new GithubStandIn();
  const app = () => `${fixture.root}/github-app`;

  /** The manifest flow in a browser: what GitHub answers with, as the query of the page it opens. */
  const register = async (body: object = { owner: 'user' }) => {
    const creation = await fixture.post(`${app()}/manifests`, 'owner', body).expect(201);
    const { url, manifest } = creation.body as { url: string; manifest: string };
    const state = new URL(url).searchParams.get('state') ?? '';
    return new URL(github.register(manifest, state)).searchParams;
  };
  const connect = async (query: URLSearchParams) =>
    (
      await fixture
        .post(app(), 'owner', { code: query.get('code'), state: query.get('state') })
        .expect(201)
    ).body as { appId: number; replaced: { appId: number; name: string } | null };
  const check = (installationId: unknown, actor: 'owner' | 'admin' | 'member' = 'owner') =>
    fixture.post(`${app()}/installations`, actor, { installationId });
  const deliver = (event: StandInDelivery) =>
    fixture
      .http()
      .post(`/api/v1/webhooks/github/${fixture.organizationId}`)
      .set(event.headers)
      .send(event.body);
  const rows = async () =>
    (
      await admin.query<{ id: string; selection: string; suspended: boolean; removed: boolean }>(
        `SELECT installation_id AS id, repository_selection AS selection,
           suspended_at IS NOT NULL AS suspended, deleted_at IS NOT NULL AS removed
         FROM github_installations WHERE organization_id = $1 ORDER BY installation_id`,
        [fixture.organizationId],
      )
    ).rows.map((row) => ({ ...row, id: Number(row.id) }));
  const audited = async (targetId: string | number) =>
    (
      await auditLog().findMany({
        where: { targetId: String(targetId) },
        orderBy: { createdAt: 'asc' },
      })
    ).map((event) => [event.action, event.actorKind]);
  const listed = async () =>
    (
      (await fixture.get(`${app()}/repositories`).expect(200)).body as {
        repositories: { fullName: string }[];
      }
    ).repositories.map((repository) => repository.fullName);
  const connections = async () =>
    (
      (await fixture.get(`${app()}/applications`).expect(200)).body as {
        items: { name: string; connected: boolean }[];
      }
    ).items.map(({ name, connected }) => [name, connected]);
  const confirm = (name: string, target: string, actor: 'owner' | 'admin' = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'github_app.replace',
      target,
      name,
    });

  /**
   * Deletes the App as `client`, as a replacement under way does; the answer puts it back, with its
   * installations.
   */
  const withdraw = async (client: Client) => {
    const { rows: apps } = await client.query<{ app: object }>(
      'SELECT to_jsonb(a) AS app FROM github_apps a WHERE organization_id = $1',
      [fixture.organizationId],
    );
    await client.query('DELETE FROM github_apps WHERE organization_id = $1', [
      fixture.organizationId,
    ]);
    return async () => {
      await admin.query(
        'INSERT INTO github_apps SELECT * FROM jsonb_populate_record(NULL::github_apps, $1)',
        [apps[0]?.app],
      );
      await admin.query(
        'UPDATE github_installations SET app_id = $2 WHERE organization_id = $1 AND deleted_at IS NULL',
        [fixture.organizationId, appId],
      );
    };
  };

  let appId = 0;
  let installationId = 0;
  const applications: Record<string, string> = {};

  beforeAll(async () => {
    for (const [id, fullName] of [
      [501, 'acme-corp/billing'],
      [502, 'acme-corp/site'],
    ] as const)
      github.repositories.set(id, {
        id,
        fullName,
        branches: { main: HEAD },
        files: { 'shipkeep.yml': CONFIG(fullName.slice('acme-corp/'.length)) },
      });
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: new GithubManifestClient(github.fetch) },
      { token: GITHUB_API, value: new GithubApiClient(github.fetch) },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('comes back from the installation without a code, and records what GitHub answers', async () => {
    await check(77).expect(409, /github_app_missing/);
    appId = (await connect(await register())).appId;
    const installed = github.install(appId, [501]);
    installationId = installed.id;
    const query = new URL(installed.location).searchParams;
    // What the page gets: the identifier and what happened, and nothing that completes a flow.
    expect([...query.keys()].sort()).toEqual(['installation_id', 'setup_action']);
    expect(query.get('setup_action')).toBe('install');

    // The event is late: the installation is known all the same, and its repositories are listed.
    const checked = await check(Number(query.get('installation_id'))).expect(200);
    expect(checked.body).toEqual({
      installationId,
      accountLogin: 'acme-corp',
      accountType: 'Organization',
      repositorySelection: 'selected',
      suspended: false,
    });
    expect(await rows()).toEqual([
      { id: installationId, selection: 'selected', suspended: false, removed: false },
    ]);
    expect(await listed()).toEqual(['acme-corp/billing']);
    // Its event then adds nothing, and neither does asking again: one audit, in the owner's name.
    await deliver(installed.event).expect(204);
    await check(installationId).expect(200);
    expect(await audited(installationId)).toEqual([['github.installation_added', 'user']]);
  });

  it('sees a change of repositories at once, whichever comes first', async () => {
    const changed = github.choose(installationId, [501, 502]);
    expect(new URL(changed.location).searchParams.get('setup_action')).toBe('update');
    await check(installationId).expect(200);
    // Listed a moment ago, and asked again because the installation was.
    expect(await listed()).toEqual(['acme-corp/billing', 'acme-corp/site']);
    await deliver(changed.event).expect(204);
    const again = github.choose(installationId, 'all');
    await deliver(again.event).expect(204);
    expect((await check(installationId).expect(200)).body).toMatchObject({
      repositorySelection: 'all',
    });
    expect((await audited(installationId)).slice(1)).toEqual([
      ['github.installation_repositories_changed', 'user'],
      ['github.installation_repositories_changed', 'system'],
    ]);
  });

  it('refuses an installation of another App, and stores nothing of what the URL says', async () => {
    const before = await rows();
    const audits = await auditLog().count();
    // Someone else's App, installed on the same GitHub account.
    const manifest = JSON.stringify({
      name: 'Someone else',
      redirect_url: 'https://elsewhere.example.com/app',
      hook_attributes: { url: 'https://elsewhere.example.com/hook' },
      default_permissions: { contents: 'write' },
    });
    github.register(manifest, 's'.repeat(43), 'mallory');
    const theirs = github.install(github.app().id, 'all');
    for (const spoofed of [theirs.id, 4_000_000_001])
      await check(spoofed).expect(400, /github_installation_unknown/);
    for (const malformed of [0, -1, 1.5, 2 ** 60, '77', `${String(theirs.id)}/../1`, null, [77]])
      await check(malformed).expect(400);
    // Only an owner asks, with a session's own proof.
    for (const actor of ['admin', 'member'] as const)
      await check(installationId, actor).expect(404);
    // Not from another site: no Origin, no proof.
    await fixture.http().post(`${app()}/installations`).send({ installationId }).expect(403);
    expect(await rows()).toEqual(before);
    expect(await auditLog().count()).toBe(audits);
  });

  it('says when GitHub does not answer, or no longer takes the App', async () => {
    github.intercept = (method, path) =>
      path === `/app/installations/${String(installationId)}`
        ? new Response('<html>secret details</html>', { status: 502 })
        : undefined;
    const down = await check(installationId).expect(503);
    expect(JSON.stringify(down.body)).not.toContain('secret details');
    github.intercept = () => new Response('{"message":"bad key"}', { status: 401 });
    await check(installationId).expect(409, /github_app_refused/);
    github.intercept = null;
  });

  it('lists the applications of the App, and leaves a connected one as it is', async () => {
    for (const [name, repositoryId] of [
      ['billing', 501],
      ['site', 502],
    ] as const) {
      const created = await fixture
        .post(`${fixture.environment}/applications/github`, 'owner', {
          installationId,
          repositoryId,
          branch: 'main',
        })
        .expect(201);
      applications[name] = (created.body as { id: string }).id;
    }
    expect(await connections()).toEqual([
      ['billing', true],
      ['site', true],
    ]);
    for (const actor of ['admin', 'member'] as const)
      await fixture.get(`${app()}/applications`, actor).expect(404);
    await fixture
      .post(
        `${fixture.environment}/applications/${applications['billing'] ?? ''}/repository/connect`,
        'owner',
        {},
      )
      .expect(200);
    expect(await audited(applications['billing'] ?? '')).not.toContainEqual([
      'application.repository_connected',
      'user',
    ]);
  });

  describe('a replacement', () => {
    let query: URLSearchParams;

    it('needs the App’s name typed by an owner, for this App, once', async () => {
      const { name } = github.app(appId);
      await confirm(name, String(appId), 'admin').expect(404);
      await confirm('Another name', String(appId)).expect(400, /confirmation_name_mismatch/);
      await confirm(name, '1').expect(404);
      const wrong = await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'application.delete',
          target: applications['billing'],
          name: 'billing',
        })
        .expect(201);
      for (const confirmation of [(wrong.body as { token: string }).token, 'x.y.z'])
        await fixture
          .post(`${app()}/manifests`, 'owner', {
            owner: 'user',
            replacesAppId: appId,
            confirmation,
          })
          .expect(400, /confirmation_rejected/);

      const issued = await confirm(name, String(appId)).expect(201);
      const confirmation = (issued.body as { token: string }).token;
      const replacement = { owner: 'user', replacesAppId: appId, confirmation };
      query = await register(replacement);
      await fixture
        .post(`${app()}/manifests`, 'owner', replacement)
        .expect(400, /confirmation_rejected/);
    });

    it('leaves the App in place working until GitHub has made the other', async () => {
      expect(await listed()).toEqual(['acme-corp/billing', 'acme-corp/site']);
      await deliver(github.choose(installationId, [501, 502]).event).expect(204);
      // The runtime role deletes no other App than the one a confirmed flow names.
      await admin.query(
        'UPDATE github_app_flows SET replaces_app_id = NULL WHERE organization_id = $1',
        [fixture.organizationId],
      );
      const remove = () =>
        fixture.database.runTenant(fixture.organizationId, () =>
          fixture.database.client.githubApp.deleteMany({}),
        );
      expect((await remove()).count).toBe(0);
      await expect(
        fixture.database.runTenant(fixture.organizationId, () =>
          fixture.database.client.githubApp.updateMany({ data: { name: 'forged' } }),
        ),
      ).rejects.toThrow();
      await admin.query(
        'UPDATE github_app_flows SET replaces_app_id = $2 WHERE organization_id = $1',
        [fixture.organizationId, appId],
      );
    });

    it('erases the old credentials with the new App stored, and ends its installations', async () => {
      const old = github.app(appId);
      const connected = await connect(query);
      expect(connected.replaced).toMatchObject({ appId, name: old.name });
      expect(JSON.stringify(connected)).not.toMatch(/PRIVATE|whsec|sk_test/);
      const stored = await admin.query<{ app_id: string }>(
        'SELECT app_id FROM github_apps WHERE organization_id = $1',
        [fixture.organizationId],
      );
      expect(stored.rows.map((row) => Number(row.app_id))).toEqual([connected.appId]);
      expect(await rows()).toEqual([
        { id: installationId, selection: 'selected', suspended: false, removed: true },
      ]);
      const [replaced] = await auditLog().findMany({ where: { action: 'github.app_replaced' } });
      expect(replaced).toMatchObject({ actorId: fixture.actors.owner.id, targetId: String(appId) });
      expect(replaced.metadata).toEqual({
        appId,
        slug: old.slug,
        name: old.name,
        ownerLogin: 'acme-corp',
        installations: [installationId],
        replacedByAppId: connected.appId,
      });
      // The old App still exists on GitHub: what it sends is refused from now on.
      const late = github.push(installationId, 501, 'main', NEXT);
      await deliver(late).expect(401);
      await check(installationId).expect(400, /github_installation_unknown/);
      appId = connected.appId;
    });

    it('keeps the applications, says which to connect again, and connects them', async () => {
      const connectAgain = (name: string, actor: 'owner' | 'projectViewer' = 'owner') =>
        fixture.post(
          `${fixture.environment}/applications/${applications[name] ?? ''}/repository/connect`,
          actor,
          {},
        );
      expect(await connections()).toEqual([
        ['billing', false],
        ['site', false],
      ]);
      // Nowhere to connect to yet.
      await connectAgain('billing').expect(400, /github_repository_unavailable/);
      const installed = github.install(appId, [501]);
      await check(installed.id).expect(200);
      await connectAgain('billing', 'projectViewer').expect(404);
      const connected = await connectAgain('billing').expect(200);
      expect(connected.body).toMatchObject({
        repository: { installationId: installed.id, repositoryId: 501, branch: 'main' },
      });
      // The new App was not installed on this one's repository.
      await connectAgain('site').expect(400, /github_repository_unavailable/);
      expect(await connections()).toEqual([
        ['site', false],
        ['billing', true],
      ]);
      const [event] = await auditLog().findMany({
        where: { action: 'application.repository_connected' },
      });
      expect(event.metadata).toMatchObject({
        repository: 'acme-corp/billing',
        repositoryId: 501,
        installationId: installed.id,
        previousInstallationId: installationId,
      });
      // It reads its repository again, through the new App.
      const config = await fixture
        .get(
          `${fixture.environment}/applications/${applications['billing'] ?? ''}/repository-config`,
        )
        .expect(200);
      expect(config.body).toMatchObject({ commitSha: NEXT, applied: true });
      installationId = installed.id;
    });

    it('records nothing the old App sent while it was being replaced', async () => {
      const event = github.choose(installationId, [501, 502]).event;
      const holder = new Client({ connectionString: fixture.databaseUrl });
      await holder.connect();
      let restore: (() => Promise<void>) | undefined;
      try {
        // A replacement under way holds the App's lock: the delivery, its signature checked with
        // the old secret, waits for it.
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1)', [
          githubAppLockKey(fixture.organizationId).toString(),
        ]);
        const delivery = deliver(event).then((response) => response.status);
        for (let tries = 0; tries < 200; tries++) {
          const { rows: waits } = await admin.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          if (Number(waits[0]?.n) > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        restore = await withdraw(holder);
        await holder.query('COMMIT');
        expect(await delivery).toBe(401);
      } finally {
        await holder.end();
        await restore?.();
      }
      expect((await audited(installationId)).map(([action]) => action)).toEqual([
        'github.installation_added',
      ]);
    });

    it('records nothing GitHub answered about an App replaced meanwhile', async () => {
      const before = await rows();
      let restore: (() => Promise<void>) | undefined;
      github.intercept = async () => {
        restore = await withdraw(admin);
        github.intercept = null;
        return undefined;
      };
      github.suspend(installationId);
      await check(installationId).expect(409, /github_app_replaced/);
      await restore?.();
      expect(await rows()).toEqual(before);
      // Asked again for the App in place, it is suspended, and audited so.
      expect((await check(installationId).expect(200)).body).toMatchObject({ suspended: true });
      expect((await audited(installationId)).at(-1)).toEqual([
        'github.installation_suspended',
        'user',
      ]);
    });

    it('connects an organization again whose App was deleted on GitHub', async () => {
      const { name } = github.app(appId);
      github.deleteApp(appId);
      await check(installationId).expect(400, /github_installation_unknown/);
      const issued = await confirm(name, String(appId)).expect(201);
      const { replaced } = await connect(
        await register({
          owner: 'user',
          replacesAppId: appId,
          confirmation: (issued.body as { token: string }).token,
        }),
      );
      expect(replaced).toMatchObject({ appId });
      expect(await connections()).toEqual([
        ['billing', false],
        ['site', false],
      ]);
    });
  });
});
