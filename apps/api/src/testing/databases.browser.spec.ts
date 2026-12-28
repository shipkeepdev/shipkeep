import { Secret } from '@shipkeep/domain';
import type { Page } from 'playwright';
import { v7 as uuidv7 } from 'uuid';

import {
  BACKUP_STORAGE,
  BACKUP_TARGET_STORE,
  type BackupTargetStore,
} from '../modules/backups/application/ports';
import { DATABASE_STORE, type DatabaseStore } from '../modules/data/application/ports';
import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';

import { choose } from './browser-select';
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
import { MemoryBackupStorage } from './memory-backup-storage';

// Browser-only globals, inside callbacks serialized into Chromium.
declare const document: { documentElement: { scrollWidth: number } };
declare const innerWidth: number;

const GIB = 2 ** 30;

/** The Databases pages in Chromium against the real API (ADR 0038, M5.1g). */
describe('managed databases in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  const disconnects: (() => void)[] = [];
  beforeAll(async () => {
    fixture = await browserApp([{ token: BACKUP_STORAGE, value: new MemoryBackupStorage() }]);
    close = fixture.close;
  });
  afterAll(async () => {
    for (const disconnect of disconnects) disconnect();
    await close?.();
  });

  /** An organization with one server, and an environment. Returns where it is. */
  async function organization(page: Page, slug: string) {
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Nord');
    await page.locator('#organization-slug').fill(slug);
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const nodeId = await enrollTestNode(
      { app: fixture.app, organizationId, actors: { owner: { id: uuidv7() } } },
      {
        name: 'edge-1',
        facts: {
          hostname: 'edge-1.example.com',
          architecture: 'amd64',
          cpu_count: 4,
          memory_bytes: 8 * GIB,
          disk_bytes: 100 * GIB,
          disk_free_bytes: 80 * GIB,
        },
      },
    );
    disconnects.push(keepConnected(fixture.app, organizationId, [nodeId]));
    const scope = { organizationId, projectId: uuidv7(), environmentId: uuidv7() };
    await database().runTenant(organizationId, async () => {
      const { client } = database();
      await client.project.create({
        data: { id: scope.projectId, organizationId, name: 'Client Lumen', slug: 'lumen' },
      });
      await client.environment.create({
        data: {
          id: scope.environmentId,
          organizationId,
          projectId: scope.projectId,
          name: 'production',
        },
      });
    });
    return { ...scope, nodeId };
  }
  const database = () => fixture.app.get(PrismaUnitOfWork);
  async function add(place: Awaited<ReturnType<typeof organization>>, name: string) {
    const { nodeId, ...scope } = place;
    const [id, now] = [uuidv7(), new Date()];
    const times = { createdAt: now, updatedAt: now };
    await database().runTenant(scope.organizationId, async () => {
      const { client } = database();
      await client.database.create({
        data: {
          id,
          ...scope,
          name,
          engine: 'postgresql',
          major: '18',
          image: `postgres:18.7-trixie@sha256:${'d'.repeat(64)}`,
          cpuMillis: 1000,
          memoryBytes: BigInt(GIB),
          diskBytes: BigInt(10 * GIB),
          state: 'running',
          operation: 1,
          operationAt: now,
          ...times,
        },
      });
      await client.allocation.create({
        data: {
          id: uuidv7(),
          organizationId: scope.organizationId,
          databaseId: id,
          nodeId,
          replica: 0,
          container: `sk-${name}-${id.slice(-12)}-db`,
          port: 5432,
          cpuMillis: 1000,
          memoryBytes: BigInt(GIB),
          state: 'placed',
          ...times,
        },
      });
      await client.volume.create({
        data: {
          id: uuidv7(),
          ...scope,
          databaseId: id,
          nodeId,
          name: 'data',
          dockerName: `sk-vol-${id.slice(-12)}-data`,
          sizeBytes: BigInt(10 * GIB),
          usedBytes: BigInt(4 * GIB),
          measuredAt: now,
          ...times,
        },
      });
    });
    return id;
  }
  /** The storage its backups go to, as an administrator connects it. Returns its id. */
  const addStorage = (organizationId: string): Promise<string> =>
    database().runTenant(organizationId, async () => {
      const store = fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE);
      const target = await store.insert(
        organizationId,
        {
          name: 'backups-par',
          endpoint: 'https://s3.example.com',
          region: 'fr-par',
          bucket: 'atelier-nord-backups',
          prefix: 'shipkeep/',
          pathStyle: true,
          retention: 'shipkeep',
          isDefault: true,
        },
        {
          credentials: {
            accessKeyId: 'FAKEKEY',
            secretAccessKey: new Secret('sk_test_fake_backup_secret'),
          },
          keys: {
            recipient: `age1pq1${'q'.repeat(1952)}`,
            identity: new Secret('AGE-SECRET-KEY-PQ-1FAKE'),
          },
        },
        new Date(),
      );
      return target.id;
    });
  /** A backup that succeeded. A null `databaseId` is that of a database deleted since. */
  const addBackup = (
    { nodeId: _, ...scope }: Awaited<ReturnType<typeof organization>>,
    of: { databaseId: string | null; databaseName: string; targetId?: string },
  ) => {
    const now = new Date();
    return database().runTenant(scope.organizationId, () =>
      database().client.backup.create({
        data: {
          id: uuidv7(),
          ...scope,
          ...of,
          subject: 'database',
          engine: 'postgresql',
          major: '18',
          cpuMillis: 1000,
          memoryBytes: BigInt(GIB),
          diskBytes: BigInt(10 * GIB),
          endpoint: 'https://s3.example.com',
          bucket: 'atelier-nord-backups',
          objectKey: `databases/${of.databaseName}-1/x.dump.age`,
          state: 'succeeded',
          attempt: 1,
          uploadId: 'upload-fixture',
          secretEnc: Buffer.from('fake'),
          partSizeBytes: 16 * 2 ** 20,
          sizeBytes: BigInt(2 * GIB),
          sha256: 'a'.repeat(64),
          parts: 128,
          createdAt: now,
          updatedAt: now,
          endedAt: now,
        },
      }),
    );
  };
  const settle = (organizationId: string, id: string, state: string, failure: string | null) =>
    database().runTenant(organizationId, () =>
      database().client.database.update({
        where: { id },
        data: { state, failure, updatedAt: new Date() },
      }),
    );
  /** Readable at both widths: nothing for axe to report, and no sideways scroll of the page. */
  async function readable(page: Page): Promise<void> {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await accessible(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
  }

  it('lists a database, says how to reach it, and stops and starts it from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'databases@example.com');
      const place = await organization(page, 'atelier-databases');
      const id = await add(place, 'pg-factures');
      await page.getByRole('link', { name: 'Databases', exact: true }).click();
      const link = page.getByRole('link', { name: 'pg-factures', exact: true });
      await link.waitFor();
      await readable(page);
      await link.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'pg-factures', level: 1 }).waitFor();
      for (const section of ['Connection', 'Storage', 'Limits', 'Logs', 'Metrics']) {
        await page.getByRole('link', { name: section, exact: true }).click();
        await page.getByRole('heading', { name: section, level: 2 }).waitFor();
        await readable(page);
        if (section === 'Connection')
          await page
            .getByText('postgresql://app:•••@pg-factures.production.lumen.internal:5432/app')
            .waitFor();
      }

      await page.getByRole('link', { name: 'Danger zone', exact: true }).click();
      await page.getByRole('button', { name: 'Stop', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Stop it now', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('status').getByText('stopping', { exact: true }).waitFor();
      // What its server does next, which no agent does here.
      await settle(
        place.organizationId,
        id,
        'failed',
        'The container was not stopped: no space left on the server.',
      );
      const alert = page.getByRole('alert');
      await alert.getByText('The container was not stopped: no space left').waitFor();
      await readable(page);
      await page.getByRole('button', { name: 'Start', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('status').getByText('starting', { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  it('updates one, changes its password and deletes it with its data, from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    const enter = async (name: string) => {
      await page.getByRole('button', { name, exact: true }).focus();
      await page.keyboard.press('Enter');
    };
    const state = (name: string) =>
      page.getByRole('status').getByText(name, { exact: true }).waitFor();
    try {
      await createAccount(page, fixture.messages, 'operates-databases@example.com');
      const place = await organization(page, 'atelier-operates');
      const { organizationId, nodeId } = place;
      const id = await add(place, 'pg-factures');
      const change = (data: object) =>
        database().runTenant(organizationId, () =>
          database().client.database.update({ where: { id }, data }),
        );
      const { image } = await database().runTenant(organizationId, () =>
        database().client.database.findUniqueOrThrow({ where: { id } }),
      );
      await change({ image: image.replace('18.7', '18.1') });
      await page.goto(
        `/orgs/${organizationId}/projects/${place.projectId}/environments/${place.environmentId}/databases/${id}`,
      );
      await page.getByText('is available, and this database runs 18.1').waitFor();
      await enter('Update');
      await page.getByText('Linked apps lose their connection while it restarts').waitFor();
      await readable(page);
      await enter('Update now');
      await state('updating');

      // Its server does each thing next, which no agent does here.
      await change({ state: 'running', previousImage: null });
      await page.getByRole('button', { name: 'Change the password', exact: true }).waitFor();
      await enter('Change the password');
      await readable(page);
      await page.locator('#password-title + fieldset ~ div button[type=submit]').focus();
      await page.keyboard.press('Enter');
      await state('changing its password');
      // It turns out that it leaked: this one is cut short.
      await enter('It leaked: change the password at once');
      await page.getByRole('heading', { name: 'The password leaked' }).waitFor();
      await readable(page);
      await enter('Change the password');
      await page.getByRole('heading', { name: 'The password leaked' }).waitFor({ state: 'hidden' });
      await state('changing its password');
      await change({
        state: 'running',
        rotationFailure: 'The previous password no longer works.',
        rotationProblem: {
          code: 'applications_cut',
          applications: [{ name: 'web', reason: 'deployment_failed' }],
          detail: null,
        },
      });
      await page.getByText('its deployment failed').waitFor();
      await readable(page);

      await page.getByRole('link', { name: 'Danger zone', exact: true }).click();
      await enter('Delete');
      await page.getByRole('textbox', { name: 'Database name' }).fill('pg-facture');
      const confirm = page.getByRole('button', { name: 'Delete the database', exact: true });
      expect(await confirm.isDisabled()).toBe(true);
      await page.getByRole('textbox', { name: 'Database name' }).fill('pg-factures');
      await readable(page);
      await database().runTenant(organizationId, () =>
        database().client.node.update({
          where: { id: nodeId },
          data: { lastHeartbeatAt: new Date() },
        }),
      );
      await page.keyboard.press('Enter');
      await state('deleting');
      await database().runTenant(organizationId, () =>
        fixture.app.get<DatabaseStore>(DATABASE_STORE).delete(id, new Date()),
      );
      await page.getByRole('heading', { name: 'Databases', level: 1 }).waitFor();
      await page.getByText('No database yet.').waitFor();
    } finally {
      await context.close();
    }
  });

  // ADR 0038, sections 2 and 9: its server takes nothing new until the size is raised.
  it('gives one that is past its size a larger disk, then more memory, from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    const enter = async (name: string) => {
      await page.getByRole('button', { name, exact: true }).focus();
      await page.keyboard.press('Enter');
    };
    const field = (name: string) => page.getByLabel(name, { exact: true });
    try {
      await createAccount(page, fixture.messages, 'resizes-databases@example.com');
      const place = await organization(page, 'atelier-resizes');
      const { organizationId, projectId, environmentId } = place;
      const id = await add(place, 'pg-factures');
      const change = (data: object) =>
        database().runTenant(organizationId, () =>
          database().client.database.update({ where: { id }, data }),
        );
      await database().runTenant(organizationId, () =>
        database().client.volume.updateMany({
          where: { databaseId: id },
          data: { usedBytes: BigInt(12 * GIB) },
        }),
      );
      await page.goto(
        `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/databases/${id}`,
      );
      await page.getByText('takes nothing new until it gets a larger disk').waitFor();
      await readable(page);
      await enter('Change the size');
      await page.waitForURL('**/databases/*?section=limits');
      const form = page.getByRole('form', { name: 'Change the size', exact: true });
      await form.getByText('From 12 to 1024', { exact: true }).waitFor();
      await readable(page);
      // More than its server has.
      await field('Disk (GiB)').fill('500');
      await form.getByText('Nothing stops for this', { exact: false }).waitFor();
      await form.locator('button[type=submit]:enabled').waitFor();
      await page.keyboard.press('Enter');
      const alert = form.getByRole('alert');
      await alert.getByText('edge-1', { exact: true }).waitFor();
      await alert.getByText('not enough free disk space', { exact: false }).waitFor();
      await readable(page);
      await field('Disk (GiB)').fill('20');
      await page.keyboard.press('Enter');
      await form.waitFor({ state: 'detached' });
      await page.getByText('20 GiB', { exact: true }).waitFor();
      await page.getByRole('status').getByText('live', { exact: true }).waitFor();
      expect(await page.getByText('takes nothing new until').count()).toBe(0);
      await readable(page);

      await enter('Change the size');
      await field('Memory (GiB)').fill('4');
      await form.getByText('Linked apps lose their connection', { exact: false }).waitFor();
      await readable(page);
      await page.keyboard.press('Enter');
      await page.getByRole('status').getByText('changing its size', { exact: true }).waitFor();
      await page.getByText('4 GiB', { exact: true }).waitFor();
      await readable(page);
      // Its server found that it does not run so, which no agent does here.
      await change({
        state: 'running',
        memoryBytes: BigInt(GIB),
        previousCpuMillis: null,
        previousMemoryBytes: null,
        previousDiskBytes: null,
        resizeFailure: 'The container was not started: no space left on the server.',
      });
      await page.getByText('The last change of size was undone', { exact: false }).waitFor();
      await readable(page);
    } finally {
      await context.close();
    }
  });

  it('backs one up on demand and on a schedule, once there is a storage', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'backs-up-databases@example.com');
      const place = await organization(page, 'atelier-backups');
      const { organizationId, projectId, environmentId } = place;
      const id = await add(place, 'pg-factures');
      await page.goto(
        `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/databases/${id}`,
      );
      const enter = async (name: string) => {
        await page.getByRole('button', { name, exact: true }).focus();
        await page.keyboard.press('Enter');
      };
      await enter('Back up');
      const alert = page.getByRole('alert').filter({ hasText: 'no backup storage yet' });
      await alert.getByRole('link', { name: 'Integrations', exact: true }).waitFor();
      await addStorage(organizationId);
      await enter('Back up');
      await page.getByRole('heading', { name: 'Backups', level: 2 }).waitFor();
      const history = page.getByRole('list', { name: 'Backups', exact: true });
      await history.getByRole('listitem').first().waitFor();
      await page.getByText('s3://atelier-nord-backups/shipkeep', { exact: true }).waitFor();
      await readable(page);

      await enter('Set a schedule');
      await choose(page.getByLabel('How often', { exact: true }), { label: 'Every week' });
      await choose(page.getByLabel('Day', { exact: true }), { label: 'Monday' });
      await page.getByLabel('Time (UTC)', { exact: true }).fill('03:30');
      const tests = page.getByRole('checkbox', { name: /^Restore one into a scratch database/ });
      expect(await tests.isChecked()).toBe(false);
      await tests.focus();
      await page.keyboard.press('Space');
      await page.getByLabel('Backups kept', { exact: true }).fill('8');
      await readable(page);
      await page.keyboard.press('Enter');
      await page.getByText('every Monday at 03:30 UTC', { exact: true }).waitFor();
      await page.getByText('every week, the next test comes with', { exact: false }).waitFor();
      const [backup] = await database().runTenant(organizationId, () =>
        database().client.backup.findMany({ where: { databaseId: id } }),
      );
      // Its server made the backup, then could not read it back, then could.
      const tested = (state: string, reason: string | null) =>
        database().runTenant(organizationId, async () => {
          const { client } = database();
          const now = new Date();
          await client.backup.update({
            where: { id: backup.id },
            data: {
              state: 'succeeded',
              uploadId: 'upload-fixture',
              sizeBytes: BigInt(GIB),
              sha256: 'a'.repeat(64),
              parts: 64,
              endedAt: now,
            },
          });
          const result = { state, reason, expectedTables: 12n, endedAt: now, clearedAt: now };
          const name = `sk-test-${backup.id.slice(-12)}`;
          await client.restoreTest.upsert({
            where: { backupId: backup.id },
            update: result,
            create: {
              ...result,
              backupId: backup.id,
              organizationId,
              databaseId: id,
              nodeId: place.nodeId,
              container: name,
              volume: name,
              cpuMillis: 1000,
              memoryBytes: BigInt(GIB),
              diskBytes: BigInt(GIB),
              createdAt: now,
              updatedAt: now,
            },
          });
        });
      await tested('failed', 'archive_missing');
      await page.reload();
      await page
        .getByRole('alert')
        .getByText('The archive is not in the bucket any more.', { exact: false })
        .waitFor();
      await history.getByText('would not come back', { exact: true }).waitFor();
      await readable(page);
      await tested('passed', null);
      await page.reload();
      await history.getByText('encrypted, verified', { exact: true }).waitFor();
      await page.getByText('every week, the last test passed just now', { exact: true }).waitFor();
      await readable(page);
      await page.getByText('the 8 latest automatic ones', { exact: false }).waitFor();
      // This account owns the organization, so it may also take the schedule away.
      await enter('Remove the schedule');
      await page.getByText('Those it made stay', { exact: false }).waitFor();
      await readable(page);
      await page
        .getByRole('status')
        .getByRole('button', { name: 'Remove the schedule', exact: true })
        .click();
      await page.getByRole('button', { name: 'Set a schedule', exact: true }).waitFor();

      // The list leads straight to them.
      await page.goto(`/orgs/${organizationId}/databases`);
      const backups = page.getByRole('link', { name: 'Backups of pg-factures', exact: true });
      await backups.waitFor();
      await readable(page);
      await backups.focus();
      await page.keyboard.press('Enter');
      await history.getByRole('listitem').first().waitFor();
    } finally {
      await context.close();
    }
  });

  it('deletes backups, also those that a deleted database left, on its name', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'deletes-backups@example.com');
      const place = await organization(page, 'atelier-deletes');
      const { nodeId: _, ...scope } = place;
      const id = await add(place, 'pg-factures');
      await addBackup(place, { databaseId: id, databaseName: 'pg-factures' });
      await addBackup(place, { databaseId: null, databaseName: 'pg-ancienne' });
      const erase = async (name: string) => {
        const opener = page.getByRole('button', { name: /^Delete the backup of / }).first();
        const dialog = page.getByRole('alertdialog');
        await opener.focus();
        // Given up, the keyboard is back where it was.
        await page.keyboard.press('Enter');
        await dialog.waitFor();
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        expect(
          await page.evaluate<string>("document.activeElement.getAttribute('aria-label')"),
        ).toMatch(/^Delete the backup of /);
        await page.keyboard.press('Enter');
        // Their storage was removed since: the archive stays where it is.
        await dialog.getByText('its archive stays in the bucket atelier-nord-backups').waitFor();
        await readable(page);
        await dialog.getByRole('textbox', { name: 'Database name' }).fill(name);
        await dialog.locator('button[type=submit]:enabled').waitFor();
        await page.keyboard.press('Enter');
        await dialog.waitFor({ state: 'detached' });
      };
      await page.goto(
        `/orgs/${scope.organizationId}/projects/${scope.projectId}/environments/${scope.environmentId}/databases/${id}?section=backups`,
      );
      await erase('pg-factures');
      await page.getByText('No backup yet.', { exact: true }).waitFor();

      await page.goto(`/orgs/${scope.organizationId}/databases`);
      await page.getByRole('tab', { name: 'Deleted', exact: true }).click();
      const orphans = page.getByRole('region', { name: 'Backups of deleted databases' });
      await orphans.getByRole('button', { name: 'Backups of pg-ancienne', exact: true }).focus();
      await page.keyboard.press('Enter');
      await readable(page);
      await erase('pg-ancienne');
      await orphans.waitFor({ state: 'detached' });
      await page.getByText('Nothing here.', { exact: false }).waitFor();
      await readable(page);
    } finally {
      await context.close();
    }
  });

  it('restores a backup into a new database, from the list and for a deleted one', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'restores-databases@example.com');
      const place = await organization(page, 'atelier-restores');
      const { organizationId } = place;
      const databaseId = await add(place, 'pg-factures');
      const targetId = await addStorage(organizationId);
      await addBackup(place, { databaseId, databaseName: 'pg-factures', targetId });
      await addBackup(place, { databaseId: null, databaseName: 'pg-ancienne', targetId });
      const enter = async (within: Page | ReturnType<Page['getByRole']>, name: string | RegExp) => {
        await within.getByRole('button', { name, exact: true }).focus();
        await page.keyboard.press('Enter');
      };
      const status = page.getByRole('status');

      await page.goto(`/orgs/${organizationId}/databases`);
      const panel = page.getByRole('region', { name: 'Restoring', exact: true });
      await page.getByRole('link', { name: 'Backups of pg-factures', exact: true }).click();
      await page.getByRole('button', { name: /^Restore the backup of / }).waitFor();
      await enter(page, /^Restore the backup of /);
      // The keyboard goes on in the panel, and comes back when it is given up.
      await expect
        .poll(() => page.evaluate<string>('document.activeElement.id'))
        .toMatch(/^restore-title-/);
      for (const next of ['To a new database', 'In place', 'Change its name, place or size']) {
        await page.keyboard.press('Tab');
        expect(await page.evaluate<string>('document.activeElement.textContent.trim()')).toBe(next);
      }
      await readable(page);
      await page.keyboard.press('Enter');
      await panel.getByLabel('Name', { exact: true }).waitFor();
      await readable(page);
      await enter(panel, 'Cancel');
      expect(
        await page.evaluate<string>("document.activeElement.getAttribute('aria-label')"),
      ).toMatch(/^Restore the backup of /);
      await page.keyboard.press('Enter');
      await enter(panel, 'Create pg-factures-restore');
      await page.getByRole('heading', { name: 'pg-factures-restore', level: 1 }).waitFor();
      await status.getByText('being restored', { exact: true }).waitFor();
      await status.getByText('It is being filled with its backup', { exact: false }).waitFor();
      await readable(page);

      await page.goto(`/orgs/${organizationId}/databases?tab=deleted`);
      const orphans = page.getByRole('region', { name: 'Backups of deleted databases' });
      await enter(orphans, 'Backups of pg-ancienne');
      await enter(orphans, /^Restore the backup of /);
      const form = orphans.getByRole('region', { name: 'Restoring', exact: true });
      await enter(form, 'Change its name, place or size');
      // The name is the one of the first restore: refused, then changed right there.
      const name = form.getByLabel('Name', { exact: true });
      await name.fill('pg-factures-restore');
      await enter(form, 'Create pg-factures-restore');
      await form.getByText('already has this name').waitFor();
      await readable(page);
      await name.fill('pg-ancienne');
      await form.locator('button[type=submit]:enabled').waitFor();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'pg-ancienne', level: 1 }).waitFor();
      await status.getByText('being restored', { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  });

  it('restores a backup in place of a database on its name, from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'restores-in-place@example.com');
      const place = await organization(page, 'atelier-in-place');
      const { organizationId, projectId, environmentId } = place;
      const databaseId = await add(place, 'pg-factures');
      const targetId = await addStorage(organizationId);
      await addBackup(place, { databaseId, databaseName: 'pg-factures', targetId });
      await page.goto(
        `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/databases/${databaseId}?section=backups`,
      );
      const enter = async (name: string | RegExp) => {
        await page.getByRole('button', { name, exact: true }).focus();
        await page.keyboard.press('Enter');
      };
      await enter(/^Restore the backup of /);
      await enter('In place');
      const panel = page.getByRole('region', { name: 'Restoring', exact: true });
      await panel.getByText('edge-1 needs room for both', { exact: false }).waitFor();
      await readable(page);
      const name = panel.getByRole('textbox', { name: /^Type this name to confirm/ });
      await name.fill('pg-facture');
      await page.keyboard.press('Enter');
      expect(await panel.getByRole('button', { name: 'Restore in place' }).isDisabled()).toBe(true);
      await name.fill('pg-factures');
      await readable(page);
      await page.keyboard.press('Enter');
      const status = page.getByRole('status');
      await status.getByText('A backup is being restored beside it', { exact: false }).waitFor();
      await status.getByText('live', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: 'Restart', exact: true }).count()).toBe(0);
      await readable(page);

      // Its server answers: it did not hold, then it did and one application stayed behind.
      const ends = (data: Record<string, unknown>) =>
        database().runTenant(organizationId, () =>
          database().client.restore.updateMany({
            where: { databaseId },
            data: { endedAt: new Date(), ...data },
          }),
        );
      await ends({
        state: 'failed',
        failure: 'The backup was not restored: the archive is not in the bucket.',
      });
      await page.reload();
      await status
        .getByText('did not hold: this database has the data it had.', { exact: false })
        .waitFor();
      await page.getByRole('button', { name: 'Restart', exact: true }).waitFor();
      await readable(page);
      const left = { id: uuidv7(), name: 'worker-mails', reason: 'volumes', message: 'unused' };
      await ends({ state: 'incomplete', failure: 'unused', applications: [left] });
      await page.reload();
      await status.getByText('its volumes are on another server', { exact: true }).waitFor();
      await readable(page);
    } finally {
      await context.close();
    }
  });

  it('creates one from New resource, after a refusal that names its server', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'creates-databases@example.com');
      const place = await organization(page, 'atelier-creates');
      await page.goto(`/orgs/${place.organizationId}/new`);
      const card = page.getByText('Relational, SQL standard and extensible.').locator('..');
      await card.getByRole('button', { name: 'Create' }).click();
      await page.getByRole('heading', { name: 'New database', level: 1 }).waitFor();
      await page.getByLabel('Name', { exact: true }).fill('pg-factures');
      // More than the server has: 8 GiB.
      await page.getByLabel('Memory (GiB)', { exact: true }).fill('64');
      await readable(page);
      const create = page.getByRole('button', { name: 'Create the database', exact: true });
      await create.click();
      const alert = page.getByRole('alert');
      await alert.getByText('edge-1', { exact: true }).waitFor();
      await alert.getByText('not enough free memory', { exact: true }).waitFor();
      await readable(page);

      await page.getByLabel('Memory (GiB)', { exact: true }).fill('1');
      await create.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'pg-factures', level: 1 }).waitFor();
      await page.getByRole('status').getByText('creating', { exact: true }).waitFor();
      // Its name is taken from now on.
      await page.goto(`/orgs/${place.organizationId}/databases/new`);
      await page.getByLabel('Name', { exact: true }).fill('pg-factures');
      await create.click();
      await alert.getByText('already has this name').waitFor();

      // Another engine, chosen with the arrows: its versions and its least memory come with it.
      await page.getByRole('radio', { name: 'PostgreSQL' }).focus();
      await page.keyboard.press('ArrowDown');
      expect(await page.getByRole('radio', { name: 'MySQL' }).isChecked()).toBe(true);
      await choose(page.getByLabel('Version', { exact: true }), { value: '8.4' });
      await page.getByText('From 0.5 to 1024').waitFor();
      await readable(page);
      await page.getByLabel('Name', { exact: true }).fill('mysql-boutique');
      await create.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'mysql-boutique', level: 1 }).waitFor();
      await page.getByText('MySQL 8.4 ·').waitFor();
    } finally {
      await context.close();
    }
  });
});
