import { createHash, randomBytes } from 'node:crypto';

import type { Page } from 'playwright';

import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';

const GIB = 2 ** 30;

/**
 * Adding a server in Chromium against the real API (ADR 0043). The servers are requests as the
 * installer sends them: `deploy/install_test.sh` checks the installer's own side.
 */
// Answered by the test only while no page loads: a page loaded under request interception can lose
// its style (#748).
const MANIFEST = '**/install/manifest.json';

describe('adding a server in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixture = await browserApp();
    close = fixture.close;
  });
  afterAll(async () => {
    await close?.();
  });

  async function readable(page: Page): Promise<void> {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await accessible(page);
      expect(
        await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth'),
      ).toBe(true);
    }
  }
  /** The pairings of an organization, as its tenant: row level security hides them from anyone else. */
  function pairings(organizationId: string): Promise<number> {
    const work = fixture.app.get(PrismaUnitOfWork);
    return work.runTenant(organizationId, () => work.client.serverPairing.count());
  }
  /** A request of an installer: no cookie, no account. */
  async function installer(page: Page, route: string, data: unknown): Promise<unknown> {
    const context = await fixture.newContext();
    try {
      const answer = await context.request.post(`/api/v1/server-pairings/${route}`, { data });
      if (!answer.ok()) throw new Error(`${route}: ${String(answer.status())}`);
      return answer.status() === 204 ? undefined : await answer.json();
    } finally {
      await context.close();
    }
  }
  /** Runs the command of a page as a server: its code and its secret. */
  async function present(page: Page, command: string, hostname: string) {
    const reference = /--pairing ([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{22}$/.exec(command)?.[1];
    if (!reference) throw new Error('command');
    const secret = randomBytes(32).toString('base64url');
    const { code } = (await installer(page, 'present', {
      reference,
      secretHash: createHash('sha256').update(secret).digest('hex'),
      facts: {
        hostname,
        system: 'Ubuntu 24.04.4 LTS',
        architecture: 'x86_64',
        processors: 8,
        memoryBytes: 31 * GIB,
        diskFreeBytes: 214 * GIB,
        diskTotalBytes: 240 * GIB,
      },
    })) as { code: string };
    return { code, secret };
  }

  it('goes from a command without a secret to the installation of the server its code designates', async () => {
    const page = await (await fixture.newContext()).newPage();
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(error.name));
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    // The build of the checks carries no installer: these are the files of a release.
    const pins = {
      installer: `0123456789ab${'c'.repeat(52)}`,
      amd64: 'a'.repeat(64),
      arm64: 'b'.repeat(64),
    };
    await createAccount(page, fixture.messages, 'server-owner@example.com');
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Sud');
    await page.locator('#organization-slug').fill('atelier-sud');
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';

    // The first steps lead straight to the command.
    await page.goto(`/orgs/${organizationId}/onboarding`);
    const first = page.getByRole('link', { name: 'Add a server', exact: true });
    await first.waitFor();
    await page.route(MANIFEST, (route) => route.fulfill({ json: pins }));
    await first.click();
    const lines = page.getByRole('region', { name: 'Install command' });
    const command = (await lines.textContent()) ?? '';
    expect(command.split('\n')).toEqual([
      'cd "$(mktemp -d)"',
      `curl -fsSo install.sh ${fixture.origin}/install/0123456789ab.sh`,
      `echo '${pins.installer}  install.sh' | sha256sum -c &&`,
      expect.stringMatching(/^sudo bash install\.sh --origin https:\/\/localhost:\d+ --pairing /),
    ]);
    await page.getByText('Waiting for the server').waitFor();
    expect(await pairings(organizationId)).toBe(1);
    await readable(page);
    // The same lines, for a server that a provider is about to create.
    await page.getByRole('button', { name: 'Another provider' }).click();
    expect(await page.getByRole('region', { name: 'First-boot script' }).textContent()).toBe(
      `#!/bin/bash\n${command}`,
    );
    await readable(page);
    await page.getByRole('button', { name: 'I have a server' }).click();
    await lines.waitFor();

    // Another server runs the same command: only the code of its terminal designates the right one.
    const stranger = await present(page, command, 'srv-41');
    await page.getByRole('heading', { name: 'A server presents itself' }).waitFor();
    const mine = await present(page, command, 'ubuntu-noble-latest');
    await page.getByRole('heading', { name: 'Two servers present themselves' }).waitFor();
    // Nothing the page received holds a code.
    const pairingId = new URL(page.url()).searchParams.get('pairing') ?? '';
    const received = await page
      .context()
      .request.get(`/api/v1/organizations/${organizationId}/server-pairings/${pairingId}`);
    const text = await received.text();
    expect(text).toContain('ubuntu-noble-latest');
    for (const { code } of [stranger, mine]) expect(text).not.toContain(code);
    await readable(page);

    await page.getByLabel('Code shown in your terminal').fill('BBB BBB');
    await page.keyboard.press('Enter');
    await page.getByText('No server shows this code. 4 attempts left.').waitFor();
    await page.getByLabel('Code shown in your terminal').fill(mine.code.toLowerCase());
    await page.keyboard.press('Enter');
    await page.getByText('Your code designates this one. The others will be refused.').waitFor();
    await page.getByLabel('Name in Shipkeep').fill('web-1');
    await page.getByLabel('Public address').fill('8.8.4.4');
    await fillPrivate(page.locator('#pairing-password'), FIXTURE_PASSWORD);
    await readable(page);
    await page.getByRole('button', { name: 'Add this server' }).click();
    await page.getByRole('heading', { name: 'Installing web-1' }).waitFor();
    await readable(page);

    // The installer learns the answer against its secret, then says where it is.
    expect(await installer(page, 'answer', { secret: mine.secret })).toMatchObject({
      state: 'confirmed',
      name: 'web-1',
    });
    expect(await installer(page, 'answer', { secret: stranger.secret })).toMatchObject({
      state: 'refused',
    });
    await installer(page, 'progress', { secret: mine.secret, step: 'caddy', stopped: true });
    await page.getByText('The installation stopped at Caddy').waitFor();
    // A reload comes back to it.
    await page.unroute(MANIFEST);
    await page.reload();
    await page.getByText('The installation stopped at Caddy').waitFor();
    await readable(page);

    // It turns out not to be the right one: its installation ends.
    await page.getByRole('button', { name: 'This is not my server: refuse it' }).click();
    await page.getByRole('heading', { name: 'This command is over' }).waitFor();
    await page.getByText('You refused ubuntu-noble-latest.', { exact: false }).waitFor();
    await readable(page);
    expect(await installer(page, 'answer', { secret: mine.secret })).toMatchObject({
      state: 'refused',
    });
    await page.getByRole('link', { name: 'Back to the servers' }).click();
    await page.getByText('No server yet.', { exact: false }).waitFor();
    expect(new URL(page.url()).search).toBe('');
    expect(problems).toEqual([]);
  });

  it('gives a token where its command cannot be made, as in a development build', async () => {
    const page = await (await fixture.newContext()).newPage();
    await createAccount(page, fixture.messages, 'token-owner@example.com');
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Est');
    await page.locator('#organization-slug').fill('atelier-est');
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    await page.goto(`/orgs/${organizationId}/servers`);
    await page.getByRole('link', { name: 'Add a server', exact: true }).waitFor();
    await page.route(MANIFEST, (route) => route.fulfill({ status: 404 }));
    await page.getByRole('link', { name: 'Add a server', exact: true }).click();
    await page.getByRole('heading', { name: 'Add a server with a token' }).waitFor();
    await readable(page);
    await fillPrivate(page.locator('#join-password'), FIXTURE_PASSWORD);
    await page.getByRole('button', { name: 'Create a join token' }).click();
    await page.locator('pre[aria-label="agent.yaml"]').waitFor();
    // No pairing was opened for a command nobody would see.
    expect(await pairings(organizationId)).toBe(0);
  });
});
