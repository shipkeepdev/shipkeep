import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { AccessApi } from '../access/access-api';
import { DeliveryApi, type EnvironmentVolume } from '../delivery/delivery-api';
import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { IdentityRequestError } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { FR } from '../ui/fr';
import { I18n } from '../ui/i18n';

import { ApplicationVolumes } from './application-volumes';
import { type VolumeBackup, VolumeApi, type VolumeRestore } from './volume-api';
import { RESTORED_VOLUME, VOLUME_BACKUP } from './volume-backup-view.spec-helpers';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
const planned = {
  lastSucceededAt: hours(8),
  underway: false,
  level: 'current',
  schedule: {
    cron: '0 2 * * *',
    keep: 14,
    retention: 'shipkeep',
    nextRunAt: hours(-9),
    skipped: null,
  },
} as const;
const uploads: EnvironmentVolume = {
  ...DEFAULT_VOLUME,
  application: { id: 'a1', name: 'web' },
  database: null,
  project: { id: 'p1', name: 'Lumen' },
  environment: { id: 'e1', name: 'production' },
  restore: null,
  backup: planned,
};
const cache: EnvironmentVolume = {
  ...uploads,
  id: 'v2',
  name: 'cache',
  backup: { lastSucceededAt: null, underway: false, level: 'never', schedule: null },
};
const declared = [
  { name: 'uploads', path: '/srv/uploads', backup: { schedule: '0 2 * * *', pause: true } },
  { name: 'cache', path: '/srv/cache', size: '20Gi' },
];

describe('the persistent storage of an application (ADR 0038)', () => {
  let live: (() => Promise<{ items: EnvironmentVolume[] }>) | undefined;
  let stored: EnvironmentVolume[];
  let backups: Record<string, VolumeBackup[]>;
  let restores: VolumeRestore[];
  let sent: unknown[][];
  let refuse: string | null;
  let administers: boolean;

  beforeEach(() => {
    live = undefined;
    stored = [uploads, cache, { ...uploads, id: 'v9', detachedAt: hours(90) }];
    backups = { [uploads.id]: [{ ...VOLUME_BACKUP, createdAt: hours(8), endedAt: hours(7.9) }] };
    restores = [];
    sent = [];
    refuse = null;
    administers = true;
  });
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
  });

  async function open(language: 'en' | 'fr' = 'en', volumes: readonly object[] = declared) {
    const answer = () =>
      refuse
        ? Promise.reject(new IdentityRequestError(409, 0, { code: refuse }))
        : Promise.resolve();
    TestBed.configureTestingModule({
      imports: [ApplicationVolumes],
      providers: [
        provideRouter([]),
        { provide: ShellContext, useValue: { nodes: signal(null) } },
        { provide: AccessApi, useValue: { administers: () => Promise.resolve(administers) } },
        {
          provide: DeliveryApi,
          useValue: {
            environmentVolumes: () =>
              live?.() ?? Promise.resolve({ items: stored, truncated: false }),
          },
        },
        {
          provide: VolumeApi,
          useValue: {
            backups: (_environment: unknown, id: string) => Promise.resolve(backups[id] ?? []),
            leftByDeleted: () => Promise.resolve({ items: [], truncated: false }),
            restores: () => Promise.resolve(restores),
            backUp: (_environment: unknown, id: string, pause: boolean) => {
              sent.push(['backUp', id, pause]);
              return answer();
            },
            cancel: (_environment: unknown, id: string, backup: string) => {
              sent.push(['cancel', id, backup]);
              return answer();
            },
            removeBackup: (_environment: unknown, backup: string, name: string) => {
              sent.push(['remove', backup, name]);
              return answer();
            },
          },
        },
      ],
    });
    TestBed.inject(I18n).use(language);
    const fixture = TestBed.createComponent(ApplicationVolumes);
    const root = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      for (let i = 0; i < 10; i++) {
        fixture.detectChanges();
        await fixture.whenStable();
      }
    };
    fixture.componentRef.setInput('environment', environment);
    fixture.componentRef.setInput('application', {
      id: 'a1',
      name: 'web',
      running: true,
      domains: [],
    });
    fixture.componentRef.setInput('declared', volumes);
    await settle();
    const find = (label: string) =>
      [...root.querySelectorAll('button')].find(
        (one) => one.textContent.trim() === label || one.getAttribute('aria-label') === label,
      );
    return {
      fixture,
      root,
      settle,
      find,
      press: async (label: string) => {
        const button = find(label);
        if (!button) throw new Error(`no button ${label}`);
        button.click();
        await settle();
      },
      rows: () =>
        [...root.querySelectorAll('.card .grid-table:not(.th)')].map((row) =>
          row.textContent.replace(/\s+/g, ' ').trim(),
        ),
      text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    };
  }

  it('lists its volumes as the mockup does, with what each holds and its backups', async () => {
    const page = await open();
    expect(page.rows()).toEqual([
      'uploads /srv/uploads3.4 GiB of 5 GiB every day at 02:00 UTC the last one 8 h ago',
      'cache /srv/cache3.4 GiB of 5 GiB no backup',
    ]);
    // The French agrees with what it says: a backup is feminine.
    expect(FR['no backup']).toBe('aucune');
    expect(page.text()).toContain(
      'uploads, cache are local volumes: the replicas of this app stay',
    );
    expect(page.text()).toContain('Backups of uploads · 14 days');
    expect(page.text()).toContain('14 kept');
    expect(page.root.querySelector('a[href*="section=yml"]')).not.toBeNull();
    await page.press('Backups of cache');
    expect(page.text()).toContain('Backups of cache · 14 days');
    expect(page.text()).toContain(
      'This volume is not backed up: give it a backup: in shipkeep.yml',
    );
  });

  it('claims nothing before they are read, nor of one its server does not have', async () => {
    live = () => Promise.reject(new Error('down'));
    const page = await open();
    expect(page.rows()[0]).toContain('—');
    expect(page.root.querySelector('[role=alert]')?.textContent).toContain('could not be read');
    live = undefined;
    stored = [];
    await page.press('Try again');
    expect(page.root.querySelector('[role=alert]')).toBeNull();
    expect(page.rows()[0]).toContain('created at the next deployment');
    expect(page.rows()[0]).toContain('from the next deployment on');
    expect(page.find('Move to another server')).toBeUndefined();
  });

  it('says what is lost without a volume', async () => {
    const page = await open('en', []);
    expect(page.text()).toContain('No volume: what a container writes is lost');
  });

  it('backs one up now, with the pause of the file unless told otherwise', async () => {
    const page = await open();
    const pause = page.root.querySelector<HTMLInputElement>('input[type=checkbox]');
    expect(pause?.checked).toBe(true);
    await page.press('Back up now');
    pause?.click();
    await page.settle();
    await page.press('Back up now');
    expect(sent).toEqual([
      ['backUp', uploads.id, true],
      ['backUp', uploads.id, false],
    ]);
    // While one is under way, it can be given up, and no other is asked for.
    backups[uploads.id] = [
      { ...VOLUME_BACKUP, id: 'b2', state: 'copying', sizeBytes: null, endedAt: null },
      ...backups[uploads.id],
    ];
    await page.press('Back up now');
    expect(page.find('Being backed up')?.disabled).toBe(true);
    await page.press('Cancel');
    expect(sent.at(-1)).toEqual(['cancel', uploads.id, 'b2']);
  });

  it('says in French why it was refused', async () => {
    const page = await open('fr');
    refuse = 'application_deploying';
    await page.press('Sauvegarder maintenant');
    expect(page.root.querySelector('[role=alert]')?.textContent).toContain(
      'cette sauvegarde la mettrait en pause',
    );
    refuse = 'backup_target_missing';
    await page.press('Sauvegarder maintenant');
    expect(page.root.querySelector('[role=alert] a')?.getAttribute('href')).toBe(
      '/orgs/o1/integrations',
    );
    expect(page.find('Sauvegarder maintenant')?.disabled).toBe(false);
  });

  it('deletes a backup on the name of its volume, for those who may', async () => {
    const page = await open();
    await page.press('Delete');
    expect(page.text()).toContain('last good backup of this volume');
    const name = page.root.querySelector<HTMLInputElement>('#confirm-name');
    if (!name) throw new Error('missing field');
    name.value = 'uploads';
    name.dispatchEvent(new Event('input'));
    await page.settle();
    await page.press('Delete the backup');
    expect(sent).toEqual([['remove', VOLUME_BACKUP.id, 'uploads']]);
  });

  it('shows no deletion to the others', async () => {
    administers = false;
    const page = await open();
    expect(page.find('Delete')).toBeUndefined();
    expect(page.find('Restore')).toBeDefined();
  });

  it('opens the restore under its line, and the move under the table', async () => {
    const page = await open();
    await page.press('Restore');
    expect(page.root.querySelector('li #volume-restore-title')).not.toBeNull();
    await page.press('Cancel');
    expect(page.root.querySelector('#volume-restore-title')).toBeNull();
    await page.press('Move to another server');
    expect(page.root.querySelector('#volume-restore-title')?.textContent).toContain(
      'Move to another server',
    );
  });

  it('follows a restore with its deployment, and says when it changed nothing', async () => {
    restores = [{ ...RESTORED_VOLUME, state: 'restoring', endedAt: null }];
    const page = await open();
    expect(page.text()).toContain('The backups of uploads are being brought back');
    expect(page.root.querySelector('a.btn')?.getAttribute('href')).toContain(
      `deployments/${RESTORED_VOLUME.deploymentId ?? ''}`,
    );
    expect(page.find('Move to another server')?.disabled).toBe(true);
    restores = [
      { ...RESTORED_VOLUME, state: 'failed', failure: 'secret words', endedAt: hours(7 * 24 - 1) },
    ];
    page.fixture.componentRef.setInput('revision', 1);
    await page.settle();
    expect(page.text()).toContain('changed nothing.');
    expect(page.text()).not.toContain('secret words');
    // A week later, the list of deployments alone still says it.
    restores = [{ ...restores[0], endedAt: hours(7 * 24 + 1) }];
    page.fixture.componentRef.setInput('revision', 3);
    await page.settle();
    expect(page.text()).not.toContain('The restore of');
    restores = [RESTORED_VOLUME];
    page.fixture.componentRef.setInput('revision', 2);
    await page.settle();
    expect(page.text()).not.toContain('The restore of');
  });
});
