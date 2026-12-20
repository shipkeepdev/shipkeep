import { create } from '@bufbuild/protobuf';
import { ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import type { Page } from 'playwright';

import { AgentActions } from '../modules/fleet/application/agent-actions';
import { CONTROL_PLANE_VERSION } from '../modules/fleet/application/agent-upgrades';
import {
  CONTROL_PLANE_RELEASES,
  type ControlPlaneReleases,
} from '../modules/fleet/application/ports';
import { parseReleaseVersion } from '../modules/fleet/domain/agent-upgrade';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';
import { enrollTestNode } from './enroll-test-node';
import { keepConnected } from './keep-connected';

const GIB = 2 ** 30;

/** The control plane's own upgrade in Chromium against the real API (ADR 0028, section 3). */
describe('the upgrade of the control plane in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  let disconnect: (() => void) | undefined;

  beforeAll(async () => {
    const next = parseReleaseVersion('0.2.0');
    if (!next) throw new Error('version');
    // A released control plane, and a GitHub that lists the release after it.
    const releases: ControlPlaneReleases = {
      list: () => Promise.resolve([{ version: next, prerelease: false }]),
      signature: () =>
        Promise.resolve(
          new TextEncoder().encode('{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}'),
        ),
    };
    fixture = await browserApp([
      { token: CONTROL_PLANE_VERSION, value: '0.1.0' },
      { token: CONTROL_PLANE_RELEASES, value: releases },
    ]);
    close = fixture.close;
  });
  afterAll(async () => {
    disconnect?.();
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

  it('is asked for with the name of its server, waits while the interface is closed, and says that it went back', async () => {
    const page = await (await fixture.newContext()).newPage();
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(error.name));
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    await createAccount(page, fixture.messages, 'panel-owner@example.com');
    await page.goto('/orgs');
    await page.locator('#organization-name').fill('Atelier Nord');
    await page.locator('#organization-slug').fill('atelier-panel');
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const session = (await (await page.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    const enroll = (name: string, role: string) =>
      enrollTestNode(
        { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
        {
          name,
          facts: {
            hostname: `${name}.example.com`,
            os: 'Ubuntu',
            os_version: '24.04',
            kernel_version: '6.8.0-45-generic',
            architecture: 'amd64',
            docker_version: '29.1.3',
            cpu_count: 2,
            memory_bytes: 4 * GIB,
            disk_bytes: 40 * GIB,
            disk_free_bytes: 30 * GIB,
            role,
          },
        },
      );
    const panel = await enroll('panel', 'control-plane-only');
    const edge = await enroll('edge-1', 'server');
    disconnect = keepConnected(fixture.app, organizationId, [panel, edge]);
    const card = page.locator('section[aria-labelledby="control-plane-title"]');

    // Another server of the same organization says nothing of it.
    await page.goto(`/orgs/${organizationId}/servers/${edge}`);
    await page.getByRole('heading', { name: 'General', exact: true }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(await card.count()).toBe(0);

    await page.goto(`/orgs/${organizationId}/servers/${panel}`);
    await card.getByText('This server runs Shipkeep 0.1.0. Version 0.2.0 is available.').waitFor();
    expect(await card.getByRole('link', { name: 'What it changes' }).getAttribute('href')).toBe(
      'https://github.com/shipkeepdev/shipkeep/releases/tag/v0.2.0',
    );
    await readable(page);

    await card.getByRole('button', { name: 'Upgrade to 0.2.0', exact: true }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await dialog.getByText('Shipkeep goes back to 0.1.0 by itself', { exact: false }).waitFor();
    await readable(page);
    await dialog.locator('#confirm-name').fill('panel');
    await dialog.locator('button[type=submit]:enabled').waitFor();
    const path = `/api/v1/organizations/${organizationId}/control-plane/upgrades`;
    const [answer] = await Promise.all([
      page.waitForResponse((one) => new URL(one.url()).pathname === path),
      page.keyboard.press('Enter'),
    ]);
    expect(answer.status()).toBe(202);
    const { id } = (await answer.json()) as { id: string };
    await card.getByText('Upgrading Shipkeep to 0.2.0.', { exact: false }).waitFor();
    await dialog.waitFor({ state: 'detached' });

    // The new version on hold: it answers its health, and refuses everything else.
    await page.route('**/api/v1/**', (route) =>
      new URL(route.request().url()).pathname === '/api/v1/health'
        ? route.continue()
        : route.fulfill({
            status: 503,
            headers: { 'retry-after': '30', 'cache-control': 'no-store' },
            contentType: 'application/problem+json',
            body: JSON.stringify({ status: 503, code: 'control_plane_upgrading' }),
          }),
    );
    await card
      .getByText('The interface is closed while the server starts Shipkeep 0.2.0.', {
        exact: false,
      })
      .waitFor();
    await readable(page);

    // It did not work: the version of before runs again, and the agent says the result once more.
    const loaded = page.waitForEvent('load');
    await page.unrouteAll();
    await fixture.app.get(AgentActions).record(
      { organizationId, nodeId: panel, serial: '' },
      create(ActionUpdateSchema, {
        actionId: id,
        state: OperationState.COMPENSATED,
        error:
          'the new version did not start, or its migrations failed; the previous version runs again',
      }),
    );
    // The page loads itself again, files included, then says how it ended.
    await loaded;
    const alert = card.getByRole('alert');
    await alert
      .getByText(
        'The upgrade to 0.2.0 did not work. Shipkeep went back to 0.1.0, with everything it had.',
      )
      .waitFor();
    await alert
      .getByText('The new version did not start, or could not change the database.')
      .waitFor();
    await card.getByText('sudo journalctl -u shipkeep-upgrade').waitFor();
    // And it can be asked again.
    await card.getByRole('button', { name: 'Upgrade to 0.2.0', exact: true }).waitFor();
    await readable(page);
    expect(problems).toEqual([]);
  });
});
