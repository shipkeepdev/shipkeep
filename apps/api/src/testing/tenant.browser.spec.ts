import type { Download, Page } from 'playwright';
import { v7 as uuidv7 } from 'uuid';

import { choose } from './browser-select';
import { browserApp } from './browser-app';
import {
  accessible,
  accessibleStrict,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  openAccountSecurity,
  signIn,
  submit,
} from './browser-identity';
import { CONTROL_PLANE_VERSION } from '../modules/fleet/application/agent-upgrades';
import { AGENT_RELEASES, type AgentReleases } from '../modules/fleet/application/ports';
import { NodeReadoptions } from '../modules/fleet/application/readopt-node';
import { X509CertificateAuthority } from '../modules/fleet/infrastructure/ca/x509-certificate-authority';
import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';
import { agentCsr, enrollTestNode } from './enroll-test-node';

const API = '/api/v1/organizations';
const APPLICATION = `version: 1
name: storefront
build:
  type: image
  image: nginx:1.27
run:
  port: 80
`;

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

async function createOrganization(page: Page, name: string, slug: string): Promise<string> {
  await page.goto('/orgs/new');
  await page.locator('#organization-name').fill(name);
  await page.locator('#organization-slug').fill(slug);
  await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
  const id = await created(page, 'Create organization', API);
  await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
  await page.getByRole('button', { name: new RegExp(`${name}\\s*Organization`) }).waitFor();
  return id;
}

async function createProject(page: Page, organizationId: string): Promise<string> {
  await page.goto(`/orgs/${organizationId}/projects`);
  await page.getByRole('link', { name: 'New project', exact: true }).click();
  await page.locator('#project-name').fill('Billing');
  await page.locator('#project-slug').fill('billing');
  return created(page, 'Create project', `${API}/${organizationId}/projects`);
}

async function createEnvironment(
  page: Page,
  organizationId: string,
  projectId: string,
): Promise<string> {
  await page.goto(`/orgs/${organizationId}/projects/${projectId}`);
  await page.getByRole('link', { name: 'New environment', exact: true }).click();
  await page.locator('#environment-name').fill('production');
  return created(
    page,
    'Create environment',
    `${API}/${organizationId}/projects/${projectId}/environments`,
  );
}

/** PLAN M2.3f2 and the M2.6 accessibility check: real assets, API, PostgreSQL and Chromium. */
describe('organizations and roles in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  let owner: Page;
  let outsider: Page;
  let organizationId: string;
  let projectId: string;
  let environmentId: string;
  /** A server enrolled as an agent would, for its page (#264). */
  let nodeId: string;
  let applicationId: string;
  const outsiderEmail = 'tenant-outsider@example.com';

  beforeAll(async () => {
    // A released control plane, and a GitHub that serves its release, for the agent upgrades card.
    const releases: AgentReleases = {
      find: (version, architecture) =>
        Promise.resolve({
          url: `https://github.com/shipkeepdev/shipkeep/releases/download/v${version.text}/shipkeep-agent_${version.text}_linux_${architecture}.tar.gz`,
          sha256: 'a'.repeat(64),
          bundleJson: new TextEncoder().encode(
            '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}',
          ),
        }),
    };
    fixture = await browserApp([
      { token: CONTROL_PLANE_VERSION, value: '0.2.0' },
      { token: AGENT_RELEASES, value: releases },
    ]);
    close = fixture.close;
  });
  afterAll(async () => {
    await close?.();
  });

  /**
   * A broken screen can still answer every locator it was never asked about: the validator refused
   * by the CSP left a blank page behind nothing but an Angular error on the console.
   */
  const problems: string[] = [];
  const watchProblems = (page: Page): void => {
    page.on('pageerror', (error) => problems.push(error.name));
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
  };

  const status = async (page: Page, path: string): Promise<number> =>
    (await page.context().request.get(path)).status();

  // Accounts wait for delivered mail, which needs a test context, not beforeAll.
  it('creates two organizations through the screens', async () => {
    owner = await (await fixture.newContext()).newPage();
    watchProblems(owner);
    await createAccount(owner, fixture.messages, 'tenant-owner@example.com');
    organizationId = await createOrganization(owner, 'Acme', 'acme');
    projectId = await createProject(owner, organizationId);
    environmentId = await createEnvironment(owner, organizationId, projectId);
    const session = (await (await owner.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    nodeId = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      {
        facts: {
          hostname: 'edge-browser.example.com',
          os: 'Ubuntu',
          os_version: '24.04',
          cpu_count: 2,
          memory_bytes: 4 * 2 ** 30,
          disk_bytes: 40 * 2 ** 30,
          disk_free_bytes: 30 * 2 ** 30,
          agent_version: '0.1.0',
          architecture: 'amd64',
        },
      },
    );
    outsider = await (await fixture.newContext()).newPage();
    await createAccount(outsider, fixture.messages, outsiderEmail);
    await createOrganization(outsider, 'Other', 'other');
  });

  it('answers 404 for another organization on every screen, and shows none of its data', async () => {
    const project = `/orgs/${organizationId}/projects/${projectId}`;
    for (const path of [
      `/orgs/${organizationId}`,
      `/orgs/${organizationId}/members`,
      `/orgs/${organizationId}/audit`,
      `/orgs/${organizationId}/servers`,
      `/orgs/${organizationId}/servers/${nodeId}`,
      project,
      `${project}/environments/${environmentId}`,
    ]) {
      const refused: number[] = [];
      const record = (response: { url: () => string; status: () => number }) => {
        const { pathname } = new URL(response.url());
        if (pathname.startsWith('/api/') && pathname.includes(organizationId))
          refused.push(response.status());
      };
      outsider.on('response', record);
      await outsider.goto(path);
      await outsider.getByRole('alert').first().waitFor();
      outsider.off('response', record);
      expect(refused.length).toBeGreaterThan(0);
      expect(refused.every((code) => code === 404)).toBe(true);
      const text = await outsider.locator('main').innerText();
      expect(text).not.toContain('Acme');
      expect(text).not.toContain('Billing');
      expect(text).not.toContain('production');
    }
    await outsider.goto('/orgs');
    await outsider.getByRole('link', { name: 'Other', exact: true }).waitFor();
    expect(await outsider.getByRole('link', { name: 'Acme', exact: true }).count()).toBe(0);
  });

  it("shows the next account of a tab none of the previous one's organizations (#679)", async () => {
    const page = await (await fixture.newContext()).newPage();
    watchProblems(page);
    await signIn(page, 'tenant-owner@example.com');
    await page.goto(`/orgs/${organizationId}`);
    // From here on the app navigates itself: a reload would hide what a long-lived tab keeps.
    await page.evaluate(() => {
      (globalThis as unknown as { sameTab: boolean }).sameTab = true;
    });
    const menu = page.locator('button[aria-haspopup="menu"]').first();
    await menu.click();
    await page.getByRole('menuitem', { name: 'Acme', exact: true }).waitFor();
    await menu.click();
    await openAccountSecurity(page);
    await submit(page, 'Sign out', '/api/v1/auth/logout', 204);
    await page.waitForURL(/\/auth\//);
    if (!page.url().includes('/auth/login'))
      await page.getByRole('link', { name: 'Sign in' }).first().click();
    await page.getByLabel('Email', { exact: true }).fill(outsiderEmail);
    await fillPrivate(page.getByLabel('Password', { exact: true }), FIXTURE_PASSWORD);
    await submit(page, 'Sign in', '/api/v1/auth/login');
    await page.waitForURL(/\/orgs/);
    if (!/\/orgs\/[0-9a-f-]{36}/.test(page.url()))
      await page.getByRole('link', { name: 'Other', exact: true }).click();
    await page.waitForURL(/\/orgs\/[0-9a-f-]{36}/);
    await menu.click();
    await page.getByRole('menuitem', { name: 'Other', exact: true }).waitFor();
    expect(await page.getByRole('menuitem', { name: 'Acme', exact: true }).count()).toBe(0);
    expect(
      await page.evaluate(() => (globalThis as unknown as { sameTab?: boolean }).sameTab === true),
    ).toBe(true);
    expect(problems).toEqual([]);
    await page.context().close();
  });

  it('reloads a tab under the account another tab signed in, and shows it nothing of the previous one (#692)', async () => {
    const context = await fixture.newContext();
    const first = await context.newPage();
    watchProblems(first);
    await signIn(first, 'tenant-owner@example.com');
    await first.goto(`/orgs/${organizationId}`);
    await first.evaluate(() => {
      (globalThis as unknown as { sameTab: boolean }).sameTab = true;
    });
    // Another tab of the same browser signs in as someone else: the cookie is that account's now.
    const second = await context.newPage();
    await signIn(second, outsiderEmail);
    // The first tab still shows the previous account. Its next request names it, and the API
    // refuses it rather than answer with the other account's session.
    const [refused] = await Promise.all([
      first.waitForResponse((response) => response.status() === 409),
      first.getByRole('link', { name: 'Applications', exact: true }).first().click(),
    ]);
    // The page reloads at once and Chromium drops that response's body: the same request, sent
    // again with the browser's cookies and the header it carried, shows why it was refused.
    const replay = await context.request.fetch(refused.request());
    expect(replay.status()).toBe(409);
    expect(((await replay.json()) as { code?: string }).code).toBe('session_account_changed');
    // The tab reloads under the account now signed in, which sees only its own organization.
    await first.waitForFunction(
      () => (globalThis as unknown as { sameTab?: boolean }).sameTab === undefined,
    );
    const menu = first.locator('button[aria-haspopup="menu"]').first();
    await menu.click();
    await first.getByRole('menuitem', { name: 'Other', exact: true }).waitFor();
    expect(await first.getByRole('menuitem', { name: 'Acme', exact: true }).count()).toBe(0);
    expect(problems.filter((problem) => !problem.includes('409'))).toEqual([]);
    await context.close();
  });

  it('applies role changes on the next request', async () => {
    const organization = `${API}/${organizationId}`;
    const project = `${organization}/projects/${projectId}`;
    const expectSignedOut = async () => {
      expect(await status(outsider, '/api/v1/auth/session')).toBe(401);
      await signIn(outsider, outsiderEmail);
    };

    // Membership: reads the organization, but no project without a role.
    await owner.goto(`/orgs/${organizationId}/members`);
    await owner.getByRole('link', { name: 'Add a member', exact: true }).click();
    await owner.locator('#member-add-email').fill(outsiderEmail);
    await fillPrivate(owner.locator('#member-add-password'), FIXTURE_PASSWORD);
    await submit(owner, 'Add member', `${organization}/members`, 201);
    await owner.getByRole('status').getByText('Member added.').waitFor();
    await expectSignedOut();
    expect(await status(outsider, organization)).toBe(200);
    expect(await status(outsider, project)).toBe(404);
    expect(await status(outsider, `${organization}/members`)).toBe(404);

    // A viewer role on the project: readable, and the administration panels stay away.
    await owner.goto(`/orgs/${organizationId}/projects/${projectId}`);
    await owner.getByRole('tab', { name: 'Members' }).click();
    await owner.locator('#binding-add-email').fill(outsiderEmail);
    await fillPrivate(owner.locator('#binding-add-password'), FIXTURE_PASSWORD);
    await submit(owner, 'Give role', `${project}/bindings`);
    await owner.getByRole('status').getByText('Role given.').waitFor();
    await expectSignedOut();
    expect(await status(outsider, project)).toBe(200);
    await outsider.goto(`/orgs/${organizationId}/projects/${projectId}`);
    await outsider.getByRole('heading', { name: 'Billing', exact: true }).waitFor();
    await outsider.getByRole('tab', { name: 'Environments' }).waitFor();
    await outsider.getByRole('tab', { name: 'Members' }).click();
    await outsider.waitForLoadState('networkidle');
    expect(await outsider.getByRole('heading', { name: 'Access', exact: true }).count()).toBe(0);
    expect(await outsider.locator('#binding-add-password').count()).toBe(0);

    // Removing the role, then the membership.
    await owner.reload();
    await owner.getByRole('tab', { name: 'Members' }).click();
    const person = owner.getByRole('listitem').filter({ hasText: outsiderEmail });
    await person.getByRole('button', { name: `Remove role of ${outsiderEmail}` }).click();
    await fillPrivate(owner.locator('#binding-remove-password'), FIXTURE_PASSWORD);
    const membershipId = (
      (await (await owner.context().request.get(`${organization}/members`)).json()) as {
        items: { id: string; email: string }[];
      }
    ).items.find((member) => member.email === outsiderEmail)?.id;
    if (!membershipId) throw new Error('The member is not listed.');
    await submit(owner, 'Remove role', `${project}/bindings/${membershipId}/remove`);
    await expectSignedOut();
    expect(await status(outsider, project)).toBe(404);

    await owner.goto(`/orgs/${organizationId}/members`);
    await owner
      .getByRole('listitem')
      .filter({ hasText: outsiderEmail })
      .getByRole('button', { name: `Remove ${outsiderEmail}` })
      .click();
    await fillPrivate(owner.locator('#member-remove-password'), FIXTURE_PASSWORD);
    await submit(owner, 'Remove member', `${organization}/members/${membershipId}/remove`);
    await expectSignedOut();
    expect(await status(outsider, organization)).toBe(404);
  });

  it('validates and creates an application in the browser, deploys it at once, then follows it live', async () => {
    const environment = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}`;
    const collection = `${API}/${organizationId}/projects/${projectId}/environments/${environmentId}/applications`;
    // The New resource page opens the form of a shipkeep.yml alone.
    await owner.goto(`${environment}?create=file`);
    const config = owner.getByLabel('shipkeep.yml', { exact: true });
    await config.fill('version: 1\nname: "../etc"\n');
    await owner.getByRole('button', { name: 'Create and deploy', exact: true }).click();
    await owner.getByRole('alert').first().waitFor();
    await config.fill(APPLICATION);
    const id = await created(owner, 'Create and deploy', collection);
    applicationId = id;
    // Created, then deployed at once: that deployment's page opens.
    await owner.getByRole('heading', { name: 'Deployment #1', exact: true, level: 1 }).waitFor();
    expect(new URL(owner.url()).pathname).toMatch(
      new RegExp(`^${environment}/applications/${id}/deployments/[0-9a-f-]{36}$`),
    );
    await accessible(owner);
    // Its application, from the breadcrumb.
    await owner.getByRole('link', { name: 'storefront', exact: true }).click();
    await owner.getByRole('heading', { name: 'storefront', exact: true, level: 1 }).waitFor();
    await owner.getByRole('tab', { name: 'Deployments' }).click();
    await owner.getByRole('heading', { name: 'Deployments', exact: true }).waitFor();
    const listed = owner.locator('section[aria-labelledby="deployments-title"]');
    await listed.getByText('queued', { exact: true }).waitFor();
    await accessible(owner);

    // Another tab cancels it, then deploys again. Once nothing runs here, there is nothing to poll
    // for, so only the stream can tell this tab of the new deployment.
    const other = await owner.context().newPage();
    watchProblems(other);
    try {
      await other.goto(`${environment}/applications/${id}`);
      const [cancelled] = await Promise.all([
        other.waitForResponse(
          (candidate) =>
            new URL(candidate.url()).pathname.endsWith('/cancel') &&
            candidate.request().method() === 'POST',
        ),
        other.getByRole('button', { name: 'Cancel deployment', exact: true }).click(),
      ]);
      expect(cancelled.status()).toBe(200);
      await listed.getByText('cancelled', { exact: true }).waitFor();
      await submit(other, 'Deploy', `${collection}/${id}/deployments`, 201);
      await listed.getByText('queued', { exact: true }).waitFor();
    } finally {
      await other.close();
    }
  });

  it('meets every axe rule on sign-in and the signed-in landing pages', async () => {
    const anonymous = await (await fixture.newContext()).newPage();
    try {
      await anonymous.goto('/auth/login');
      await anonymous.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      await accessibleStrict(anonymous);
    } finally {
      await anonymous.close();
    }
    for (const [path, heading] of [
      ['/orgs', 'Organizations'],
      [`/orgs/${organizationId}`, 'Overview'],
    ] as const) {
      await owner.goto(path);
      await owner.getByRole('heading', { name: heading, exact: true, level: 1 }).waitFor();
      await owner.waitForLoadState('networkidle');
      await accessibleStrict(owner);
    }
  });

  it('has no WCAG A or AA violation on any workspace screen', async () => {
    const project = `/orgs/${organizationId}/projects/${projectId}`;
    for (const [path, heading] of [
      ['/orgs', 'Organizations'],
      ['/orgs/new', 'New organization'],
      [`/orgs/${organizationId}`, 'Overview'],
      [`/orgs/${organizationId}/applications`, 'Applications'],
      [`/orgs/${organizationId}/members`, 'Members & access'],
      [`/orgs/${organizationId}/members/new`, 'Add a member'],
      [`/orgs/${organizationId}/audit`, 'Audit log'],
      [`/orgs/${organizationId}/servers`, 'Servers'],
      [`/orgs/${organizationId}/servers/new`, 'Add a server'],
      [`/orgs/${organizationId}/projects`, 'Projects'],
      [`/orgs/${organizationId}/projects/new`, 'New project'],
      [`/orgs/${organizationId}/databases?tab=deleted`, 'Databases'],
      [`/orgs/${organizationId}/organization`, 'Acme'],
      [`/orgs/${organizationId}/new`, 'New resource'],
      [`/orgs/${organizationId}/profile`, 'tenant-owner'],
      [project, 'Billing'],
      [`${project}/environments/new`, 'New environment'],
      [`${project}/environments/${environmentId}`, 'production'],
      [`${project}/environments/${environmentId}?tab=cli`, 'production'],
      ['/account/security', 'tenant-owner'],
    ] as const) {
      await owner.goto(path);
      await owner.getByRole('heading', { name: heading, exact: true, level: 1 }).waitFor();
      await owner.waitForLoadState('networkidle');
      await accessible(owner);
    }
    // The states that open on demand.
    await owner.goto(`/orgs/${organizationId}/members`);
    await owner
      .getByRole('button', { name: 'Change role of tenant-owner@example.com', exact: true })
      .click();
    await accessible(owner);
    await owner.goto('/account?section=tokens');
    await owner.getByRole('button', { name: 'Create API token', exact: true }).click();
    await choose(owner.locator('#token-organization'), { value: organizationId });
    await accessible(owner);
    expect(problems).toEqual([]);
  });

  it('holds no sample screen: their addresses lead to the Overview', async () => {
    for (const path of ['settings', 'vulnerabilities', 'services/sample', 'nowhere']) {
      await owner.goto(`/orgs/${organizationId}/${path}`);
      await owner.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
      expect(new URL(owner.url()).pathname).toBe(`/orgs/${organizationId}`);
    }
  });

  it('downloads the audit export under the production CSP', async () => {
    await owner.goto(`/orgs/${organizationId}/audit`);
    const table = owner.getByRole('region', { name: 'Audit events' });
    await table.locator('button[aria-expanded]').first().waitFor();
    expect(await table.innerText()).toContain('project');
    await owner.getByRole('button', { name: 'Filter', exact: true }).click();
    await owner.locator('#audit-targetType').fill('project');
    await owner.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await expect
      .poll(async () => (await table.locator('button[aria-expanded]').count()) > 0, {
        timeout: 10_000,
      })
      .toBe(true);
    const [download] = (await Promise.all([
      owner.waitForEvent('download'),
      owner.getByRole('button', { name: 'Export as JSON Lines', exact: true }).click(),
    ])) as [Download, unknown];
    expect(download.suggestedFilename()).toBe(`audit-${organizationId}.jsonl`);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const lines = Buffer.concat(chunks).toString().trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines)
      expect((JSON.parse(line) as { targetType: string }).targetType).toBe('project');
    expect(problems).toEqual([]);
  });

  /** What the API answers to a token alone, without the cookies of any page. */
  const bearer = async (path: string, token: string): Promise<number> => {
    const context = await fixture.newContext();
    try {
      const response = await context.request.get(path, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return response.status();
    } finally {
      await context.close();
    }
  };

  const createToken = async (
    page: Page,
    name: string,
    choose: () => Promise<void>,
  ): Promise<string> => {
    await page.goto('/account?section=tokens');
    await page.getByRole('button', { name: 'Create API token', exact: true }).click();
    await page.getByLabel('Token name').fill(name);
    await choose();
    await fillPrivate(page.getByLabel('Current password'), FIXTURE_PASSWORD);
    await submit(page, 'Create API token', '/api/v1/api-tokens', 201);
    await page.locator('#new-token').waitFor();
    const token = await page.locator('#new-token').inputValue();
    await page.getByRole('button', { name: 'I have saved this token' }).click();
    return token;
  };

  it('creates scoped tokens the API accepts, and revokes a project token', async () => {
    const organization = `${API}/${organizationId}`;
    const audit = await createToken(owner, 'Audit reader', async () => {
      await choose(owner.locator('#token-organization'), { value: organizationId });
      await owner.getByLabel('Read and export the audit log').check();
    });
    expect(await bearer(`${organization}/audit-events`, audit)).toBe(200);
    expect(await bearer(organization, audit)).toBe(403);

    const project = `${organization}/projects/${projectId}`;
    const environment = `${project}/environments/${environmentId}`;
    const reader = await createToken(owner, 'Environment reader', async () => {
      await choose(owner.locator('#token-organization'), { value: organizationId });
      await choose(owner.locator('#token-project'), { value: projectId });
      await choose(owner.locator('#token-environment'), { value: environmentId });
      await owner.getByLabel('Read environments, applications and deployments').check();
      await owner.getByLabel('Change applications and deploy them').check();
    });
    expect(await bearer(`${environment}/applications`, reader)).toBe(200);
    expect(await bearer(project, reader)).toBe(403);

    const bound = await createToken(owner, 'Project reader', async () => {
      await choose(owner.locator('#token-organization'), { value: organizationId });
      await choose(owner.locator('#token-project'), { value: projectId });
      await owner.getByLabel('Read projects').check();
      await owner.getByLabel('Tie this token to the project').check();
    });
    expect(await bearer(project, bound)).toBe(200);
    expect(await bearer(organization, bound)).toBe(403);

    await owner.goto(`/orgs/${organizationId}/projects/${projectId}`);
    await owner.getByRole('tab', { name: 'API tokens' }).click();
    const row = owner.getByRole('listitem').filter({ hasText: 'Project reader' });
    await row.getByRole('button', { name: 'Revoke token Project reader' }).click();
    await fillPrivate(owner.locator('#project-token-password'), FIXTURE_PASSWORD);
    const listed = (await (await owner.context().request.get(`${project}/api-tokens`)).json()) as {
      items: { id: string; name: string }[];
    };
    const tokenId = listed.items.find((item) => item.name === 'Project reader')?.id;
    if (!tokenId) throw new Error('The token is not listed.');
    await submit(owner, 'Revoke token', `${project}/api-tokens/${tokenId}/revoke`, 204);
    await owner.getByRole('status').getByText('The token has been revoked.').waitFor();
    expect(await bearer(project, bound)).toBe(401);
  });

  // What deploying a repository needs above the environment, by itself or with an assistant (ADR
  // 0040). With an account of its own: ten proofs of a password in 15 minutes is the limit, and the
  // owner above is close to it.
  it('creates one token that deploys to an environment and reads what is above it', async () => {
    const page = await (await fixture.newContext()).newPage();
    watchProblems(page);
    await createAccount(page, fixture.messages, 'tenant-assistant@example.com');
    const id = await createOrganization(page, 'Assisted', 'assisted');
    const organization = `${API}/${id}`;
    const projectId = await createProject(page, id);
    const project = `${organization}/projects/${projectId}`;
    const environmentId = await createEnvironment(page, id, projectId);
    const environment = `${project}/environments/${environmentId}`;
    const assistant = await createToken(page, 'Assistant', async () => {
      await choose(page.locator('#token-organization'), { value: id });
      await choose(page.locator('#token-project'), { value: projectId });
      await choose(page.locator('#token-environment'), { value: environmentId });
      await page.getByRole('button', { name: 'Select what an AI assistant needs' }).click();
      await page.getByText('Selected. For an assistant that only reads').waitFor();
      expect(await page.getByRole('checkbox', { checked: true }).count()).toBe(4);
    });
    await page.getByText('Change applications and deploy them · one environment').waitFor();
    for (const path of [organization, project, environment, `${environment}/applications`])
      expect(await bearer(path, assistant)).toBe(200);
    expect(await bearer(`${organization}/audit-events`, assistant)).toBe(403);
    expect(problems).toEqual([]);
    await page.context().close();
  });

  it('saves settings and keeps a corrected slug working after a refusal', async () => {
    await owner.goto(`/orgs/${organizationId}/organization`);
    // Typed before the settings arrive, a value is replaced by theirs and the form has nothing to
    // save: wait for them.
    await expect
      .poll(() => owner.locator('#organization-settings-slug').inputValue(), { timeout: 15_000 })
      .toBe('acme');
    await owner.locator('#organization-settings-slug').fill('other');
    await owner.getByRole('button', { name: 'Save settings', exact: true }).click();
    await owner.getByRole('alert').first().waitFor();
    await owner.locator('#organization-settings-slug').fill('acme-corp');
    await owner.locator('#organization-settings-name').fill('Acme Corp');
    await owner.getByRole('button', { name: 'Save settings', exact: true }).click();
    await owner.getByRole('status').getByText('Settings saved.').waitFor();
    await owner.getByRole('heading', { name: 'Acme Corp', exact: true, level: 1 }).waitFor();
  });

  // Last: the screens before it share the per-account API quota (300 requests a minute).
  it('lists the agent actions of an application from the API (issue #263)', async () => {
    // No server is enrolled here, so the deployment cannot place a replica and queues no action.
    await owner.setViewportSize({ width: 1440, height: 1000 });
    await owner.goto(
      `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/applications/${applicationId}?section=actions`,
    );
    await owner
      .getByText('No agent action yet. They appear here once a deployment runs.')
      .waitFor();
    expect(await owner.locator('#panel-config sk-preview-pill').count()).toBe(0);
    for (const width of [390, 1440]) {
      await owner.setViewportSize({ width, height: 1000 });
      // A string: this Node project has no DOM types.
      expect(await owner.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    }
    await accessible(owner);
  });

  // The values go to the API in requests of their own: never in the file, and never back in a page.
  it('changes the variables of an application from a pasted .env, and shows no secret again', async () => {
    const application = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/applications/${applicationId}`;
    const value = 'sk_test_fake_pasted';
    await owner.goto(`${application}?section=env`);
    await owner.getByText('No variable yet: the application starts with none.').waitFor();
    await accessible(owner);
    await owner.getByRole('button', { name: 'Paste a .env', exact: true }).click();
    await owner
      .getByLabel(/^The content of your \.env\./)
      .fill(`PAYMENT_KEY=${value}\nLOG_LEVEL=info\n`);
    await owner.getByRole('button', { name: 'Read the variables', exact: true }).click();
    await owner.getByText('2 variables read in your .env').waitFor();
    await accessible(owner);
    await owner.getByRole('button', { name: 'Take 2 variables', exact: true }).click();
    await owner.getByText('2 changes, not in service yet').waitFor();
    for (const width of [390, 1440]) {
      await owner.setViewportSize({ width, height: 1000 });
      expect(await owner.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      await accessible(owner);
    }
    const posted = (ending: string) =>
      owner.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname.endsWith(ending) &&
          candidate.request().method() === 'POST',
      );
    const [stored, saved] = await Promise.all([
      posted('/secrets'),
      posted(`/applications/${applicationId}/config`),
      owner.getByRole('button', { name: 'Save only', exact: true }).click(),
    ]);
    expect([stored.ok(), saved.ok()]).toEqual([true, true]);
    expect(stored.request().postDataJSON()).toEqual({ name: 'PAYMENT_KEY', value });
    expect(saved.request().postDataJSON()).toMatchObject({
      config: { env: { LOG_LEVEL: 'info' }, secrets: ['PAYMENT_KEY'] },
    });
    expect(saved.request().postData()).not.toContain(value);
    await owner.getByText('Saved. Press Deploy when you are ready to apply it.').waitFor();
    expect(await owner.content()).not.toContain(value);
    await owner.reload();
    await owner.getByRole('button', { name: 'Replace PAYMENT_KEY', exact: true }).waitFor();
    await owner.getByRole('button', { name: 'More for LOG_LEVEL', exact: true }).click();
    await owner.getByRole('menuitem', { name: 'Turn into a secret', exact: true }).waitFor();
    await accessible(owner);
    expect(await owner.content()).not.toContain(value);
    expect(problems).toEqual([]);
  });

  it('offers to upgrade an older agent and follows the rollout, under the production CSP (ADR 0028)', async () => {
    await owner.goto(`/orgs/${organizationId}/servers`);
    const card = owner.locator('section[aria-labelledby="agent-upgrades-title"]');
    await card.getByText('1 server runs an older agent than the control plane, 0.2.0.').waitFor();
    await accessible(owner);
    const [response] = await Promise.all([
      owner.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname === `${API}/${organizationId}/agent-upgrades` &&
          candidate.request().method() === 'POST',
      ),
      card.getByRole('button', { name: 'Upgrade agents', exact: true }).click(),
    ]);
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON()).toEqual({ version: '0.2.0' });
    await card.getByText('Upgrading agents to 0.2.0: server 1 of 1, edge-browser.').waitFor();
    await accessible(owner);
    expect(problems).toEqual([]);
  });

  // Last, so the pages above leave the account's API budget (300 requests a minute) to the others.
  it('shows a server, its agent and what runs on it, under the production CSP (#264)', async () => {
    const server = `/orgs/${organizationId}/servers/${nodeId}`;
    for (const section of ['general', 'agent', 'resources', 'metrics', 'danger']) {
      await owner.goto(`${server}?section=${section}`);
      await owner.getByRole('heading', { name: 'edge-browser', exact: true, level: 1 }).waitFor();
      await owner.waitForLoadState('networkidle');
      await accessible(owner);
      if (section === 'resources')
        await owner.getByText('No replica runs on this server.').waitFor();
    }
    await owner.goto(`/orgs/${organizationId}/servers`);
    await owner.getByRole('link', { name: 'edge-browser', exact: true }).click();
    await owner.getByRole('heading', { name: 'edge-browser', exact: true, level: 1 }).waitFor();
    expect(problems).toEqual([]);
  });

  it('opens a deployment from its application and shows its timeline (#265)', async () => {
    const application = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/applications/${applicationId}`;
    await owner.goto(`${application}?tab=deployments`);
    await owner
      .getByRole('link', { name: /^Open deployment / })
      .first()
      .click();
    await owner
      .getByRole('heading', { name: /^Deployment (#\d+|[0-9a-f]{7})$/, level: 1 })
      .waitFor();
    await owner.getByText('Deployment queued').waitFor();
    await owner.waitForLoadState('networkidle');
    await accessible(owner);
    expect(await owner.locator('main').innerText()).toContain('Timeline');
    expect(problems).toEqual([]);
  });

  // #545: the form names the certificate reviewed, and the command that prints it on the server.
  // One presented in its place before the confirmation is not adopted, and the form closes. In
  // the other organization, whose owner still has attempts left for a proof.
  it('re-adopts only the certificate it shows, under the production CSP (#545)', async () => {
    const session = (await (
      await outsider.context().request.get('/api/v1/auth/session')
    ).json()) as { userId: string };
    const listed = (await (await outsider.context().request.get(API)).json()) as {
      items: { id: string; slug: string }[];
    };
    const other = listed.items.find((item) => item.slug === 'other')?.id;
    if (!other) throw new Error('The other organization is not listed.');
    watchProblems(outsider);
    const restored = await enrollTestNode(
      { app: fixture.app, organizationId: other, actors: { owner: { id: session.userId } } },
      {
        name: 'edge-restored',
        facts: { hostname: 'edge-restored.example.com', agent_version: '0.1.0' },
        ready: false,
      },
    );
    const identity = { organizationId: other, nodeId: restored };
    const authority = fixture.app.get(X509CertificateAuthority);
    const reviewed = await authority.issueNodeCertificate(await agentCsr(), identity);
    const replacing = await authority.issueNodeCertificate(await agentCsr(), identity);
    const readoptions = fixture.app.get(NodeReadoptions);
    const present = (certificate: { serial: string; notBefore: Date; notAfter: Date }) =>
      readoptions.notice(
        { ...identity, serial: certificate.serial },
        { notBefore: certificate.notBefore, notAfter: certificate.notAfter },
      );
    await present(reviewed);

    await outsider.goto(`/orgs/${other}/servers`);
    const card = outsider.locator('section[aria-labelledby="readoptions-title"]');
    await card.getByText(`certificate ${reviewed.serial}`).waitFor();
    await card.getByRole('button', { name: 'Re-adopt edge-restored', exact: true }).click();
    await card.getByText(`this command prints serial=${reviewed.serial}.`).waitFor();
    expect(await card.locator('pre.code-box').innerText()).toContain('openssl x509 -noout -serial');
    await accessible(outsider);

    await present(replacing);
    await fillPrivate(card.locator('#readopt-password'), FIXTURE_PASSWORD);
    const [refused] = await Promise.all([
      outsider.waitForResponse(
        (candidate) =>
          new URL(candidate.url()).pathname === `${API}/${other}/nodes/${restored}/readopt` &&
          candidate.request().method() === 'POST',
      ),
      card.getByRole('button', { name: 'Re-adopt edge-restored', exact: true }).click(),
    ]);
    expect(refused.status()).toBe(409);
    expect(refused.request().postDataJSON()).toMatchObject({ certificateSerial: reviewed.serial });
    await card
      .getByText('The certificate waiting for edge-restored changed', { exact: false })
      .waitFor();
    await card.getByText(`certificate ${replacing.serial}`).waitFor();
    expect(await card.locator('#readopt-password').count()).toBe(0);
    await accessible(outsider);
    expect(problems).toEqual([]);
  });

  // ADR 0038, section 8: what stays on the disk of a server is read before it is removed, and a
  // volume made since is shown before the name is asked for again.
  it('removes a server that stores volumes, once each of them was shown', async () => {
    const session = (await (await owner.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    const stored = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      { name: 'edge-stored', facts: { hostname: 'edge-stored.example.com' }, ready: false },
    );
    const database = fixture.app.get(PrismaUnitOfWork);
    const volume = (name: string) =>
      database.runTenant(organizationId, () =>
        database.client.volume.create({
          data: {
            id: uuidv7(),
            ...{ organizationId, projectId, environmentId, applicationId, nodeId: stored, name },
            dockerName: `sk-vol-browser-${name}`,
            sizeBytes: 5n * 2n ** 30n,
            usedBytes: 3n * 2n ** 30n,
            measuredAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        }),
      );
    await volume('uploads');
    await owner.goto(`/orgs/${organizationId}/servers/${stored}?section=danger`);
    await owner.getByRole('button', { name: 'Remove edge-stored', exact: true }).focus();
    await owner.keyboard.press('Enter');
    const dialog = owner.getByRole('alertdialog');
    await dialog.getByText('storefront · uploads').waitFor();
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ width, height: 900 });
      await accessible(owner);
    }
    await owner.setViewportSize({ width: 1280, height: 900 });
    await volume('invoices');
    const remove = async () => {
      await dialog.locator('#confirm-name').fill('edge-stored');
      const [answer] = await Promise.all([
        owner.waitForResponse(
          (candidate) =>
            new URL(candidate.url()).pathname === `${API}/${organizationId}/nodes/${stored}/remove`,
        ),
        owner.keyboard.press('Enter'),
      ]);
      return answer.status();
    };
    expect(await remove()).toBe(409);
    await dialog.getByRole('alert').getByText('The volumes it stores have changed').waitFor();
    await dialog.getByText('storefront · invoices').waitFor();
    expect(await dialog.locator('#confirm-name').inputValue()).toBe('');
    await accessible(owner);
    expect(await remove()).toBe(204);
    await dialog.waitFor({ state: 'detached' });
    expect(problems).toEqual([]);
  });

  // ADR 0038, section 8: files that nothing uses stay until someone deletes them, each on its name.
  it('deletes the volumes nothing uses from the page of their environment', async () => {
    const session = (await (await owner.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    const node = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      { name: 'edge-files', facts: { hostname: 'edge-files.example.com' } },
    );
    const database = fixture.app.get(PrismaUnitOfWork);
    const seen = (at: Date, status: 'ready' | 'removed' = 'ready') =>
      database.runTenant(organizationId, () =>
        database.client.node.update({ where: { id: node }, data: { lastHeartbeatAt: at, status } }),
      );
    await database.runTenant(organizationId, () =>
      database.client.volume.createMany({
        data: ['exports', 'archive'].map((name) => ({
          id: uuidv7(),
          ...{ organizationId, projectId, environmentId, nodeId: node, name },
          dockerName: `sk-vol-detached-${name}`,
          sizeBytes: 5n * 2n ** 30n,
          usedBytes: 2n * 2n ** 30n,
          measuredAt: new Date(),
          detachedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      }),
    );
    await owner.goto(`/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}`);
    const section = owner.locator('section[aria-labelledby="detached-title"]');
    const dialog = owner.getByRole('alertdialog');
    const erase = async (name: string, action: string) => {
      await section.getByRole('button', { name: `Delete ${name}`, exact: true }).focus();
      await owner.keyboard.press('Enter');
      await dialog.getByRole('button', { name: action, exact: true }).waitFor();
      await dialog.locator('#confirm-name').fill(name);
      // Enter does nothing before the button knows the name: a browser submits no form without it.
      await dialog.locator('button[type=submit]:enabled').waitFor();
      await owner.keyboard.press('Enter');
      await dialog.waitFor({ state: 'detached' });
    };
    await section.getByText('exports').waitFor();
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ width, height: 900 });
      await accessible(owner);
    }
    await owner.setViewportSize({ width: 1280, height: 900 });

    await seen(new Date(Date.now() - 600_000));
    await erase('exports', 'Delete the files');
    await section.getByRole('alert').getByText('Its server is not connected').waitFor();
    await seen(new Date());
    await erase('exports', 'Delete the files');
    await section.getByText('deleting', { exact: true }).waitFor();
    await accessible(owner);

    await seen(new Date(), 'removed');
    await owner.reload();
    await section.getByText('server removed').first().waitFor();
    await erase('archive', 'Remove the entry');
    await section.getByRole('status').getByText('The entry of archive is removed.').waitFor();
    expect(await section.getByText('sk-vol-').count()).toBe(0);
    expect(problems).toEqual([]);
  });
});
