import type { Page } from 'playwright';

import { RepositoryReadings } from '../modules/apps/application/repository-readings';
import {
  GITHUB_API,
  GITHUB_MANIFESTS,
  type GithubManifests,
} from '../modules/git/application/ports';
import { DOMAIN_RESOLVER, type DomainResolver } from '../platform/net/domain-resolver';
import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';
import { choose } from './browser-select';
import { enrollTestNode } from './enroll-test-node';
import { keepConnected } from './keep-connected';
import { memoryGithub, MemoryRepository } from './memory-github';

// Browser-only globals, inside callbacks serialized into Chromium.
declare const document: { documentElement: { scrollWidth: number } };
declare const innerWidth: number;

const GIB = 2 ** 30;
const SERVER = '8.8.8.8';
const SECRET = 'sk_test_fake_value_nobody_uses';
/** A key-shaped value that is no key, put together here so that no scanner reads it as one. */
const armor = (edge: string) => `-----${edge} RSA PRIVATE KEY-----`;
const STOREFRONT = {
  Dockerfile:
    'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nVOLUME /app/uploads\nEXPOSE 3000 9229\nCMD ["node", "server.js"]\n',
  'package.json': '{"name": "storefront", "scripts": {"start": "node server.js"}}\n',
  '.env.example': 'STRIPE_KEY=\nSMTP_URL=\nLOG_LEVEL=info\n',
  'server.js': 'require("node:http").createServer().listen(3000);\n',
};

/**
 * ADR 0039 in Chromium against the real API: a repository without a shipkeep.yml is read, what was
 * not found is answered, and one confirmation creates its project, writes its file in a pull request
 * and deploys it. Its page then says what is left to do, and the server gets a domain.
 */
describe('deploying a repository in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  let disconnect: (() => void) | undefined;
  let owner: Page;
  let organizationId = '';
  let nodeId = '';
  let application = '';
  const problems: string[] = [];
  const repositories = new Map(
    [
      new MemoryRepository(701, STOREFRONT, 'storefront'),
      new MemoryRepository(
        702,
        {
          'apps/api/Dockerfile': 'FROM golang:1.26\nEXPOSE 8080\n',
          'apps/web/package.json': '{"name": "web", "scripts": {"start": "node ."}}\n',
          'apps/web/package-lock.json': '{}\n',
          'services/mail/shipkeep.yml':
            'version: 1\nname: mail\nbuild:\n  type: image\n  image: ghcr.io/acme/mail:1.4\nrun:\n  port: 8025\nsecrets:\n  - SMTP_PASSWORD\n',
          'docker-compose.yml': 'services: {}\n',
        },
        'platform',
      ),
      new MemoryRepository(703, { 'README.md': '# Handbook\n' }, 'handbook'),
    ].map((repository) => [repository.id, repository] as const),
  );
  const storefront = () => repositories.get(701) as MemoryRepository;
  /** Where the names of the applications' domain lead, as its DNS provider would answer. */
  let record: readonly string[] = [];
  const resolver: DomainResolver = {
    addresses: (hostname) => Promise.resolve(hostname === 'localhost' ? [SERVER] : record),
  };
  const manifests: GithubManifests = {
    convert: () =>
      Promise.resolve({
        id: 747474,
        slug: 'shipkeep-acme-a1b2c3',
        name: 'Shipkeep acme a1b2c3',
        owner: { login: 'acme-corp' },
        client_id: 'Iv23liFakeLaunch',
        client_secret: 'sk_test_fake_client_secret',
        webhook_secret: 'whsec_test_fake_webhook_secret',
        pem: `${armor('BEGIN')}\nMIIEfakeKeyMaterialForShipkeepTests==\n${armor('END')}\n`,
      }),
  };
  /** Nothing is wider than the screen of a phone. */
  const fits = async () => {
    await owner.setViewportSize({ width: 390, height: 844 });
    expect(
      await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(0);
    await accessible(owner);
    await owner.setViewportSize({ width: 1440, height: 1000 });
  };
  const deploy = () => owner.getByRole('button', { name: 'Deploy', exact: true });

  beforeAll(async () => {
    fixture = await browserApp([
      { token: GITHUB_MANIFESTS, value: manifests },
      { token: GITHUB_API, value: memoryGithub(repositories) },
      { token: DOMAIN_RESOLVER, value: resolver },
    ]);
    close = fixture.close;
    // The limit of readings a minute, which its integration suite covers: no person is this quick.
    vi.spyOn(fixture.app.get(RepositoryReadings), 'admit').mockReturnValue(undefined);
  });
  afterAll(async () => {
    disconnect?.();
    await close?.();
  });

  it('starts with an organization and a server that runs applications', async () => {
    owner = await fixture.context.newPage();
    owner.on('pageerror', (error) => problems.push(error.name));
    owner.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    await createAccount(owner, fixture.messages, 'launch-owner@example.com');
    await owner.goto('/orgs/new');
    await owner.locator('#organization-name').fill('Acme');
    await owner.locator('#organization-slug').fill('acme');
    await fillPrivate(owner.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(owner, 'Create organization', '/api/v1/organizations', 201);
    await owner.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(owner.url())?.[1] ?? '';
    const session = (await (await owner.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    nodeId = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      {
        name: 'edge-1',
        facts: {
          hostname: 'edge-1.example.com',
          architecture: 'amd64',
          cpu_count: 4,
          memory_bytes: 8 * GIB,
          disk_bytes: 100 * GIB,
          disk_free_bytes: 80 * GIB,
          role: 'control-plane',
        },
      },
    );
    disconnect = keepConnected(fixture.app, organizationId, [nodeId]);
  });

  it('says what is missing before GitHub is connected, and lists its repositories after', async () => {
    await owner.goto(`/orgs/${organizationId}/new/repository`);
    await owner.getByText('Connect GitHub first', { exact: true }).waitFor();
    await accessible(owner);

    // The App is made on github.com, which sends its owner back with a code.
    await owner.route('https://github.com/**', async (route) => {
      const url = new URL(route.request().url());
      const manifest = JSON.parse(
        new URLSearchParams(route.request().postData() ?? '').get('manifest') ?? '{}',
      ) as { redirect_url: string };
      const back = new URL(manifest.redirect_url);
      back.searchParams.set('code', 'fake-code');
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      await route.fulfill({ status: 302, headers: { location: back.href } });
    });
    await owner.getByRole('link', { name: 'Connect GitHub', exact: true }).click();
    await owner.getByRole('button', { name: 'Create the GitHub App', exact: true }).click();
    await owner.waitForURL('**/integrations?app=*');
    const work = fixture.app.get(PrismaUnitOfWork);
    const now = new Date();
    await work.runTenant(organizationId, async () =>
      work.client.githubInstallation.create({
        data: {
          organizationId,
          installationId: 31n,
          appId: (await work.client.githubApp.findFirstOrThrow()).appId,
          accountLogin: 'acme-corp',
          accountType: 'Organization',
          repositorySelection: 'all',
          createdAt: now,
          updatedAt: now,
        },
      }),
    );

    await owner.goto(`/orgs/${organizationId}/new`);
    await owner.getByRole('button', { name: /GitHub repository/ }).click();
    await owner.getByRole('link', { name: 'acme-corp/platform', exact: true }).waitFor();
    expect(await owner.getByRole('link', { name: /^acme-corp\// }).count()).toBe(3);
    await fits();
    await owner.getByRole('searchbox', { name: 'Search the repositories' }).fill('store');
    expect(await owner.getByRole('link', { name: /^acme-corp\// }).count()).toBe(1);
    expect(problems).toEqual([]);
  });

  it('asks only for what it did not find, then deploys with one click', async () => {
    await owner.getByRole('link', { name: 'acme-corp/storefront', exact: true }).click();
    await owner.getByRole('heading', { name: 'The application', exact: true }).waitFor();
    expect(await owner.locator('#launch-name').inputValue()).toBe('storefront');
    // Two ports, and three variables without a value: it does not choose for its owner.
    expect(await deploy().isDisabled()).toBe(true);
    const left = owner.locator('#launch-left');
    await left.getByText('Give the port it listens on, from 1 to 65535.').waitFor();
    await left.getByText('Fill in or leave out 3 variables.').waitFor();
    await fits();

    await owner
      .getByRole('group', { name: 'Ports found' })
      .getByRole('button', { name: '3000' })
      .click();
    await owner.getByRole('button', { name: 'Paste a .env', exact: true }).click();
    await owner
      .locator('#launch-env')
      .fill(`# Payments\nexport STRIPE_KEY="${SECRET}"\nLOG_LEVEL=warn\n`);
    await owner.getByRole('button', { name: 'Fill in the variables', exact: true }).click();
    await owner.getByText('2 variables filled in.').waitFor();
    await left.getByText('Fill in or leave out 1 variable.').waitFor();
    await choose(owner.getByRole('combobox', { name: 'Where SMTP_URL comes from' }), {
      label: 'Left out',
    });
    await left.waitFor({ state: 'detached' });
    // The value of a secret is in no part of the file that is written.
    await owner.locator('summary', { hasText: 'See the file' }).click();
    const file = await owner.getByLabel('The shipkeep.yml that is written').innerText();
    expect(file).toContain('auto_domain: true');
    expect(file).toContain('- STRIPE_KEY');
    expect(file).not.toContain(SECRET);
    expect(file).not.toContain('SMTP_URL');
    await fits();

    const [response] = await Promise.all([
      owner.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname.endsWith('/repository-applications') &&
          candidate.request().method() === 'POST',
      ),
      deploy().click(),
    ]);
    expect(response.status()).toBe(201);
    await owner.getByRole('heading', { name: 'Deployment #1', exact: true, level: 1 }).waitFor();
    application = new URL(owner.url()).pathname.replace(/\/deployments\/.*$/, '');
    // What is left to do is on the page the deployment runs on.
    await owner.getByText('Merge pull request #1, which adds shipkeep.yml to main').waitFor();
    expect(
      await owner.getByRole('link', { name: 'Open on GitHub', exact: true }).getAttribute('href'),
    ).toBe('https://github.com/acme-corp/storefront/pull/1');
    await fits();
    expect(problems).toEqual([]);
  });

  it('says what became of the pull request, and opens another one', async () => {
    Object.assign(storefront().pulls.at(0) ?? {}, { state: 'closed' });
    await owner.goto(`${application}?tab=config&section=yml`);
    await owner.getByText('Pull request #1 was closed without being merged.').waitFor();
    await owner.getByText('main does not have this file yet.', { exact: false }).waitFor();
    await owner.locator('summary', { hasText: 'See the file' }).click();
    await owner.locator('pre[aria-label="shipkeep.yml"]').waitFor();
    await fits();
    await owner.getByRole('button', { name: 'Open a new pull request', exact: true }).click();
    await owner.getByText('Merge pull request #2, which adds shipkeep.yml to main').waitFor();

    // Merged on GitHub, whose push has not come: the page reads the branch, and is done.
    storefront().merge(2);
    await owner.reload();
    await owner.getByText('Pull request #2 is merged', { exact: false }).waitFor();
    const readNow = owner.getByRole('button', { name: 'Read it now', exact: true });
    await readNow.click();
    await owner
      .getByText('A deployment of this app is under way. Try again once it has ended.')
      .waitFor();
    await owner.getByRole('button', { name: 'Cancel deployment', exact: true }).click();
    await owner
      .getByRole('button', { name: 'Cancel deployment', exact: true })
      .waitFor({ state: 'detached' });
    await readNow.click();
    await owner
      .getByRole('region', { name: 'The shipkeep.yml of this application' })
      .waitFor({ state: 'detached' });
    await owner.locator('#configuration-draft').waitFor();
    expect(problems).toEqual([]);
  });

  it('deploys one application of several, and the shipkeep.yml that is there as it is', async () => {
    await owner.goto(`/orgs/${organizationId}/new/repository?repository=31:702`);
    await owner.getByText('This repository has several applications', { exact: true }).waitFor();
    await owner.getByText('It has a Compose file', { exact: false }).waitFor();
    await fits();
    await owner.getByRole('link', { name: /^apps\/web/ }).click();
    await owner.getByText('built without a Dockerfile by Railpack', { exact: false }).waitFor();
    await owner.getByRole('link', { name: /^services\/mail/ }).click();
    await owner
      .getByText('It has a shipkeep.yml, which is used as it is.', { exact: false })
      .waitFor();
    await fits();
    // What its file names and the environment does not have is asked, and nothing was created.
    await deploy().click();
    await owner.getByText('SMTP_PASSWORD', { exact: true }).waitFor();
    await owner.getByLabel('SMTP_PASSWORD', { exact: true }).fill(SECRET);
    await fits();
    await owner.goBack();
    await owner.getByText('built without a Dockerfile by Railpack', { exact: false }).waitFor();

    await owner.goForward();
    await owner
      .getByText('It has a shipkeep.yml, which is used as it is.', { exact: false })
      .waitFor();
    await deploy().click();
    await owner.getByLabel('SMTP_PASSWORD', { exact: true }).fill(SECRET);
    await deploy().click();
    await owner.getByRole('heading', { name: 'Deployment #1', exact: true, level: 1 }).waitFor();
    expect(await owner.getByText('Merge pull request', { exact: false }).count()).toBe(0);

    // A directory that holds nothing says so, and can be corrected where it was typed.
    await owner.goto(`/orgs/${organizationId}/new/repository?repository=31:702&directory=docs`);
    await owner.getByText('No application was found in this directory', { exact: false }).waitFor();
    await fits();
    await owner.locator('#launch-directory').fill('apps/web');
    await owner.getByRole('button', { name: 'Read this directory', exact: true }).click();
    await owner.getByText('built without a Dockerfile by Railpack', { exact: false }).waitFor();

    await owner.goto(`/orgs/${organizationId}/new/repository?repository=31:703`);
    await owner.getByText('Nothing to deploy was found', { exact: false }).waitFor();
    await accessible(owner);
    expect(problems).toEqual([]);
  });

  it('gives a server another name from its page', async () => {
    const rename = async (from: string, to: string) => {
      await owner.getByRole('button', { name: `Change the name of ${from}`, exact: true }).click();
      await owner.locator('#server-name:focus').fill(to);
      await owner.keyboard.press('Enter');
    };
    await owner.goto(`/orgs/${organizationId}/servers/${nodeId}`);
    await rename('edge-1', 'Prod 1');
    await owner.getByText('Name it with 3 to 40 lowercase letters', { exact: false }).waitFor();
    await fits();
    await accessible(owner);
    await owner.locator('#server-name').fill('prod-1');
    await owner.getByRole('button', { name: 'Save', exact: true }).click();
    await owner.getByRole('heading', { level: 1, name: 'prod-1', exact: true }).waitFor();
    await owner.goto(`/orgs/${organizationId}/servers`);
    await owner.getByText('prod-1', { exact: true }).first().waitFor();
    // Its name is free again: it takes it back, for what follows.
    await owner.goto(`/orgs/${organizationId}/servers/${nodeId}`);
    await rename('prod-1', 'edge-1');
    await owner.getByRole('heading', { level: 1, name: 'edge-1', exact: true }).waitFor();
    expect(problems).toEqual([]);
  });

  it('gives a server a domain for its applications, once its record is checked', async () => {
    await owner.goto(`/orgs/${organizationId}/servers/${nodeId}`);
    await owner
      .getByRole('button', { name: 'Edit the domain for the applications of edge-1', exact: true })
      .click();
    await owner.getByText(SERVER, { exact: true }).waitFor();
    await owner.getByRole('button', { name: 'Use this address', exact: true }).click();
    await owner.locator('#application-domain').fill('apps.example.com');
    await owner.getByText('*.apps.example.com', { exact: true }).waitFor();
    // No record yet: it says so, and asks before it saves.
    await owner.getByRole('button', { name: 'Check and save', exact: true }).click();
    await owner.getByText('No record answers under this domain yet.', { exact: false }).waitFor();
    await owner.getByRole('button', { name: 'Save it anyway', exact: true }).waitFor();
    await fits();
    record = [SERVER];
    await owner.getByRole('button', { name: 'Check the record', exact: true }).click();
    await owner.getByText('The record leads to this server.', { exact: true }).waitFor();
    await owner.getByRole('button', { name: 'Check and save', exact: true }).click();
    await owner.locator('#application-domain').waitFor({ state: 'detached' });
    await owner.getByText('*.apps.example.com', { exact: true }).waitFor();

    // The next application is told where it will answer.
    await owner.goto(`/orgs/${organizationId}/new/repository?repository=31:702&directory=apps/web`);
    await owner
      .getByText('It answers in HTTPS, under apps.example.com.', { exact: true })
      .waitFor();
    expect(problems).toEqual([]);
  });
});
