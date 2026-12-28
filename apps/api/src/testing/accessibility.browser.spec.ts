import type { Locator, Page } from 'playwright';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';

// Browser-only globals; do not add DOM types to the Node/WebCrypto test project.
declare const document: { activeElement: unknown };

async function focused(locator: Locator): Promise<void> {
  await expect
    .poll(() => locator.evaluate((element) => element === document.activeElement))
    .toBe(true);
}

describe('identity keyboard access in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    fixture = await browserApp();
    close = fixture.close;
  });
  afterAll(async () => {
    await close?.();
  });

  it('skips navigation without leaving the current form and recovers from keyboard validation', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await page.goto('/auth/forgot-password');
      await focused(page.getByRole('heading', { name: 'Forgot password', exact: true }));
      await page.getByLabel('Email', { exact: true }).fill('keyboard@example.com');
      const skip = page.getByRole('link', { name: 'Skip to content' });
      for (let step = 0; step < 6; step++) {
        await page.keyboard.press('Shift+Tab');
        if (await skip.evaluate((element) => element === document.activeElement)) break;
      }
      await focused(skip);
      await page.keyboard.press('Enter');
      await focused(page.getByRole('main'));
      expect(new URL(page.url()).pathname).toBe('/auth/forgot-password');
      expect(await page.getByLabel('Email', { exact: true }).inputValue()).toBe(
        'keyboard@example.com',
      );

      await page.goto('/auth/login');
      await focused(page.getByRole('heading', { name: 'Welcome back', exact: true }));
      let submissions = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST') submissions++;
      });
      await page.keyboard.press('Tab');
      await focused(page.getByLabel('Email', { exact: true }));
      await page.keyboard.press('Tab');
      await focused(page.getByRole('link', { name: 'Forgot?' }));
      await page.keyboard.press('Tab');
      await focused(page.getByLabel('Password', { exact: true }));
      // The password's own button, which shows what was typed, is reached from the keyboard too.
      await page.keyboard.press('Tab');
      await focused(page.getByRole('button', { name: 'Show password', exact: true }));
      await page.keyboard.press('Tab');
      await focused(page.getByRole('button', { name: 'Sign in', exact: true }));
      await page.keyboard.press('Enter');
      await focused(page.getByRole('alert'));
      await page.keyboard.press('Tab');
      await focused(page.getByLabel('Email', { exact: true }));
      expect(await page.getByLabel('Email', { exact: true }).getAttribute('aria-invalid')).toBe(
        'true',
      );
      expect(submissions).toBe(0);
      await accessible(page);
    } finally {
      await context.close();
    }
  });

  it('reaches the empty table of a new Overview, which a phone has to scroll', async () => {
    const context = await fixture.newContext();
    const page: Page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'keyboard-overview@example.com');
      await page.goto('/orgs/new');
      await page.locator('#organization-name').fill('Keyboard overview');
      await page.locator('#organization-slug').fill('keyboard-overview');
      await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
      await submit(page, 'Create organization', '/api/v1/organizations', 201);
      await page.getByText('No deployment yet.', { exact: true }).waitFor();
      await page.setViewportSize({ width: 390, height: 1000 });
      const table = page.getByRole('region', { name: 'Table of the recent deployments' });
      await expect.poll(() => table.getAttribute('tabindex')).toBe('0');
      await accessible(page);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect.poll(() => page.locator('sk-overview-page [tabindex="0"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('exposes narrow token-table actions and supports keyboard scrolling after resize', async () => {
    const context = await fixture.newContext();
    const page: Page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'keyboard-tokens@example.com');
      await page.getByRole('link', { name: 'API tokens', exact: true }).click();
      await page.getByRole('button', { name: 'Create API token', exact: true }).click();
      await page.getByLabel('Token name').fill('Keyboard access');
      await fillPrivate(page.getByLabel('Current password'), FIXTURE_PASSWORD);
      await submit(page, 'Create API token', '/api/v1/api-tokens', 201);
      await page.getByRole('button', { name: 'I have saved this token' }).click();
      const region = page.getByRole('region', { name: 'API token list' });
      const hint = page.getByText(
        'Scroll horizontally to see all columns, including token actions.',
        { exact: true },
      );
      for (const width of [1440, 768, 390, 320, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        const overflow = await region.evaluate(
          (element: { scrollWidth: number; clientWidth: number }) =>
            element.scrollWidth > element.clientWidth,
        );
        await expect.poll(() => hint.isVisible()).toBe(overflow);
        if (overflow) {
          expect(await region.getAttribute('aria-describedby')).toBe('token-scroll-hint');
          await region.focus();
          await focused(region);
          await page.keyboard.press('ArrowRight');
          await expect
            .poll(() => region.evaluate((element: { scrollLeft: number }) => element.scrollLeft))
            .toBeGreaterThan(0);
          await page.keyboard.press('Tab');
          await focused(page.getByRole('button', { name: 'Revoke token Keyboard access' }));
        }
      }
      await accessible(page);
    } finally {
      await context.close();
    }
  });

  it("keeps a select's list inside a short screen, with the option reached in sight", async () => {
    const context = await fixture.newContext();
    const page: Page = await context.newPage();
    const height = 200;
    try {
      await createAccount(page, fixture.messages, 'keyboard-select@example.com');
      await page.getByRole('link', { name: 'API tokens', exact: true }).click();
      await page.getByRole('button', { name: 'Create API token', exact: true }).click();
      const lifetime = page.getByRole('combobox', { name: 'Expires after' });
      await page.setViewportSize({ width: 390, height });
      // The button in the middle of the screen: neither side has room for the four lifetimes.
      await lifetime.evaluate((element: { scrollIntoView(options: object): void }) => {
        element.scrollIntoView({ block: 'center' });
      });
      await lifetime.focus();
      await page.keyboard.press('Enter');
      const list = page.getByRole('listbox');
      await list.waitFor();
      const inside = async (locator: Locator) => {
        const box = await locator.boundingBox();
        return !!box && box.y >= 0 && box.y + box.height <= height;
      };
      // Neither side of the button has room for the whole list: the case to hold.
      const button = await lifetime.boundingBox();
      const whole = await list.evaluate(
        (element: { scrollHeight: number }) => element.scrollHeight,
      );
      expect(button).not.toBeNull();
      if (button) {
        expect(button.y).toBeLessThan(whole);
        expect(height - button.y - button.height).toBeLessThan(whole);
      }
      await expect.poll(() => inside(list)).toBe(true);
      await page.keyboard.press('End');
      await expect.poll(() => inside(list.getByRole('option', { name: '90 days' }))).toBe(true);
      await page.keyboard.press('Escape');
      await list.waitFor({ state: 'detached' });
      await focused(lifetime);
    } finally {
      await context.close();
    }
  });

  it('reaches a screen table that a phone has to scroll, and adds no tab stop on a wide screen', async () => {
    const context = await fixture.newContext();
    const page: Page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'keyboard-tables@example.com');
      await page.goto('/orgs/new');
      await page.locator('#organization-name').fill('Keyboard tables');
      await page.locator('#organization-slug').fill('keyboard-tables');
      await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
      await submit(page, 'Create organization', '/api/v1/organizations', 201);
      await page.getByRole('link', { name: 'Overview', exact: true }).click();
      await page.getByRole('heading', { name: 'Overview', level: 1 }).waitFor();
      const table = page.locator('section[aria-labelledby="recent-title"] div.overflow-x-auto');
      await table.waitFor();
      for (const width of [1440, 390, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        await expect.poll(() => table.getAttribute('tabindex')).toBe(width === 390 ? '0' : null);
        if (width === 390) {
          await table.focus();
          await focused(table);
          expect(await table.getAttribute('aria-label')).toBeTruthy();
          await page.keyboard.press('ArrowRight');
          await expect
            .poll(() => table.evaluate((element: { scrollLeft: number }) => element.scrollLeft))
            .toBeGreaterThan(0);
        }
        await accessible(page);
      }
    } finally {
      await context.close();
    }
  });
});
