import { readFile } from 'node:fs/promises';

import { Secret } from '@shipkeep/domain';

import { OperatorAccountCommands } from '../modules/identity/application/operator-account-commands';

import { browserApp } from './browser-app';
import { accessible, FIXTURE_PASSWORD, fillPrivate, submit } from './browser-identity';

// These names are used only inside callbacks serialized into Chromium. Keep DOM lib globals
// out of the Node test project (notably its WebCrypto/X.509 types).
declare const document: {
  addEventListener: (event: string, callback: () => void) => void;
  documentElement: { scrollWidth: number };
};
declare const window: object;
declare const innerWidth: number;

/** The terms this installation asks for (ADR 0037, section 9), set before the application loads. */
const TERMS = {
  SHIPKEEP_TERMS_URL: 'https://legal.example.com/terms/1',
  SHIPKEEP_TERMS_VERSION: '1',
};

/**
 * An account that has new terms to accept, and does not accept them, still downloads its data and
 * deletes itself (ADR 0037, sections 8 and 9): from the acceptance screen, under CSP.
 */
describe('the acceptance of new terms in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  const restore: Record<string, string | undefined> = {};
  beforeAll(async () => {
    for (const [key, value] of Object.entries(TERMS)) {
      restore[key] = process.env[key];
      process.env[key] = value;
    }
    fixture = await browserApp();
    close = fixture.close;
  });
  afterAll(async () => {
    try {
      await close?.();
    } finally {
      for (const [key, value] of Object.entries(restore)) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  });

  it('downloads the account’s data and deletes it without accepting the terms', async () => {
    // Created on the server, as without email: it has accepted nothing yet.
    const email = 'leaving@example.com';
    await fixture.app.get(OperatorAccountCommands).create(email, new Secret(FIXTURE_PASSWORD));
    const page = await fixture.context.newPage();
    let errors = 0;
    let violations = 0;
    page.on('pageerror', () => errors++);
    await page.exposeFunction('recordCspViolation', () => violations++);
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', () => {
        const callback = Reflect.get(window, 'recordCspViolation') as () => Promise<void>;
        void callback();
      });
    });
    try {
      await page.goto('/auth/login');
      await page.getByLabel('Email', { exact: true }).fill(email);
      await fillPrivate(page.getByLabel('Password', { exact: true }), FIXTURE_PASSWORD);
      await submit(page, 'Sign in', '/api/v1/auth/login');
      await page.getByRole('heading', { name: 'Updated terms of service' }).waitFor();
      await accessible(page);

      const leaving = page.getByRole('button', {
        name: 'Not accepting? Download your data or delete your account',
      });
      expect(await leaving.getAttribute('aria-expanded')).toBe('false');
      await leaving.click();
      await expect.poll(() => leaving.getAttribute('aria-expanded')).toBe('true');
      await page.getByText('Export my data', { exact: true }).waitFor();
      await accessible(page);
      for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      }

      // The export: a fresh password, then a JSON download of the account.
      await page.getByRole('button', { name: 'Export', exact: true }).click();
      await fillPrivate(page.locator('#account-export-password'), FIXTURE_PASSWORD);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export', exact: true }).click(),
      ]);
      const exported = JSON.parse(await readFile(await download.path(), 'utf8')) as {
        format: string;
        account: { email: string };
      };
      expect(exported).toMatchObject({
        format: 'shipkeep.account-export',
        account: { email },
      });
      await page.getByRole('status').getByText('Your data is downloaded.').waitFor();
      // Still the terms: nothing else opened.
      await page.getByRole('heading', { name: 'Updated terms of service' }).waitFor();

      // The deletion: the address typed again, then a fresh password; sign-in says when it goes.
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await page.locator('#confirm-name').fill(email);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await fillPrivate(page.locator('#account-delete-password'), FIXTURE_PASSWORD);
      await submit(page, 'Delete my account', '/api/v1/auth/account/delete', 202);
      await page.getByText(/^Your account will be erased on /).waitFor();
      await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      expect((await fixture.context.request.get('/api/v1/auth/session')).status()).toBe(401);
      expect(errors).toBe(0);
      expect(violations).toBe(0);
    } finally {
      await page.close();
    }
  });
});
