import { randomUUID } from 'node:crypto';

import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { GithubStandIn, type StandInDelivery } from '../../testing/github-stand-in';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { GITHUB_API, GITHUB_MANIFESTS, GITHUB_PUSHES } from './application/ports';
import type { PushEvent } from './domain/github-webhook';
import { GithubApiClient } from './infrastructure/github-api.client';
import { GithubManifestClient } from './infrastructure/github-manifest.client';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

interface ListedApp {
  appId: number;
  name: string;
  ownerLogin: string;
  installations: { installationId: number; accountLogin: string; suspended: boolean }[];
}

/**
 * ADR 0042 over HTTP, with PostgreSQL, the runtime role, Shipkeep's own GitHub clients and a
 * stand-in that answers them as GitHub documents: an organization with an App on each of two GitHub
 * accounts.
 */
describe('several GitHub Apps in an organization', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const github = new GithubStandIn();
  const pushes: PushEvent[] = [];
  const app = () => `${fixture.root}/github-app`;

  type Manager = 'owner' | 'admin';
  /** The manifest flow up to GitHub, on the GitHub account `login`: what it answers with. */
  const register = async (login: string, body: object = {}, actor: Manager = 'owner') => {
    const creation = await fixture
      .post(`${app()}/manifests`, actor, { owner: 'user', ...body })
      .expect(201);
    const { url, manifest } = creation.body as { url: string; manifest: string };
    const state = new URL(url).searchParams.get('state') ?? '';
    return new URL(github.register(manifest, state, login)).searchParams;
  };
  const complete = (query: URLSearchParams, actor: Manager = 'owner') =>
    fixture.post(app(), actor, { code: query.get('code'), state: query.get('state') });
  const connect = async (login: string, body: object = {}) =>
    (await complete(await register(login, body)).expect(201)).body as {
      appId: number;
      replaced: { appId: number } | null;
    };
  const check = (installationId: number) =>
    fixture.post(`${app()}/installations`, 'owner', { installationId });
  const install = async (appId: number, repositories: 'all' | number[], login: string) => {
    const { id, event } = github.install(appId, repositories, { login, type: 'User' });
    await deliver(event).expect(204);
    return id;
  };
  const deliver = (event: StandInDelivery) =>
    fixture
      .http()
      .post(`/api/v1/webhooks/github/${fixture.organizationId}`)
      .set(event.headers)
      .send(event.body);
  const shown = async () =>
    (await fixture.get(app(), 'member').expect(200)).body as {
      app: ListedApp | null;
      apps: ListedApp[];
    };
  const listing = async () =>
    (await fixture.get(`${app()}/repositories`).expect(200)).body as {
      repositories: { fullName: string; installationId: number }[];
      unreachable: number[];
    };
  const confirm = async (action: string, target: number, name: string) =>
    (
      (
        await fixture
          .post(`${fixture.root}/confirmations`, 'owner', { action, target: String(target), name })
          .expect(201)
      ).body as { token: string }
    ).token;
  const removed = async (installationId: number) =>
    (
      await admin.query<{ app_id: string | null; removed: boolean }>(
        `SELECT app_id, deleted_at IS NOT NULL AS removed FROM github_installations
         WHERE organization_id = $1 AND installation_id = $2`,
        [fixture.organizationId, installationId],
      )
    ).rows.at(0);

  /** The team's App and the invited person's, each with its installation. */
  const team = { appId: 0, installation: 0 };
  const invited = { appId: 0, installation: 0 };

  beforeAll(async () => {
    for (const [id, fullName] of [
      [501, 'acme-corp/billing'],
      [502, 'acme-corp/site'],
      [601, 'marcos/portfolio'],
    ] as const)
      github.repositories.set(id, {
        id,
        fullName,
        branches: { main: HEAD },
        files: {
          'shipkeep.yml': `version: 1\nname: ${fullName.split('/')[1] ?? ''}\nbuild: { type: image, image: "ghcr.io/acme/web@sha256:${'c'.repeat(64)}" }\nrun:\n  port: 3000\n`,
        },
      });
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: new GithubManifestClient(github.fetch) },
      { token: GITHUB_API, value: new GithubApiClient(github.fetch) },
      {
        token: GITHUB_PUSHES,
        value: {
          enqueue: (push: PushEvent) => {
            pushes.push(push);
            return Promise.resolve();
          },
        },
      },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('connects a second GitHub account beside the first', async () => {
    expect(await shown()).toEqual({ app: null, apps: [] });
    team.appId = (await connect('acme-corp')).appId;
    team.installation = await install(team.appId, [501, 502], 'acme-corp');
    const second = await connect('marcos');
    // Nothing was replaced: the first App stays as it was.
    expect(second.replaced).toBeNull();
    invited.appId = second.appId;
    invited.installation = await install(invited.appId, [601], 'marcos');

    const { app: first, apps } = await shown();
    expect(first?.appId).toBe(team.appId);
    expect(
      apps.map(({ appId, ownerLogin, installations }) => [appId, ownerLogin, installations]),
    ).toEqual([
      [
        team.appId,
        'acme-corp',
        [
          {
            installationId: team.installation,
            accountLogin: 'acme-corp',
            accountType: 'User',
            repositorySelection: 'selected',
            suspended: false,
          },
        ],
      ],
      [
        invited.appId,
        'marcos',
        [
          {
            installationId: invited.installation,
            accountLogin: 'marcos',
            accountType: 'User',
            repositorySelection: 'selected',
            suspended: false,
          },
        ],
      ],
    ]);
    expect(JSON.stringify(apps)).not.toMatch(/PRIVATE KEY|whsec|sk_test/);
  });

  it('lets two owners connect their accounts at the same time', async () => {
    await admin.query('UPDATE memberships SET org_role = $1 WHERE id = $2', [
      'owner',
      fixture.actors.admin.membershipId,
    ]);
    try {
      const mine = await register('someone');
      const theirs = await register('someone-else', {}, 'admin');
      // Each completes their own flow only.
      await complete(theirs, 'owner').expect(400, /github_app_flow_invalid/);
      const connected = [
        (await complete(mine).expect(201)).body as { appId: number },
        (await complete(theirs, 'admin').expect(201)).body as { appId: number },
      ];
      for (const { appId } of connected) {
        const { name } = github.app(appId);
        await fixture
          .post(`${app()}/${String(appId)}/remove`, 'owner', {
            confirmation: await confirm('github_app.remove', appId, name),
          })
          .expect(204);
      }
    } finally {
      await admin.query('UPDATE memberships SET org_role = $1 WHERE id = $2', [
        'admin',
        fixture.actors.admin.membershipId,
      ]);
    }
    expect((await shown()).apps.map(({ appId }) => appId)).toEqual([team.appId, invited.appId]);
  });

  it('lists the repositories of both, each read as its own App', async () => {
    expect(
      (await listing()).repositories.map(({ fullName, installationId }) => [
        fullName,
        installationId,
      ]),
    ).toEqual([
      ['acme-corp/billing', team.installation],
      ['acme-corp/site', team.installation],
      ['marcos/portfolio', invited.installation],
    ]);
  });

  it('deploys from a repository of each, through its App', async () => {
    for (const [installationId, repositoryId, name] of [
      [team.installation, 501, 'billing'],
      [invited.installation, 601, 'portfolio'],
    ] as const) {
      const created = await fixture
        .post(`${fixture.environment}/applications/github`, 'owner', {
          installationId,
          repositoryId,
          branch: 'main',
        })
        .expect(201);
      expect(created.body).toMatchObject({ name, repository: { installationId, repositoryId } });
    }
    // An installation reaches its App's repositories only.
    await fixture
      .post(`${fixture.environment}/applications/github`, 'owner', {
        installationId: invited.installation,
        repositoryId: 502,
        branch: 'main',
      })
      .expect(400, /github_repository_unavailable/);
  });

  it('takes the deliveries of each App, for its own installations alone', async () => {
    await deliver(github.push(team.installation, 501, 'main', NEXT)).expect(204);
    await deliver(github.push(invited.installation, 601, 'main', NEXT)).expect(204);
    expect(
      pushes.map(({ installationId, repositoryId }) => [installationId, repositoryId]),
    ).toEqual([
      [team.installation, 501],
      [invited.installation, 601],
    ]);
    pushes.length = 0;

    // The invited person's App knows its own secret: what it signs says nothing of the team's.
    const signed = (event: string, payload: object) =>
      github.sign(github.app(invited.appId), event, payload);
    await deliver(
      signed('push', {
        ref: 'refs/heads/main',
        after: NEXT,
        deleted: false,
        repository: { id: 502 },
        installation: { id: team.installation },
        sender: { login: 'mallory' },
      }),
    ).expect(204);
    expect(pushes).toEqual([]);
    const later = new Date(Date.now() + 60_000).toISOString();
    for (const [event, action] of [
      ['installation', 'deleted'],
      ['installation', 'suspend'],
      ['installation_repositories', 'removed'],
    ] as const)
      await deliver(
        signed(event, {
          action,
          installation: {
            id: team.installation,
            app_id: invited.appId,
            repository_selection: 'all',
            updated_at: later,
            account: { login: 'mallory', type: 'User' },
          },
          sender: { login: 'mallory' },
        }),
      ).expect(204);
    expect((await shown()).apps[0]?.installations).toEqual([
      expect.objectContaining({
        installationId: team.installation,
        accountLogin: 'acme-corp',
        repositorySelection: 'selected',
        suspended: false,
      }),
    ]);
    // Neither App's secret: refused as before, and so is one App's signature on another body.
    const own = signed('ping', { hook: { app_id: invited.appId } });
    await deliver(own).expect(204);
    await deliver({ ...own, body: `${own.body} ` }).expect(401);
    await deliver(signed('ping', { hook: { app_id: team.appId } })).expect(401);
    await deliver(
      github.sign(
        { ...github.app(invited.appId), webhookSecret: 'whsec_test_fake_other' },
        'ping',
        {
          hook: { app_id: invited.appId },
        },
      ),
    ).expect(401);
  });

  it('asks GitHub as each App which one an installation belongs to', async () => {
    // A second installation of the first App, whose event is late; and one of a stranger's App.
    const late = github.install(team.appId, [502], { login: 'acme-corp', type: 'Organization' });
    await check(late.id).expect(200);
    expect(await removed(late.id)).toEqual({ app_id: String(team.appId), removed: false });
    // Known now: only its App is asked.
    github.requests.length = 0;
    await check(late.id).expect(200);
    expect(github.requests).toEqual([`GET /app/installations/${String(late.id)}`]);
    github.register(
      JSON.stringify({
        name: 'Someone else',
        redirect_url: 'https://elsewhere.example.com/app',
        hook_attributes: { url: 'https://elsewhere.example.com/hook' },
        default_permissions: { contents: 'write' },
      }),
      's'.repeat(43),
      'mallory',
    );
    const theirs = github.install(github.app().id, 'all', { login: 'mallory', type: 'User' });
    await check(theirs.id).expect(400, /github_installation_unknown/);
    // A repository reached through two installations is listed once.
    expect((await listing()).repositories.map(({ fullName }) => fullName)).toEqual([
      'acme-corp/billing',
      'acme-corp/site',
      'marcos/portfolio',
    ]);
  });

  describe('an installation another App claimed first', () => {
    /** What the invited person's App signs about an installation that is not its own. */
    const claim = (id: number, action: string) =>
      github.sign(github.app(invited.appId), 'installation', {
        action,
        installation: {
          id,
          app_id: invited.appId,
          repository_selection: 'all',
          updated_at: new Date().toISOString(),
          account: { login: 'mallory', type: 'User' },
        },
        sender: { login: 'mallory' },
      });
    const asked = (id: number) => `GET /app/installations/${String(id)}`;
    const recorded = async (id: number) =>
      (
        await admin.query<{ app_id: string; account_login: string; removed: boolean }>(
          `SELECT app_id, account_login, deleted_at IS NOT NULL AS removed
           FROM github_installations WHERE organization_id = $1 AND installation_id = $2`,
          [fixture.organizationId, id],
        )
      ).rows.at(0);
    const audited = async (id: number) =>
      (
        await auditLog().findMany({
          where: { targetType: 'github_installation', targetId: String(id) },
          orderBy: { createdAt: 'asc' },
        })
      ).map(({ action, actorKind }) => [action, actorKind]);
    /** Installed on the team's App, but the other one speaks of it first. */
    const claimed = async (action: string) => {
      const installed = github.install(team.appId, [502], {
        login: 'acme-corp',
        type: 'Organization',
      });
      await deliver(claim(installed.id, action)).expect(204);
      expect(await recorded(installed.id)).toEqual({
        app_id: String(invited.appId),
        account_login: 'mallory',
        removed: action === 'deleted',
      });
      github.requests.length = 0;
      return installed;
    };
    const theTeams = () => ({
      app_id: String(team.appId),
      account_login: 'acme-corp',
      removed: false,
    });

    for (const action of ['created', 'deleted'])
      it(`is its own App's once that one delivers, GitHub asked: ${action}`, async () => {
        const { id, event } = await claimed(action);
        await deliver(event).expect(204);
        expect(await recorded(id)).toEqual(theTeams());
        expect(github.requests).toEqual([asked(id)]);
        expect((await audited(id)).at(-1)).toEqual(['github.installation_added', 'system']);

        // The other App speaks again: GitHub knows no such installation of it, so nothing changes.
        await deliver(claim(id, 'deleted')).expect(204);
        expect(await recorded(id)).toEqual(theTeams());
        // Its own App's next change is applied as any other, and GitHub is not asked.
        github.requests.length = 0;
        await deliver(github.choose(id, [501, 502]).event).expect(204);
        expect(github.requests).toEqual([]);
        expect((await audited(id)).at(-1)?.[0]).toBe('github.installation_repositories_changed');
      });

    it('is its own App’s from a push, which deploys', async () => {
      const { id } = await claimed('deleted');
      pushes.length = 0;
      await deliver(github.push(id, 502, 'main', NEXT)).expect(204);
      expect(await recorded(id)).toEqual(theTeams());
      expect(pushes.map(({ installationId }) => installationId)).toEqual([id]);
      pushes.length = 0;
    });

    it('is its own App’s once an owner comes back from GitHub', async () => {
      const { id } = await claimed('created');
      const answered = await check(id).expect(200);
      expect(answered.body).toMatchObject({ accountLogin: 'acme-corp' });
      expect(await recorded(id)).toEqual(theTeams());
      // The App it was recorded for is asked first, then the others.
      expect(github.requests).toEqual([asked(id), asked(id)]);
      expect((await audited(id)).at(-1)).toEqual(['github.installation_added', 'user']);
    });

    it('waits for GitHub: a delivery it could not check is processed when it comes again', async () => {
      const { id, event } = await claimed('deleted');
      github.intercept = () => new Response('{}', { status: 502 });
      await deliver(event).expect(503);
      github.intercept = null;
      expect((await recorded(id))?.removed).toBe(true);
      await deliver(event).expect(204);
      expect(await recorded(id)).toEqual(theTeams());
    });
  });

  it('still lists the others when GitHub no longer knows one App, or its key cannot be read', async () => {
    github.intercept = (method, path) =>
      method === 'POST' && path.startsWith(`/app/installations/${String(invited.installation)}/`)
        ? new Response('{"message":"Integration not found"}', { status: 404 })
        : undefined;
    await install(team.appId, [502], 'acme-labs');
    const partial = await listing();
    github.intercept = null;
    expect(partial.unreachable).toEqual([invited.installation]);
    expect(partial.repositories.map(({ fullName }) => fullName)).toContain('acme-corp/billing');

    const { rows } = await admin.query<{ private_key_enc: Buffer }>(
      'SELECT private_key_enc FROM github_apps WHERE app_id = $1',
      [invited.appId],
    );
    await admin.query('UPDATE github_apps SET private_key_enc = $2 WHERE app_id = $1', [
      invited.appId,
      Buffer.alloc(64, 1),
    ]);
    // Installed once more: another listing, not the one reused for a minute.
    await install(team.appId, [502], 'acme-tools');
    expect((await listing()).unreachable).toEqual([invited.installation]);
    // The installation is known: its own App's answer is given, not a guess from the others.
    await check(invited.installation).expect(409, /github_app_unreadable/);
    await admin.query('UPDATE github_apps SET private_key_enc = $2 WHERE app_id = $1', [
      invited.appId,
      rows[0]?.private_key_enc,
    ]);
    await check(invited.installation).expect(200);
  });

  describe('replacing one', () => {
    it('names the App it replaces, beside the confirmation given for that App', async () => {
      const { name } = github.app(invited.appId);
      const confirmation = await confirm('github_app.replace', invited.appId, name);
      const start = (body: object) =>
        fixture.post(`${app()}/manifests`, 'owner', { owner: 'user', ...body });
      await start({ confirmation }).expect(400);
      await start({ replacesAppId: invited.appId }).expect(400);
      for (const replacesAppId of [team.appId, 1])
        await start({ confirmation, replacesAppId }).expect(400, /confirmation_rejected/);
      for (const replacesAppId of [0, -1, 1.5, '7', null])
        await start({ confirmation, replacesAppId }).expect(400);

      const before = invited.installation;
      const connected = await connect('marcos', { confirmation, replacesAppId: invited.appId });
      expect(connected.replaced).toMatchObject({ appId: invited.appId });
      expect(await removed(before)).toEqual({ app_id: null, removed: true });
      // The other App, its installations and its applications are as they were.
      const { apps } = await shown();
      expect(apps.map(({ appId }) => appId)).toEqual([team.appId, connected.appId]);
      expect(apps[0]?.installations.map(({ installationId }) => installationId)).toContain(
        team.installation,
      );
      const connections = await fixture.get(`${app()}/applications`).expect(200);
      expect(
        (
          connections.body as {
            items: { name: string; connected: boolean; installationId: number }[];
          }
        ).items.map((item) => [item.name, item.connected, item.installationId]),
      ).toEqual([
        ['portfolio', false, before],
        ['billing', true, team.installation],
      ]);
      await deliver(github.push(before, 601, 'main', HEAD)).expect(401);
      invited.appId = connected.appId;
      invited.installation = await install(connected.appId, [601], 'marcos');
    });
  });

  describe('removing one', () => {
    const remove = (appId: number | string, confirmation: string, actor: Manager = 'owner') =>
      fixture.post(`${app()}/${String(appId)}/remove`, actor, { confirmation });

    it('needs its name typed by an owner, for this App', async () => {
      const { name } = github.app(invited.appId);
      const ask = (actor: Manager, target: number, typed: string) =>
        fixture.post(`${fixture.root}/confirmations`, actor, {
          action: 'github_app.remove',
          target: String(target),
          name: typed,
        });
      await ask('admin', invited.appId, name).expect(404);
      await ask('owner', invited.appId, 'Another name').expect(400, /confirmation_name_mismatch/);
      await ask('owner', 1, name).expect(404);
      const replace = await confirm('github_app.replace', invited.appId, name);
      const confirmation = await confirm('github_app.remove', invited.appId, name);
      await remove(invited.appId, 'x.y.z').expect(400, /confirmation_rejected/);
      await remove(invited.appId, replace).expect(400, /confirmation_rejected/);
      await remove(team.appId, confirmation).expect(400, /confirmation_rejected/);
      await remove(1, confirmation).expect(404);
      await remove('1%2F..%2F2', confirmation).expect(400);
      await remove(invited.appId, confirmation, 'admin').expect(404);

      // The runtime role deletes no App on its own: a token issued and not spent allows nothing.
      const deleted = await fixture.database.runTenant(fixture.organizationId, () =>
        fixture.database.client.githubApp.deleteMany({}),
      );
      expect(deleted.count).toBe(0);
    });

    it('erases its credentials, ends its installations and leaves the other App', async () => {
      const { name, slug } = github.app(invited.appId);
      const confirmation = await confirm('github_app.remove', invited.appId, name);
      await remove(invited.appId, confirmation).expect(204);
      await remove(invited.appId, confirmation).expect(404);
      expect((await shown()).apps.map(({ appId }) => appId)).toEqual([team.appId]);
      expect(await removed(invited.installation)).toEqual({ app_id: null, removed: true });
      const [event] = await auditLog().findMany({
        where: { action: 'github.app_removed', targetId: String(invited.appId) },
      });
      expect(event).toMatchObject({ actorId: fixture.actors.owner.id });
      expect(event.metadata).toEqual({
        appId: invited.appId,
        slug,
        name,
        ownerLogin: 'marcos',
        installations: [invited.installation],
        confirmationId: expect.any(String) as string,
      });
      // It still exists on GitHub: what it sends is refused, and it opens nothing here.
      await deliver(github.push(invited.installation, 601, 'main', NEXT)).expect(401);
      await check(invited.installation).expect(400, /github_installation_unknown/);
      await deliver(github.push(team.installation, 501, 'main', HEAD)).expect(204);
      expect((await listing()).repositories.map(({ fullName }) => fullName)).not.toContain(
        'marcos/portfolio',
      );
    });

    it('lets the runtime role delete no other App once one was removed', async () => {
      const deleted = await fixture.database.runTenant(fixture.organizationId, () =>
        fixture.database.client.githubApp.deleteMany({}),
      );
      expect(deleted.count).toBe(0);
    });
  });

  it('stops at ten Apps, also for a flow started before the tenth', async () => {
    const waiting = await register('eleventh');
    await admin.query(
      `INSERT INTO github_apps (organization_id, app_id, slug, name, owner_login, client_id,
         private_key_enc, webhook_secret_enc, client_secret_enc, created_at)
       SELECT organization_id, 5000 + n, 'shipkeep-' || n, 'Shipkeep ' || n, owner_login, client_id,
         private_key_enc, webhook_secret_enc, client_secret_enc, now()
       FROM github_apps, generate_series(1, 9) AS n WHERE app_id = $1`,
      [team.appId],
    );
    await fixture
      .post(`${app()}/manifests`, 'owner', { owner: 'user' })
      .expect(409, /github_app_limit/);
    // GitHub made it already: the answer says which one to delete there.
    const late = await complete(waiting).expect(409);
    expect(late.body).toMatchObject({ code: 'github_app_not_connected' });
    expect(JSON.stringify(late.body)).toContain(`https://github.com/apps/${github.app().slug}`);
    expect((await shown()).apps).toHaveLength(10);
    // Their secrets, copied, are bound to another App: they sign nothing, and hide no other.
    await deliver(github.push(team.installation, 501, 'main', NEXT)).expect(204);
    // Replacing one of ten is still possible.
    const { name } = github.app(team.appId);
    await fixture
      .post(`${app()}/manifests`, 'owner', {
        owner: 'user',
        replacesAppId: team.appId,
        confirmation: await confirm('github_app.replace', team.appId, name),
      })
      .expect(201);
    const elsewhere = await fixture
      .get(`/api/v1/organizations/${fixture.foreignId}/github-app`, 'owner')
      .expect(200);
    expect(elsewhere.body).toEqual({ app: null, apps: [] });
    await fixture
      .post(
        `/api/v1/organizations/${fixture.foreignId}/github-app/${String(team.appId)}/remove`,
        'owner',
        {
          confirmation: randomUUID(),
        },
      )
      .expect(404);
  });
});
