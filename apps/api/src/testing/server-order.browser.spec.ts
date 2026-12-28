import { createHash, randomBytes } from 'node:crypto';

import { Secret } from '@shipkeep/domain';
import type { Page } from 'playwright';

import { PairingRequests } from '../modules/fleet/application/pairing-requests';
import { INSTALLER_SOURCE } from '../modules/fleet/application/ports';
import { SERVER_PROVIDER_CLIENTS } from '../modules/providers/application/ports';
import type { ProviderPublicKey } from '../modules/providers/domain/hetzner-api';
import { refusal } from '../modules/providers/domain/refusal';
import type { Catalogue, ServerOffer } from '../modules/providers/domain/server-offer';
import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';
import { enrollTestNode } from './enroll-test-node';
import { MemoryHetzner } from './memory-hetzner';

const GIB = 2 ** 30;
const MANIFEST = '**/install/manifest.json';
const FAKE_KEY = `fake${'A'.repeat(56)}x7Kd`;
const PLACES = [
  { id: 'nbg1', city: 'Nuremberg', country: 'DE' },
  { id: 'fsn1', city: 'Falkenstein', country: 'DE' },
  { id: 'hel1', city: 'Helsinki', country: 'FI' },
  { id: 'ash', city: 'Ashburn, VA', country: 'US' },
  { id: 'hil', city: 'Hillsboro, OR', country: 'US' },
  { id: 'sin', city: 'Singapore', country: 'SG' },
];
/** Type, processors, memory, disk, price, left in Nuremberg. */
const MODELS: readonly (readonly [string, number, number, number, number, boolean])[] = [
  ['cx23', 2, 4, 40, 599, true],
  ['cax11', 2, 4, 40, 649, true],
  ['cx33', 4, 8, 80, 899, true],
  ['cax21', 4, 8, 80, 1099, true],
  ['cpx22', 2, 4, 80, 1999, true],
  ['cpx32', 4, 8, 160, 3599, false],
  ['ccx13', 2, 8, 80, 4249, true],
  ['cpx42', 8, 16, 320, 6999, true],
];

/** A shop with several places and models. */
class Shop extends MemoryHetzner {
  override catalogue(): Promise<Catalogue> {
    if (this.forgotten) return Promise.reject(refusal('key_unknown'));
    return Promise.resolve({
      currency: 'EUR',
      places: PLACES,
      offers: PLACES.flatMap(({ id: place }) =>
        MODELS.map(([type, processors, memoryGb, diskGb, net, left]): ServerOffer => ({
          type,
          place,
          processors,
          dedicated: type.startsWith('ccx'),
          architecture: type.startsWith('cax') ? 'arm' : 'x86',
          memoryGb,
          diskGb,
          monthly: { net, gross: Math.ceil(net * 1.19) },
          available: left || place !== 'nbg1',
        })),
      ),
    });
  }
  override publicKeys(): Promise<ProviderPublicKey[]> {
    return Promise.resolve([{ id: 7, name: 'Marie’s laptop' }]);
  }
}

/** Ordering a server in Chromium against the real API (ADR 0044), at a provider kept in memory. */
describe('ordering a server in Chromium', () => {
  const hetzner = new Shop();
  const pins = { installer: 'c'.repeat(64), amd64: 'a'.repeat(64), arm64: 'b'.repeat(64) };
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixture = await browserApp([
      { token: SERVER_PROVIDER_CLIENTS, value: { hetzner } },
      { token: INSTALLER_SOURCE, value: { pins: () => Promise.resolve(pins) } },
    ]);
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
  /** What the server does by itself at its first boot, from the address it was given. */
  async function boots(sourceAddress: string): Promise<Secret> {
    const reference =
      / --pairing ([A-Za-z0-9_-]{22})\./.exec(hetzner.sent.at(-1)?.firstBoot ?? '')?.[1] ?? '';
    const secret = randomBytes(32).toString('base64url');
    await fixture.app.get(PairingRequests).present({
      reference: new Secret(reference),
      secretHash: createHash('sha256').update(secret).digest('hex'),
      facts: {
        hostname: 'web-1',
        system: 'Ubuntu 24.04.4 LTS',
        architecture: 'x86_64',
        processors: 4,
        memoryBytes: 8 * GIB,
        diskFreeBytes: 74 * GIB,
        diskTotalBytes: 76 * GIB,
      },
      sourceAddress,
    });
    return new Secret(secret);
  }

  it('goes from a key to a server that installs itself, at the price that was shown', async () => {
    const page = await (await fixture.newContext()).newPage();
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(error.name));
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    await createAccount(page, fixture.messages, 'server-buyer@example.com');
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Nord');
    await page.locator('#organization-slug').fill('atelier-nord');
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    await page.goto(`/orgs/${organizationId}/servers`);
    await page.getByRole('link', { name: 'Add a server', exact: true }).waitFor();
    // The build of the checks carries no installer. Answered while no page loads (#748).
    await page.route(MANIFEST, (route) =>
      route.fulfill({ json: { ...pins, installer: `0123456789ab${'c'.repeat(52)}` } }),
    );
    await page.getByRole('link', { name: 'Add a server', exact: true }).click();
    await page.getByRole('button', { name: 'Create a server' }).click();
    // Every logo shows, and the keyboard alone goes from one provider to the next.
    await page.getByRole('button', { name: 'Connect Hetzner to order it' }).waitFor();
    await expect
      .poll(() =>
        page.evaluate<boolean[]>(
          "[...document.querySelectorAll('sk-server-hosts img')].map((one) => one.complete && one.naturalWidth > 0)",
        ),
      )
      .toEqual([true, true, true]);
    await readable(page);
    await page.getByRole('radio', { name: 'Hetzner' }).press('ArrowRight');
    await page.getByRole('link', { name: 'Order at Enzonic' }).waitFor();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('link', { name: 'Order at is*hosting' }).waitFor();
    await readable(page);
    await page.getByRole('button', { name: 'I already have it: show the command' }).click();
    await page.getByRole('button', { name: 'Copy the command' }).waitFor();
    await readable(page);
    await page.getByRole('button', { name: 'Choose another server' }).click();
    // The order opens the page of the provider in another tab; here, its command is next.
    await page.getByRole('radio', { name: 'is*hosting' }).press('ArrowLeft');
    await page.context().route('https://vps.panel.enzonic.com/**', (route) => route.abort());
    const tab = page.context().waitForEvent('page');
    await page.getByRole('link', { name: 'Order at Enzonic' }).click();
    await (await tab).close();
    await page.getByText('VPS M at $4.87 a month').waitFor();
    await page.getByRole('button', { name: 'Copy the command' }).waitFor();
    await readable(page);
    await page.getByRole('button', { name: 'Choose another server' }).click();
    await page.getByRole('radio', { name: 'Enzonic' }).press('ArrowLeft');

    await page.getByRole('button', { name: 'Connect Hetzner to order it' }).click();
    await page.getByLabel('Hetzner key').waitFor();
    await readable(page);
    await fillPrivate(page.locator('#provider-key'), FAKE_KEY);
    await fillPrivate(page.locator('#provider-password'), FIXTURE_PASSWORD);
    await submit(
      page,
      'Connect Hetzner',
      `/api/v1/organizations/${organizationId}/server-providers`,
      201,
    );

    // A fair model is chosen, and what is sold out cannot be.
    await page.getByRole('button', { name: 'Order at €5.99 a month' }).waitFor();
    expect(await page.getByRole('radio', { name: /CPX32/ }).isDisabled()).toBe(true);
    expect(await page.getByLabel('Name', { exact: true }).inputValue()).toBe('web-1');
    await page.getByRole('radio', { name: /CX23/ }).press('ArrowDown');
    await page.getByRole('radio', { name: /CAX11/ }).press('ArrowDown');
    await page.getByRole('button', { name: 'Order at €8.99 a month' }).waitFor();
    await page.getByText('CX33 in Nuremberg, Ubuntu 24.04').waitFor();
    await readable(page);
    await page.getByRole('button', { name: 'See the 2 other models' }).click();
    await page.getByRole('radio', { name: /CPX42/ }).waitFor();

    // The provider refuses: nothing was bought, and the choice is still there.
    hetzner.answer = 'refused';
    await fillPrivate(page.locator('#order-password'), FIXTURE_PASSWORD);
    await page.getByRole('button', { name: 'Order at €8.99 a month' }).click();
    await page.getByText('Hetzner did not create the server').waitFor();
    await page.getByText('Nothing was ordered, nor billed.', { exact: false }).waitFor();
    await readable(page);
    await page.getByRole('button', { name: 'Try again' }).click();

    hetzner.answer = 'created';
    await page.getByRole('button', { name: 'Order at €8.99 a month' }).waitFor();
    await fillPrivate(page.locator('#order-password'), FIXTURE_PASSWORD);
    await page.getByRole('button', { name: 'Order at €8.99 a month' }).click();
    await page.getByRole('heading', { name: 'Installing web-1' }).waitFor();
    await page.getByText('8.8.8.8').waitFor();
    await page.getByText('It starts, then calls Shipkeep by itself.', { exact: false }).waitFor();
    expect(hetzner.sent.at(-1)).toMatchObject({ type: 'cx33', place: 'nbg1', publicKeys: [7] });

    // It presents itself: nobody types a code, and a reload comes back to it.
    const secret = await boots('8.8.8.8');
    await page.getByText('It is the one you ordered: no code to type.').waitFor();
    await readable(page);
    await page.unroute(MANIFEST);
    await page.reload();
    await page.getByText('It is the one you ordered: no code to type.').waitFor();
    await fixture.app.get(PairingRequests).progress(secret, 'caddy', true);
    await page.getByText('The installation stopped at Caddy').waitFor();
    await readable(page);

    // Its hour passes: it exists, and costs.
    await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(organizationId, () =>
        fixture.app
          .get(PrismaUnitOfWork)
          .client.serverPairing.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } }),
      );
    await page.getByText('Its installation did not finish within the hour').waitFor();
    await readable(page);

    // The list of servers does not show it: the page says so until somebody settles it.
    await page.getByRole('link', { name: 'Back to the servers', exact: true }).click();
    await page.getByText('Created, and not connected yet', { exact: false }).waitFor();
    await readable(page);
    await page.getByRole('link', { name: 'Follow web-1' }).click();
    await page.getByRole('button', { name: 'Delete it at Hetzner' }).click();
    await page.getByLabel('Server name').fill('web-1');
    await readable(page);
    hetzner.removal = 'protected';
    await page.getByRole('button', { name: 'Delete the server' }).click();
    await page.getByText('This server is protected against deletion', { exact: false }).waitFor();
    await readable(page);
    hetzner.removal = 'deleted';
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByLabel('Server name').fill('web-1');
    await page.getByRole('button', { name: 'Delete the server' }).click();
    await page.getByRole('heading', { name: 'web-1 is deleted' }).waitFor();
    await readable(page);
    expect(hetzner.servers.size).toBe(0);

    // Another one, which joins: removing it from Shipkeep leaves it there, unless its owner asks.
    await page.getByRole('button', { name: 'Add another server' }).click();
    await page.getByRole('radio', { name: /CX33/ }).check({ force: true });
    await fillPrivate(page.locator('#order-password'), FIXTURE_PASSWORD);
    await page.getByRole('button', { name: 'Order at €8.99 a month' }).click();
    await page.getByText('It starts, then calls Shipkeep by itself.', { exact: false }).waitFor();
    const name = hetzner.sent.at(-1)?.name ?? '';
    const session = (await (await page.context().request.get('/api/v1/auth/session')).json()) as {
      userId: string;
    };
    const nodeId = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: session.userId } } },
      { name: 'web-9', facts: { hostname: 'web-9.example.com', cpu_count: 4 } },
    );
    await fixture.app.get(PrismaUnitOfWork).runTenant(organizationId, () =>
      fixture.app.get(PrismaUnitOfWork).client.serverOrder.updateMany({
        where: { name, state: 'created', deletion: null },
        data: { nodeId },
      }),
    );
    await page.goto(`/orgs/${organizationId}/servers/${nodeId}?section=danger`);
    await page.getByRole('button', { name: 'Remove web-9' }).click();
    const box = page.getByRole('checkbox', { name: 'Delete it at Hetzner too' });
    await box.waitFor();
    expect(await box.isChecked()).toBe(false);
    await readable(page);
    await box.check();
    await page.getByLabel('Server name').fill('web-9');
    await page.getByRole('button', { name: 'Remove and delete the server' }).click();
    await page.getByRole('heading', { name: `${name} is deleted` }).waitFor();
    expect(hetzner.servers.size).toBe(0);
    expect(problems).toEqual([]);
  });
});
