import type { Page } from 'playwright';

import {
  BACKUP_TARGET_TESTER,
  type BackupTargetTester,
} from '../modules/backups/application/ports';
import { BackupTargetTestError } from '../modules/backups/domain/backup-target';

import { browserApp } from './browser-app';
import {
  accessible,
  createAccount,
  fillPrivate,
  FIXTURE_PASSWORD,
  submit,
} from './browser-identity';

const API = '/api/v1/organizations';
const SECRET = 'sk_test_fake_backup_secret_browser';

/**
 * ADR 0038, M5.2a in Chromium, under the production CSP: a storage is added, its recovery key is
 * shown once and leaves no trace in the page's address or the browser's storage, and the storage is
 * deleted with its typed name. The S3 test itself is faked: it has its own integration test.
 */
describe('S3 storages in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  const problems: string[] = [];
  let page: Page;
  let organization = '';
  let refuse = false;
  const storage: BackupTargetTester = {
    test: () =>
      refuse
        ? Promise.reject(new BackupTargetTestError('delete_refused'))
        : Promise.resolve(undefined),
  };

  beforeAll(async () => {
    fixture = await browserApp([{ token: BACKUP_TARGET_TESTER, value: storage }]);
    close = fixture.close;
  });
  afterAll(async () => {
    await close?.();
  });

  async function add(name: string, endpoint: string, bucket: string, region: string) {
    await page.getByRole('button', { name: 'Add storage', exact: true }).click();
    await page.locator('#backup-target-name').fill(name);
    await page.locator('#backup-target-endpoint').fill(endpoint);
    await page.locator('#backup-target-bucket').fill(bucket);
    await page.locator('#backup-target-region').fill(region);
    await page.locator('#backup-target-key').fill('FAKEKEYFAKEKEY000001');
    await fillPrivate(page.locator('#backup-target-secret'), SECRET);
  }

  it('adds a storage once its test passes, shows its recovery key once, then deletes it', async () => {
    page = await (await fixture.newContext()).newPage();
    page.on('pageerror', (error) => problems.push(error.name));
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('ERROR') || text.includes('Content Security Policy'))
        problems.push(text.slice(0, 200));
    });
    await createAccount(page, fixture.messages, 'storage-owner@example.com');
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Nord');
    await page.locator('#organization-slug').fill('atelier-nord');
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', API, 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    organization = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const targets = `${API}/${organization}/backup-targets`;
    await page.getByRole('link', { name: 'Integrations', exact: true }).click();
    await page.getByRole('link', { name: 'S3 storage', exact: true }).click();
    await page.waitForURL('**/integrations?section=s3');
    await page.getByText('No storage yet.', { exact: false }).waitFor();
    await add('backups-par', 's3.fr-par.scw.cloud', 'atelier-nord-backups', 'fr-par');
    await accessible(page);

    refuse = true;
    await submit(page, 'Test and save', targets, 400);
    await page.getByText('Allow it s3:DeleteObject there', { exact: false }).waitFor();
    refuse = false;
    await submit(page, 'Test and save', targets, 201);
    await page
      .getByRole('heading', { name: 'Save the recovery key of backups-par', exact: true })
      .waitFor();
    const recoveryKey = (await page.locator('sk-recovery-key code').innerText()).trim();
    expect(recoveryKey).toMatch(/^AGE-SECRET-KEY-PQ-1[0-9A-Z]{58}$/);
    await accessible(page);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download as a file', exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^shipkeep-recovery-key-atelier-nord-backups-/);
    const kept = await page.evaluate<string>(
      'JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }, document.cookie])',
    );
    expect(kept).not.toContain(recoveryKey);
    expect(kept).not.toContain(SECRET);

    // Another section does not lose it.
    await page.getByRole('link', { name: 'Git sources', exact: true }).click();
    await page.getByText(recoveryKey).waitFor({ state: 'detached' });
    await page.getByRole('link', { name: 'S3 storage', exact: true }).click();
    await page.getByText(recoveryKey).waitFor();

    await page.getByLabel('I saved the recovery key outside this installation.').check();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    // Gone for good: nothing brings it back.
    await page.getByRole('link', { name: 'Git sources', exact: true }).click();
    await page.getByRole('link', { name: 'S3 storage', exact: true }).click();
    await page.getByRole('group', { name: 'backups-par', exact: true }).waitFor();
    expect(await page.content()).not.toContain(recoveryKey);

    // Deleted with its typed name.
    await page.getByRole('button', { name: 'Manage backups-par', exact: true }).click();
    await page.getByText('removed by Shipkeep', { exact: true }).waitFor();
    await accessible(page);
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('#confirm-name').fill('backups-par');
    await accessible(page);
    await page.getByRole('button', { name: 'Delete the storage', exact: true }).click();
    await page.getByText('No storage yet.', { exact: false }).waitFor();
    expect(problems).toEqual([]);
  });
});
