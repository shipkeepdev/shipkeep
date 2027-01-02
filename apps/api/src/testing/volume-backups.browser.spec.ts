import { Secret } from '@shipkeep/domain';
import type { Page } from 'playwright';
import { v7 as uuidv7 } from 'uuid';

import {
  BACKUP_STORAGE,
  BACKUP_TARGET_STORE,
  type BackupTargetStore,
} from '../modules/backups/application/ports';
import { PrismaUnitOfWork } from '../platform/prisma/prisma-unit-of-work';

import { choose, chosen } from './browser-select';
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

const GIB = 2 ** 30;

/** The storage section of an application in Chromium against the real API (ADR 0038, M5.3d). */
describe('backups of volumes in Chromium', () => {
  let fixture: Awaited<ReturnType<typeof browserApp>>;
  let close: (() => Promise<void>) | undefined;
  const disconnect: (() => void)[] = [];
  beforeAll(async () => {
    fixture = await browserApp([{ token: BACKUP_STORAGE, value: new MemoryBackupStorage() }]);
    close = fixture.close;
  });
  afterAll(async () => {
    for (const stop of disconnect) stop();
    await close?.();
  });
  const database = () => fixture.app.get(PrismaUnitOfWork);

  async function readable(page: Page): Promise<void> {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await accessible(page);
      expect(
        await page.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth'),
      ).toBe(true);
    }
  }

  /** An organization with two servers, a backup storage and an application that runs on the first. */
  async function application(page: Page, slug = 'atelier-volumes') {
    await page.goto('/orgs/new');
    await page.locator('#organization-name').fill('Atelier Nord');
    await page.locator('#organization-slug').fill(slug);
    await fillPrivate(page.locator('#organization-password'), FIXTURE_PASSWORD);
    await submit(page, 'Create organization', '/api/v1/organizations', 201);
    await page.getByRole('heading', { name: 'Overview', exact: true, level: 1 }).waitFor();
    const organizationId = /\/orgs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? '';
    const enroll = (name: string) =>
      enrollTestNode(
        { app: fixture.app, organizationId, actors: { owner: { id: uuidv7() } } },
        {
          name,
          facts: {
            hostname: `${name}.example.com`,
            architecture: 'amd64',
            cpu_count: 4,
            memory_bytes: 8 * GIB,
            disk_bytes: 100 * GIB,
            disk_free_bytes: 80 * GIB,
          },
        },
      );
    const nodeId = await enroll('edge-1');
    disconnect.push(keepConnected(fixture.app, organizationId, [nodeId, await enroll('edge-2')]));
    const scope = { organizationId, projectId: uuidv7(), environmentId: uuidv7() };
    const [applicationId, releaseId, now] = [uuidv7(), uuidv7(), new Date()];
    const times = { createdAt: now, updatedAt: now };
    const config = {
      version: 1,
      name: 'files',
      build: { type: 'image', image: 'nginx' },
      run: { port: 80 },
      domains: ['files.example.com'],
      volumes: [
        { name: 'uploads', path: '/srv/uploads', backup: { schedule: '0 2 * * *', pause: true } },
        { name: 'cache', path: '/srv/cache' },
      ],
    };
    const configSha = 'a'.repeat(64);
    const volumes = { uploads: uuidv7(), cache: uuidv7() };
    const targetId = await database().runTenant(organizationId, async () => {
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
      await client.application.create({
        data: {
          id: applicationId,
          ...scope,
          name: 'files',
          source: 'image',
          config,
          configSha,
          ...times,
        },
      });
      const release = { organizationId, applicationId, number: 1, image: 'nginx', config };
      await client.release.create({
        data: {
          id: releaseId,
          ...release,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          configSha,
          createdAt: now,
        },
      });
      await client.deployment.create({
        data: {
          id: uuidv7(),
          organizationId,
          applicationId,
          releaseId,
          state: 'succeeded',
          planBuild: false,
          planRelease: false,
          planRecreate: true,
          planStop: false,
          trigger: 'manual',
          startedAt: now,
          finishedAt: now,
          updatedAt: now,
        },
      });
      await client.allocation.create({
        data: {
          id: uuidv7(),
          organizationId,
          applicationId,
          releaseId,
          nodeId,
          replica: 0,
          container: `sk-files-${applicationId.slice(-12)}-r1-0`,
          port: 80,
          cpuMillis: 500,
          memoryBytes: BigInt(GIB / 2),
          state: 'placed',
          ...times,
        },
      });
      for (const [name, id] of Object.entries(volumes))
        await client.volume.create({
          data: {
            id,
            ...scope,
            applicationId,
            nodeId,
            name,
            dockerName: `sk-vol-${applicationId.slice(-12)}-${name}`,
            sizeBytes: BigInt(5 * GIB),
            usedBytes: BigInt(GIB),
            measuredAt: now,
            madeAt: now,
            ...times,
          },
        });
      const target = await fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE).insert(
        organizationId,
        {
          name: 'backups-par',
          endpoint: 'https://s3.example.com',
          region: 'fr-par',
          bucket: 'atelier-nord-backups',
          prefix: '',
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
        now,
      );
      return target.id;
    });
    return { ...scope, applicationId, volumes, targetId };
  }

  it('backs one up, deletes a backup, restores another and prepares a move, from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'backs-up-volumes@example.com');
      const { organizationId, projectId, environmentId, applicationId, volumes } =
        await application(page);
      const home = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}/applications/${applicationId}`;
      const storage = `${home}?tab=config&section=storage`;
      const enter = async (name: string | RegExp) => {
        await page.getByRole('button', { name, exact: true }).first().focus();
        await page.keyboard.press('Enter');
      };
      const ended = () =>
        database().runTenant(organizationId, () =>
          database().client.backup.updateMany({
            where: { endedAt: null },
            data: {
              state: 'succeeded',
              uploadId: 'upload-fixture',
              sizeBytes: BigInt(GIB),
              sha256: 'a'.repeat(64),
              parts: 64,
              endedAt: new Date(),
            },
          }),
        );
      await page.goto(storage);
      await page.getByRole('heading', { name: 'Backups of uploads · 14 days' }).waitFor();
      await page.getByText('from the next deployment on', { exact: true }).first().waitFor();
      await readable(page);

      // As the file says: with the pause.
      const pause = page.getByRole('checkbox', { name: /^Pause the app while/ });
      expect(await pause.isChecked()).toBe(true);
      await pause.focus();
      await page.keyboard.press('Space');
      await enter('Back up now');
      await page.getByRole('button', { name: 'Being backed up', exact: true }).waitFor();
      await readable(page);
      const [made] = await database().runTenant(organizationId, () =>
        database().client.backup.findMany(),
      );
      expect(made).toMatchObject({ subject: 'volume', volumeId: volumes.uploads, pause: false });
      await ended();
      await page.getByText('stored, encrypted', { exact: true }).waitFor();
      await enter('Back up now');
      await page.getByRole('button', { name: 'Being backed up', exact: true }).waitFor();
      await ended();
      const history = page.getByRole('list', { name: 'Backups', exact: true });
      await expect.poll(() => history.getByRole('listitem').count()).toBe(2);
      await expect
        .poll(() => history.getByText('stored, encrypted').count(), { timeout: 15_000 })
        .toBe(2);

      await enter(/^Delete the backup of /);
      const dialog = page.getByRole('alertdialog');
      await readable(page);
      await dialog.getByRole('textbox', { name: 'Volume name' }).fill('uploads');
      await dialog.locator('button[type=submit]:enabled').waitFor();
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'detached' });
      await expect.poll(() => history.getByRole('listitem').count()).toBe(1);

      // Another server takes every volume, and one has no backup.
      await enter('Move to another server');
      const move = page.getByRole('region', { name: 'Move to another server', exact: true });
      await choose(move.getByRole('combobox', { name: 'Server' }), { label: 'edge-2' });
      await move
        .getByText('there is none yet of: cache. Back up first.', { exact: false })
        .waitFor();
      await move.getByText('files.example.com', { exact: false }).waitFor();
      await readable(page);
      await move.getByRole('button', { name: 'Back up now', exact: true }).focus();
      await page.keyboard.press('Enter');
      await move.getByText('The app can move once it has ended.', { exact: false }).waitFor();
      await ended();
      // It is chosen as soon as it can be, and the name is all that lacks.
      await expect
        .poll(() => chosen(move.getByRole('combobox', { name: 'Volume cache' })), {
          timeout: 15_000,
        })
        .not.toBe('');
      await move.getByRole('textbox', { name: /^Type this name to confirm/ }).fill('files');
      expect(await move.getByRole('button', { name: 'Move the app' }).isEnabled()).toBe(true);
      await readable(page);
      await page.keyboard.press('Escape');
      await move.waitFor({ state: 'detached' });

      await enter(/^Restore the backup of /);
      const panel = page.getByRole('region', { name: 'Restoring', exact: true });
      await panel.getByText('visitors see its maintenance page', { exact: false }).waitFor();
      await readable(page);
      await panel.getByRole('textbox', { name: /^Type this name to confirm/ }).fill('files');
      await panel.locator('button[type=submit]:enabled').waitFor();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'Deployment #2', level: 1 }).waitFor();
      await page.goto(storage);
      await page
        .getByRole('status')
        .getByText('are being brought back into new volumes', { exact: false })
        .waitFor();
      await readable(page);

      // What a deleted volume left is listed with what deleted databases did.
      await database().runTenant(organizationId, () =>
        database().client.backup.updateMany({ data: { volumeId: null, applicationId: null } }),
      );
      await page.goto(`/orgs/${organizationId}/databases?tab=deleted`);
      await page
        .getByRole('heading', { name: 'Backups of deleted databases and volumes' })
        .waitFor();
      await enter('Backups of files · uploads');
      await page.getByText('can take one of them back', { exact: false }).waitFor();
      await readable(page);
    } finally {
      await context.close();
    }
  });

  // ADR 0045: the same services in three views, and a simulation that stops nothing.
  it('shows an environment on a map, and what would go with its server, from the keyboard', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'reads-the-map@example.com');
      const { organizationId, projectId, environmentId, applicationId } = await application(
        page,
        'atelier-map',
      );
      const home = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}`;
      const enter = async (name: string | RegExp) => {
        await page.getByRole('button', { name, exact: true }).first().focus();
        await page.keyboard.press('Enter');
      };
      await page.goto(home);
      const map = page.locator('sk-map-canvas');
      await map.getByText('files.example.com').waitFor();
      await readable(page);

      // Picked by its name, moved with an arrow, and still there after a reload.
      await enter('files');
      const panel = page.locator('sk-service-panel');
      await panel.getByText('uploads').waitFor();
      await accessible(page);
      const card = map.locator('sk-service-card');
      const before = await card.evaluate((one) => (one as HTMLElement).style.top);
      await enter('Move');
      await enter('Move down');
      await expect
        .poll(() => card.evaluate((one) => (one as HTMLElement).style.top))
        .not.toBe(before);
      const after = await card.evaluate((one) => (one as HTMLElement).style.top);
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      await page.reload();
      await map.getByText('files.example.com').waitFor();
      expect(await card.evaluate((one) => (one as HTMLElement).style.top)).toBe(after);
      await enter('Tidy up');
      await expect.poll(() => card.evaluate((one) => (one as HTMLElement).style.top)).toBe(before);

      // Without its server its address goes, and so does what nobody backed up.
      await enter('What if a server fails?');
      await page.getByText('1 address out of 1 no longer answers').waitFor();
      const loss = page.locator('sk-server-loss-panel');
      await loss.getByText('What would be lost').waitFor();
      await readable(page);
      for (const view of ['Cards', 'List', 'Map']) {
        await enter(view);
        await page.getByRole('button', { name: view, pressed: true }).waitFor();
        await readable(page);
      }
      await enter('Leave the simulation');
      await loss.waitFor({ state: 'detached' });

      // On a phone its name opens its page.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('sk-map-rails').waitFor();
      await readable(page);
      await page.getByRole('link', { name: 'files', exact: true }).first().focus();
      await page.keyboard.press('Enter');
      await page.waitForURL(`**${home}/applications/${applicationId}`);
    } finally {
      await context.close();
    }
  });

  // ADR 0038, sections 6 to 8, make no difference between a database and a volume.
  it('says everywhere how late its backups are, and offers one before its data goes', async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    try {
      await createAccount(page, fixture.messages, 'warned-of-volumes@example.com');
      const { organizationId, projectId, environmentId, applicationId, volumes, targetId } =
        await application(page, 'atelier-warned');
      const scope = { organizationId, projectId, environmentId };
      const before = (hours: number) => new Date(Date.now() - hours * 3_600_000);
      const enter = async (name: string | RegExp) => {
        await page.getByRole('button', { name, exact: true }).first().focus();
        await page.keyboard.press('Enter');
      };
      const ended = () =>
        database().runTenant(organizationId, () =>
          database().client.backup.updateMany({
            where: { endedAt: null },
            data: {
              state: 'succeeded',
              uploadId: 'upload-fixture',
              sizeBytes: BigInt(GIB),
              sha256: 'a'.repeat(64),
              parts: 64,
              endedAt: new Date(),
            },
          }),
        );
      await database().runTenant(organizationId, async () => {
        const { client } = database();
        await client.backupSchedule.create({
          data: {
            id: uuidv7(),
            ...scope,
            volumeId: volumes.uploads,
            cron: '0 2 * * *',
            keep: 14,
            createdAt: before(200),
            setAt: before(200),
          },
        });
        await client.backup.create({
          data: {
            id: uuidv7(),
            ...scope,
            subject: 'volume',
            applicationId,
            applicationName: 'files',
            volumeId: volumes.uploads,
            volumeName: 'uploads',
            diskBytes: BigInt(5 * GIB),
            targetId,
            endpoint: 'https://s3.example.com',
            bucket: 'atelier-nord-backups',
            objectKey: `volumes/${volumes.uploads}/fixture.tar.age`,
            state: 'succeeded',
            attempt: 1,
            uploadId: 'upload-fixture',
            secretEnc: Buffer.from('fake ciphertext'),
            partSizeBytes: 16 * 2 ** 20,
            sizeBytes: BigInt(GIB),
            sha256: 'a'.repeat(64),
            parts: 64,
            createdAt: before(80),
            updatedAt: before(80),
            endedAt: before(80),
          },
        });
      });

      await page.goto(`/orgs/${organizationId}`);
      const alerts = page.getByRole('region', { name: 'Open alerts', exact: true });
      await alerts.getByText('files · uploads: backup late', { exact: true }).waitFor();
      await alerts.getByText('Client Lumen · production · the last one 3 d ago').waitFor();
      await page.getByRole('listitem').filter({ hasText: 'Backups' }).getByText('1 late').waitFor();
      await readable(page);

      await page.goto(`/orgs/${organizationId}/servers`);
      await page.getByRole('link', { name: 'edge-1', exact: true }).click();
      await page.getByRole('link', { name: 'Danger zone' }).click();
      await enter('Remove edge-1');
      const dialog = page.getByRole('alertdialog');
      await dialog.getByText('Last good backup: 3 d ago.', { exact: true }).waitFor();
      await dialog.getByText('1 good backup stays in the bucket atelier-nord-backups.').waitFor();
      await dialog
        .getByText('It is not backed up: its data is lost with the server.', { exact: true })
        .waitFor();
      await readable(page);
      await page.keyboard.press('Escape');

      const home = `/orgs/${organizationId}/projects/${projectId}/environments/${environmentId}`;
      await page.goto(`${home}/applications/${applicationId}?tab=config&section=storage`);
      await enter(/^Restore the backup of /);
      const panel = page.getByRole('region', { name: 'Restoring', exact: true });
      await panel.getByText('Last good backup of uploads: 3 d ago.', { exact: true }).waitFor();
      await panel.getByRole('textbox', { name: /^Type this name to confirm/ }).fill('files');
      await readable(page);
      await panel.getByRole('button', { name: 'Back it up first', exact: true }).focus();
      await page.keyboard.press('Enter');
      await panel
        .getByText('The restore can be asked once it has ended.', { exact: false })
        .waitFor();
      expect(await panel.getByRole('button', { name: 'Restore in place' }).isEnabled()).toBe(false);
      await ended();
      await panel
        .getByText('Last good backup of uploads: just now.', { exact: true })
        .waitFor({ timeout: 15_000 });
      expect(await panel.getByRole('button', { name: 'Restore in place' }).isEnabled()).toBe(true);

      // Its entry left the configuration: the files wait for someone to delete them.
      await database().runTenant(organizationId, () =>
        database().client.volume.update({
          where: { id: volumes.cache },
          data: { detachedAt: new Date() },
        }),
      );
      await page.goto(home);
      await enter('Delete files · cache');
      await dialog.getByText('and nothing can bring them back', { exact: false }).waitFor();
      await dialog.getByRole('textbox', { name: 'Volume name' }).fill('cache');
      await readable(page);
      await dialog.getByRole('button', { name: 'Back it up first', exact: true }).focus();
      await page.keyboard.press('Enter');
      await dialog
        .getByText('The files can be deleted once it has ended.', { exact: false })
        .waitFor();
      expect(await dialog.locator('button[type=submit]').isEnabled()).toBe(false);
      await readable(page);
      await ended();
      await dialog
        .getByText('Its last good backup is from just now', { exact: false })
        .waitFor({ timeout: 15_000 });
      await dialog.getByText('1 good backup stays in the bucket atelier-nord-backups.').waitFor();
      await readable(page);
      await dialog.locator('button[type=submit]:enabled').waitFor();

      // What outlives the organization is said before the password is asked.
      await page.goto(`/orgs/${organizationId}/organization?section=danger`);
      await expect
        .poll(() => page.getByRole('button', { name: 'Delete', exact: true }).isEnabled())
        .toBe(true);
      await enter('Delete');
      await dialog.getByText('only the recovery key of each storage', { exact: false }).waitFor();
      await dialog.getByRole('listitem').getByText('atelier-nord-backups').waitFor();
      expect(await dialog.getByRole('listitem').innerText()).toContain('backups-par');
      expect(await page.locator('input[type=password]').count()).toBe(0);
      await readable(page);
    } finally {
      await context.close();
    }
  });
});
