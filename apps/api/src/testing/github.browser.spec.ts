import type { Page } from 'playwright';

import { GITHUB_API, GITHUB_MANIFESTS } from '../modules/git/application/ports';
import { GithubApiClient } from '../modules/git/infrastructure/github-api.client';
import { GithubManifestClient } from '../modules/git/infrastructure/github-manifest.client';
import { LOGS_STORE, type LogsStore } from '../modules/observability/application/ports';

import { browserApp } from './browser-app';
import { accessible, createAccount, fillPrivate, FIXTURE_PASSWORD } from './browser-identity';
import { enrollTestNode } from './enroll-test-node';
import { GithubStandIn, type StandInDelivery } from './github-stand-in';

const API = '/api/v1/organizations';
const HEAD = 'a'.repeat(40);
/** The repository's shipkeep.yml, comments included (#214). */
const CONFIG =
  '# Billing, built from its Dockerfile.\nversion: 1\nname: billing\nbuild:\n  type: dockerfile\nrun:\n  port: 3000 # the API\n';
/** What rootless BuildKit writes for a small Node service, as the agent sends it (ADR 0032). */
const BUILD_OUTPUT = [
  '#0 building with "default" instance using rootless buildkitd',
  `#1 [internal] load git source https://github.com/acme-corp/billing.git#${HEAD}`,
  `#1 0.412 ${HEAD}\trefs/heads/main`,
  '#1 DONE 1.1s',
  '#2 [internal] load metadata for docker.io/library/node:22-alpine',
  '#2 DONE 0.9s',
  '#3 [deps 1/3] FROM docker.io/library/node:22-alpine',
  '#3 CACHED',
  '#4 [deps 2/3] COPY package.json package-lock.json ./',
  '#4 DONE 0.1s',
  '#5 [deps 3/3] RUN npm ci --omit=dev',
  '#5 4.211 added 214 packages, and audited 215 packages in 4s',
  '#5 DONE 4.6s',
  '#6 [build 1/2] COPY . .',
  '#6 DONE 0.2s',
  '#7 [build 2/2] RUN npm run build',
  '#7 0.512 > billing@1.4.0 build',
  '#7 0.513 > tsc -p tsconfig.build.json',
  '#7 DONE 9.8s',
  '#8 exporting to image',
  '#8 exporting layers 1.2s done',
];

async function created(page: Page, button: string, path: string): Promise<string> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === path && candidate.request().method() === 'POST',
    ),
    page.getByRole('button', { name: button, exact: true }).click(),
  ]);
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id?: string; organization?: { id: string } };
  const id = body.organization?.id ?? body.id;
  if (!id) throw new Error('The created resource has no id.');
  return id;
}

/**
 * Issue #213 in Chromium, with a stand-in for GitHub behind the API and in front of the browser,
 * which sends the browser where the App's manifest says, as GitHub does (#844): an owner creates the
 * organization's GitHub App through the manifest flow (the CSP lets the form go to github.com and
 * nowhere else), installs it, and creates an application from a repository it reaches. They then
 * replace the App, and connect the application again.
 */
describe('GitHub in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  const problems: string[] = [];
  let owner: Page;
  let application = '';
  let integrations = '';
  /** The build lines the log store answers, stamped from its first build read. */
  let builtFrom: number | undefined;
  const logs: LogsStore = {
    write: () => Promise.resolve(),
    query: (logsql) => {
      if (!logsql.includes('stream="build"')) return Promise.resolve([]);
      // Stamped just before the first read: after the deployment was queued, as a build would be.
      builtFrom ??= Date.now() - 1_000;
      const base = builtFrom;
      return Promise.resolve(
        BUILD_OUTPUT.map((line, index) => ({
          _time: new Date(base + index * 40).toISOString(),
          _msg: line,
          stream: 'build',
          instance: 'build',
        })),
      );
    },
  };
  /** What GitHub received from the configuration editor (#214). */
  const written: { branch: string; text: string }[] = [];
  const pulls: { head: string; base: string; title: string }[] = [];
  const standIn = new GithubStandIn();
  standIn.repositories.set(501, {
    id: 501,
    fullName: 'acme-corp/billing',
    branches: { main: HEAD },
    files: { 'shipkeep.yml': CONFIG },
  });
  /** Reads go to the stand-in; the writes of the configuration editor are kept here. */
  class Github extends GithubApiClient {
    override createBranch(): Promise<boolean> {
      return Promise.resolve(true);
    }
    // A new branch holds no earlier attempt of the change, and has no pull request open yet.
    override commitMessage(): Promise<undefined> {
      return Promise.resolve(undefined);
    }
    override openPullRequestFrom(): Promise<undefined> {
      return Promise.resolve(undefined);
    }
    override writeFile(
      ...[, , change]: Parameters<GithubApiClient['writeFile']>
    ): Promise<{ commitSha: string; url: string }> {
      written.push({ branch: change.branch, text: change.text });
      return Promise.resolve({
        commitSha: 'c'.repeat(40),
        url: `https://github.com/acme-corp/billing/commit/${'c'.repeat(40)}`,
      });
    }
    override openPullRequest(
      ...[, , request]: Parameters<GithubApiClient['openPullRequest']>
    ): Promise<{ number: number; url: string }> {
      pulls.push({ head: request.head, base: request.base, title: request.title });
      return Promise.resolve({ number: 12, url: 'https://github.com/acme-corp/billing/pull/12' });
    }
  }
  /** What github.com does when the browser goes there: each visit, and where it sends it back. */
  const visits: string[] = [];
  /** Who is signed in on GitHub, and the repositories they choose there. */
  let account: { login: string; type: 'User' | 'Organization'; repositories: number[] } = {
    login: 'acme-corp',
    type: 'Organization',
    repositories: [501],
  };
  let installed: { id: number; event: StandInDelivery } | undefined;
  /**
   * Answers for github.com until it is told to stop. Only while a journey goes there: a page of ours
   * that loads while requests are intercepted may come without its style (#748).
   */
  const githubCom = async (page: Page): Promise<() => Promise<void>> => {
    const pages = 'https://github.com/**';
    await page.route(pages, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      visits.push(`${request.method()} ${url.pathname}`);
      let location: string;
      if (request.method() === 'POST') {
        const manifest = new URLSearchParams(request.postData() ?? '').get('manifest') ?? '';
        location = standIn.register(manifest, url.searchParams.get('state') ?? '', account.login);
      } else {
        // The owner chooses the repository and confirms, on GitHub's own page.
        const { repositories, ...on } = account;
        const installation = standIn.install(standIn.app().id, repositories, on);
        installed = installation;
        ({ location } = installation);
      }
      await route.fulfill({ status: 302, headers: { location } });
    });
    return () => page.unroute(pages);
  };

  beforeAll(async () => {
    fixture = await browserApp([
      { token: GITHUB_MANIFESTS, value: new GithubManifestClient(standIn.fetch) },
      { token: GITHUB_API, value: new Github(standIn.fetch) },
      { token: LOGS_STORE, value: logs },
    ]);
    close = fixture.close;
  });
  afterAll(async () => {
    await close?.();
  });

  it('creates the App through GitHub, then an application from a repository it reaches', async () => {
    owner = await (await fixture.newContext()).newPage();
    owner.on('pageerror', (error) => problems.push(error.name));
    owner.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    await createAccount(owner, fixture.messages, 'github-owner@example.com');
    await owner.goto('/orgs/new');
    await owner.locator('#organization-name').fill('Acme');
    await owner.locator('#organization-slug').fill('acme');
    await fillPrivate(owner.locator('#organization-password'), FIXTURE_PASSWORD);
    const organizationId = await created(owner, 'Create organization', API);
    await owner.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();

    integrations = `/orgs/${organizationId}/integrations`;
    // Left while it still reads, the page before takes the connections the next one was to use.
    await owner.waitForLoadState('networkidle');
    await owner.goto(integrations);
    const create = owner.getByRole('button', { name: 'Create the GitHub App', exact: true });
    await create.waitFor();
    const left = await githubCom(owner);
    await create.click();
    await owner.waitForURL(`**${integrations}?app=*`);
    expect(new URL(owner.url()).searchParams.get('app')).toBe(String(standIn.app().id));
    expect(visits).toEqual(['POST /settings/apps/new']);
    expect(standIn.app().name).toMatch(/^Shipkeep acme /);
    // It opens on the account just connected, which has one step left.
    const connected = owner.getByRole('group', { name: 'acme-corp', exact: true });
    await connected.getByText('Not installed yet', { exact: true }).waitFor();
    await connected.getByText('One step is left', { exact: false }).waitFor();
    await accessible(owner);

    // The owner installs the App. GitHub sends them back without a code (#844), and its event is
    // late: the page says what GitHub answers, and the repository is there.
    await owner.getByRole('link', { name: 'Install on repositories', exact: true }).click();
    await owner.waitForURL(`**${integrations}/github?installation_id=*&setup_action=install`);
    await owner.getByText('Installed on acme-corp', { exact: true }).waitFor();
    await owner.getByText('acme-corp/billing', { exact: true }).waitFor();
    await accessible(owner);
    await owner.getByRole('link', { name: 'Back to the integrations', exact: true }).click();
    await owner.getByText('acme-corp/billing', { exact: true }).waitFor();
    const delivered = await owner
      .context()
      .request.post(`/api/v1/webhooks/github/${organizationId}`, {
        headers: { ...installed?.event.headers },
        data: installed?.event.body ?? '',
      });
    expect(delivered.status()).toBe(204);

    await left();

    // The page a member of a GitHub organization comes back to once they asked its owners.
    await owner.goto(`${integrations}/github?setup_action=request`);
    await owner.getByText('Your request went to the owners', { exact: false }).waitFor();
    await accessible(owner);

    // An application whose configuration is that repository's shipkeep.yml.
    await owner.goto(`/orgs/${organizationId}/projects`);
    await owner.getByRole('link', { name: 'New project', exact: true }).click();
    await owner.locator('#project-name').fill('Billing');
    await owner.locator('#project-slug').fill('billing');
    const projectId = await created(owner, 'Create project', `${API}/${organizationId}/projects`);
    await owner.getByRole('link', { name: 'New environment', exact: true }).click();
    await owner.locator('#environment-name').fill('production');
    const environmentId = await created(
      owner,
      'Create environment',
      `${API}/${organizationId}/projects/${projectId}/environments`,
    );
    // A server to build on, first: the deployment that follows the creation places its replica
    // there, then builds.
    const session = (await (await owner.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      {
        facts: {
          hostname: 'builder-browser.example.com',
          cpu_count: 2,
          memory_bytes: 4 * 2 ** 30,
          architecture: 'amd64',
        },
        heartbeatAt: new Date(),
      },
    );
    // The New resource page opens the form of a GitHub repository alone.
    await owner.goto(
      `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}?create=github`,
    );
    await owner.locator('#github-repository').waitFor();
    expect(await owner.locator('#github-branch').inputValue()).toBe('main');
    const form = owner.locator('section[aria-labelledby="github-create-title"]');
    const [response] = await Promise.all([
      owner.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname.endsWith('/applications/github') &&
          candidate.request().method() === 'POST',
      ),
      form.getByRole('button', { name: 'Create and deploy', exact: true }).click(),
    ]);
    expect(response.status()).toBe(201);
    const applicationId = ((await response.json()) as { id: string }).id;
    application = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/applications/${applicationId}`;
    // Deployed at once: that deployment's page opens, on its build.
    await owner.getByRole('heading', { name: 'Deployment #1', exact: true, level: 1 }).waitFor();
    expect(new URL(owner.url()).pathname).toMatch(
      new RegExp(`^${application}/deployments/[0-9a-f-]{36}$`),
    );
    expect(problems).toEqual([]);
  });

  it('shows the build output of a deployment as it runs, under the production CSP (#265)', async () => {
    // The page the creation opened: the deployment it started, building.
    expect(new URL(owner.url()).pathname).toMatch(new RegExp(`^${application}/deployments/`));
    await owner.getByRole('heading', { name: 'Build output', exact: true, level: 2 }).waitFor();
    const output = owner.getByRole('log', { name: 'Build output' });
    await output.getByText('#7 DONE 9.8s').waitFor();
    expect(await output.innerText()).toContain('#5 [deps 3/3] RUN npm ci --omit=dev');
    // Read again while it runs, each line still shown once.
    await owner.waitForResponse((candidate) =>
      new URL(candidate.url()).pathname.endsWith('/build-output'),
    );
    expect(await output.getByText('#7 DONE 9.8s').count()).toBe(1);
    await accessible(owner);
    expect(problems).toEqual([]);
  });
  // #214's acceptance: editing replicas in the interface opens a pull request with the exact YAML
  // change, under the production CSP.
  it('opens a pull request with the exact change of replicas made in the editor (#214)', async () => {
    await owner.goto(`${application}?tab=config&section=yml`);
    const editor = owner.locator('#configuration-draft');
    await editor.waitFor();
    expect(await editor.inputValue()).toBe(CONFIG);
    await owner.getByText('The application runs this file, at commit aaaaaaa.').waitFor();
    await editor.fill(`${CONFIG}scale:\n  replicas: 3\n`);
    await owner.getByRole('button', { name: 'Review changes', exact: true }).click();
    const changes = owner.locator('pre[aria-label="Changes to write"]');
    await changes.getByText('+   replicas: 3').waitFor();
    await accessible(owner);
    const [response] = await Promise.all([
      owner.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname.endsWith('/repository-config/changes') &&
          candidate.request().method() === 'POST',
      ),
      owner.getByRole('button', { name: 'Open a pull request', exact: true }).click(),
    ]);
    expect(response.status()).toBe(201);
    await owner
      .getByText(
        'Pull request #12 opened. Merging it into main deploys the change, unless the environment is protected.',
      )
      .waitFor();
    // Only the lines added: the comments and the rest of the file are as the repository has them.
    expect(written).toEqual([
      {
        branch: expect.stringMatching(/^shipkeep\/config-[0-9a-f]{16}$/) as string,
        text: `${CONFIG}scale:\n  replicas: 3\n`,
      },
    ]);
    expect(pulls).toEqual([
      { head: written[0]?.branch, base: 'main', title: 'Change the configuration of billing' },
    ]);
    expect(
      await owner.getByRole('link', { name: 'Open on GitHub', exact: true }).getAttribute('href'),
    ).toBe('https://github.com/acme-corp/billing/pull/12');
    // The change is in the pull request: the editor holds the branch's file again.
    await expect.poll(() => editor.inputValue()).toBe(CONFIG);
    await accessible(owner);
    expect(problems).toEqual([]);
  });

  it('replaces the App with its name typed, then connects the application again (#844)', async () => {
    const old = standIn.app();
    await owner.goto(integrations);
    await owner.getByRole('button', { name: 'Replace', exact: true }).click();
    const left = await githubCom(owner);
    await owner.getByText('connect them again here: billing', { exact: false }).waitFor();
    await accessible(owner);
    await owner.locator('#confirm-name').fill(old.name);
    await owner.getByRole('button', { name: 'Replace it on GitHub', exact: true }).click();
    await owner.getByText('Shipkeep now uses', { exact: false }).waitFor();
    await owner.getByText(`Shipkeep now uses ${standIn.app().name}`, { exact: true }).waitFor();
    expect(standIn.app().id).not.toBe(old.id);
    // The code and the state left the address bar.
    await owner.waitForURL(`**${integrations}/github`);
    expect(
      await owner
        .getByRole('link', { name: 'Open the old App on GitHub', exact: true })
        .getAttribute('href'),
    ).toBe(`https://github.com/apps/${old.slug}`);
    await accessible(owner);

    await owner
      .getByRole('link', { name: 'Install the new App on repositories', exact: true })
      .click();
    await owner.getByText('Applications to connect again', { exact: true }).waitFor();
    await left();
    await owner.getByRole('button', { name: 'Connect billing again', exact: true }).click();
    await owner.getByText('Connected again', { exact: true }).waitFor();
    await accessible(owner);
    // It reads its repository again.
    await owner.goto(`${application}?tab=config&section=yml`);
    await owner.getByText('The application runs this file, at commit aaaaaaa.').waitFor();
    expect(problems).toEqual([]);
  });

  // ADR 0042: a colleague's repositories are on their own GitHub account.
  it('connects a second GitHub account beside the first, then removes it with its name typed', async () => {
    standIn.repositories.set(601, {
      id: 601,
      fullName: 'octocat/blog',
      branches: { main: HEAD },
      files: {},
    });
    account = { login: 'octocat', type: 'User', repositories: [601] };
    await owner.goto(integrations);
    await owner
      .getByRole('button', { name: 'Connect another GitHub account', exact: true })
      .click();
    await owner.getByText('An account that belongs to someone else?', { exact: false }).waitFor();
    await accessible(owner);
    const left = await githubCom(owner);
    await owner.getByRole('button', { name: 'Create the GitHub App', exact: true }).click();
    const second = owner.getByRole('group', { name: 'octocat', exact: true });
    await second.getByRole('link', { name: 'Install on repositories', exact: true }).click();
    await owner.getByText('Installed on octocat', { exact: true }).waitFor();
    await owner.getByRole('link', { name: 'Back to the integrations', exact: true }).click();

    const first = owner.getByRole('group', { name: 'acme-corp', exact: true });
    await first.getByText('Connected', { exact: true }).waitFor();
    await first.getByText('1 application').waitFor();
    await second.getByText('no application').waitFor();
    await second.getByRole('button', { name: 'Manage octocat', exact: true }).click();
    await second.getByText('octocat/blog', { exact: true }).waitFor();
    await accessible(owner);

    await left();
    // Both accounts are offered when a repository is chosen.
    await owner.goto(integrations.replace('integrations', 'new/repository'));
    await owner.getByRole('link', { name: 'octocat/blog', exact: true }).waitFor();
    await owner.getByRole('link', { name: 'acme-corp/billing', exact: true }).waitFor();

    await owner.goto(integrations);
    await second.getByRole('button', { name: 'Manage octocat', exact: true }).click();
    await second.getByRole('button', { name: 'Remove', exact: true }).click();
    await second.getByText('No application is deployed from its repositories.').waitFor();
    await accessible(owner);
    const { name, slug } = standIn.app();
    await owner.locator('#confirm-name').fill(name);
    await owner.getByRole('button', { name: 'Remove the App', exact: true }).click();
    await owner.getByText(`${name} is removed from Shipkeep.`, { exact: false }).waitFor();
    expect(
      await owner
        .getByRole('link', { name: 'Open the App on GitHub', exact: true })
        .getAttribute('href'),
    ).toBe(`https://github.com/apps/${slug}`);
    expect(await second.count()).toBe(0);
    await first.getByText('Connected', { exact: true }).waitFor();
    await accessible(owner);
    expect(problems).toEqual([]);
  });
});
