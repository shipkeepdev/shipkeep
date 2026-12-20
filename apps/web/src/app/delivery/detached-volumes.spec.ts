import { TestBed } from '@angular/core/testing';

import { type VolumeBackup, VolumeApi } from '../data/volume-api';
import { VOLUME_BACKUP } from '../data/volume-backup-view.spec-helpers';
import { IdentityRequestError } from '../identity/identity-api';
import { FR } from '../ui/fr';
import { I18n } from '../ui/i18n';

import { DeliveryApi, type EnvironmentVolume } from './delivery-api';
import { DetachedVolumes, REFUSED, restoreText } from './detached-volumes';
import { DEFAULT_VOLUME } from './volume-view.spec-helpers';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const exports: EnvironmentVolume = {
  ...DEFAULT_VOLUME,
  id: 'v1',
  name: 'exports',
  detachedAt: '2026-12-18T10:00:00Z',
  application: null,
  database: null,
  restore: null,
  project: { id: 'p1', name: 'Lumen' },
  environment: { id: 'e1', name: 'production' },
  backup: null,
};
const used: EnvironmentVolume = {
  ...exports,
  id: 'v2',
  name: 'uploads',
  detachedAt: null,
  application: { id: 'a1', name: 'web' },
};
const requested = { state: 'requested', askedAt: '2026-12-19T10:00:00Z', reason: null } as const;

describe('the volumes nothing uses (ADR 0038, section 8)', () => {
  let items: readonly EnvironmentVolume[];
  let read: () => Promise<{ items: EnvironmentVolume[]; truncated: boolean }>;
  let answer: () => Promise<string | null>;
  let sent: string[];
  let backups: readonly VolumeBackup[];
  let refused: string | null;

  beforeEach(() => {
    backups = [];
    refused = null;
    items = [exports, used];
    read = () => Promise.resolve({ items: [...items], truncated: false });
    answer = () => Promise.resolve('action');
    sent = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem('shipkeep-lang');
  });

  async function open(language: 'en' | 'fr' = 'en') {
    const reads = vi.fn(() => read());
    TestBed.configureTestingModule({
      imports: [DetachedVolumes],
      providers: [
        {
          provide: DeliveryApi,
          useValue: {
            environmentVolumes: reads,
            confirmVolumeRemoval: (_organizationId: string, id: string, name: string) => {
              sent.push(`confirm ${id} ${name}`);
              return Promise.resolve('token');
            },
            removeVolume: (_environment: unknown, id: string, confirmation: string) => {
              sent.push(`remove ${id} ${confirmation}`);
              return answer();
            },
          },
        },
        {
          provide: VolumeApi,
          useValue: {
            backups: () => Promise.resolve(backups),
            backUp: (_environment: unknown, id: string) => {
              sent.push(`back up ${id}`);
              return refused
                ? Promise.reject(new IdentityRequestError(409, 0, { code: refused }))
                : Promise.resolve();
            },
          },
        },
      ],
    });
    TestBed.inject(I18n).use(language);
    const fixture = TestBed.createComponent(DetachedVolumes);
    fixture.componentRef.setInput('environment', environment);
    const root = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      for (let i = 0; i < 8; i++) {
        fixture.detectChanges();
        await Promise.resolve();
      }
      fixture.detectChanges();
    };
    const press = async (label: string) => {
      const button = [...root.querySelectorAll('button')].find(
        (one) => one.textContent.trim() === label,
      );
      if (!button) throw new Error(`no button ${label}`);
      button.click();
      await settle();
    };
    await settle();
    return {
      root,
      reads,
      settle,
      press,
      text: () => root.textContent.replace(/\s+/g, ' ').trim(),
      confirm: async (action: string) => {
        const input = root.querySelector<HTMLInputElement>('#confirm-name');
        if (!input) throw new Error('no confirmation field');
        input.value = 'exports';
        input.dispatchEvent(new Event('input'));
        await settle();
        await press(action);
      },
    };
  }

  it('lists only them, with their size, server and since when', async () => {
    const page = await open();
    expect(page.root.querySelectorAll('li')).toHaveLength(1);
    for (const part of ['exports', '3.4 GiB of 5 GiB', 'edge-1', 'Dec 18, 2026'])
      expect(page.text()).toContain(part);
  });

  it('shows nothing when every volume is used', async () => {
    items = [used];
    expect((await open()).text()).toBe('');
  });

  it('deletes the files once the name is typed, and follows it until they are gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const page = await open();
    await page.press('Delete');
    expect(page.text()).toContain('deleted from edge-1, and nothing can bring them back');
    items = [{ ...exports, removal: requested }, used];
    await page.confirm('Delete the files');
    expect(sent).toEqual(['confirm v1 exports', 'remove v1 token']);
    expect(page.root.querySelector('[role=alertdialog]')).toBeNull();
    expect(page.text()).toContain('deleting');
    expect(page.root.querySelector('li button')).toBeNull();
    items = [used];
    vi.advanceTimersByTime(4000);
    await page.settle();
    expect(page.root.querySelector('[role=status]')?.textContent).toContain(
      'The files of exports are deleted.',
    );
    expect(page.root.querySelector('li')).toBeNull();
    // Nothing is followed any more.
    const reads = page.reads.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(page.reads).toHaveBeenCalledTimes(reads);
  });

  it('says why a deletion failed, and can ask again', async () => {
    items = [{ ...exports, removal: { ...requested, state: 'failed', reason: 'volume_in_use' } }];
    const page = await open();
    expect(page.text()).toContain('not deleted: volume used by a container');
    await page.press('Delete');
    await page.confirm('Delete the files');
    expect(sent).toHaveLength(2);
  });

  it('says that the files stay when their server was removed', async () => {
    items = [{ ...exports, serverRemoved: true }];
    const page = await open();
    expect(page.text()).toContain('server removed');
    await page.press('Delete');
    expect(page.text()).toContain('the files stay on the disk of edge-1');
    expect(page.text()).not.toContain('nothing can bring them back');
    answer = () => Promise.resolve(null);
    items = [];
    await page.confirm('Remove the entry');
    expect(page.root.querySelector('[role=status]')?.textContent).toContain(
      'The entry of exports is removed. Its files stay on the disk of edge-1.',
    );
  });

  it('says that an application still there would use the files again', async () => {
    items = [{ ...exports, application: { id: 'a1', name: 'web' } }];
    const page = await open();
    await page.press('Delete');
    expect(page.text()).toContain('If web names this volume again');
  });

  it('says what a restore has to do with one, and what only that one still holds', async () => {
    const at = '2026-12-19T10:00:00Z';
    const of = (what: 'fills' | 'failed' | 'replaced', id: string) => ({
      ...exports,
      id,
      name: `data-${what}`,
      restore: { what, backupId: 'b1', at },
    });
    items = [of('replaced', 'v1'), of('failed', 'v4'), of('fills', 'v5')];
    const page = await open();
    const rows = [...page.root.querySelectorAll('li')].map((row) => row.textContent);
    expect(rows[0]).toContain('What its database held before it was restored on');
    expect(rows[1]).toContain('Left by a restore that failed on');
    // Nothing can be asked of the one it writes to.
    expect(rows[2]).toContain('A restore writes to it now');
    expect(page.root.querySelectorAll('li button')).toHaveLength(2);
    await page.press('Delete');
    expect(page.text()).toContain('what was written after that backup is nowhere else');
    for (const volume of items) expect(FR[restoreText(volume)?.t ?? '']).toBeTruthy();
    expect(restoreText(exports)).toBeNull();
  });

  describe('a last backup before the files go', () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const standing = (lastSucceededAt: string | null, underway = false) =>
      ({ lastSucceededAt, underway, level: 'unscheduled', schedule: null }) as const;
    const button = (page: Awaited<ReturnType<typeof open>>, label: string) =>
      [...page.root.querySelectorAll('button')].find((one) => one.textContent.trim() === label);

    it('says how old the last one is and how many stay, then waits for the one asked', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      items = [{ ...exports, backup: standing(ago(50)) }];
      backups = [VOLUME_BACKUP, { ...VOLUME_BACKUP, id: 'b2' }];
      const page = await open();
      await page.press('Delete');
      expect(page.text()).toContain('Its last good backup is from 2 d ago: what was written since');
      expect(page.text()).not.toContain('nothing can bring them back');
      expect(page.text()).toContain('2 good backups stay in the bucket atelier-nord-backups.');
      const name = page.root.querySelector<HTMLInputElement>('#confirm-name');
      if (!name) throw new Error('no confirmation field');
      name.value = 'exports';
      name.dispatchEvent(new Event('input'));
      await page.settle();
      expect(button(page, 'Delete the files')?.disabled).toBe(false);

      items = [{ ...exports, backup: standing(ago(50), true) }];
      backups = [{ ...VOLUME_BACKUP, id: 'b3', state: 'copying', endedAt: null }, ...backups];
      await page.press('Back it up first');
      expect(sent).toEqual(['back up v1']);
      expect(page.root.querySelector('[role=alertdialog] [role=status]')?.textContent).toContain(
        'The files can be deleted once it has ended.',
      );
      expect(button(page, 'Delete the files')?.disabled).toBe(true);
      expect(button(page, 'Back it up first')).toBeUndefined();

      items = [{ ...exports, backup: standing(ago(0)) }];
      backups = backups.map((backup) => ({ ...backup, state: 'succeeded' }));
      vi.advanceTimersByTime(4000);
      await page.settle();
      expect(page.text()).toContain('Its last good backup is from just now');
      expect(page.text()).toContain('3 good backups stay');
      // The name typed before is still there.
      expect(button(page, 'Delete the files')?.disabled).toBe(false);
    });

    it('offers one of a volume that has none, and says why it was not made', async () => {
      items = [{ ...exports, backup: standing(null) }];
      const page = await open();
      await page.press('Delete');
      expect(page.text()).toContain('and nothing can bring them back');
      refused = 'backup_target_missing';
      await page.press('Back it up first');
      const why = () => page.root.querySelector('[role=alertdialog] [role=alert]')?.textContent;
      expect(why()).toContain('This organization has no backup storage yet.');
      // The next one was asked, and failed.
      refused = null;
      backups = [
        {
          ...VOLUME_BACKUP,
          state: 'failed',
          failure: { reason: 'storage_full', message: 'secret' },
        },
      ];
      await page.press('Back it up first');
      expect(sent).toHaveLength(2);
      expect(why()).toContain('The last backup failed.');
      expect(why()).toContain('There is no space left in the bucket.');
      expect(button(page, 'Back it up first')?.disabled).toBe(false);
    });

    it('offers none of what no server can copy, and still says how many stay', async () => {
      items = [{ ...exports, serverRemoved: true, backup: standing(ago(50)) }];
      backups = [VOLUME_BACKUP];
      const page = await open();
      await page.press('Delete');
      expect(button(page, 'Back it up first')).toBeUndefined();
      expect(page.text()).toContain('1 good backup stays in the bucket atelier-nord-backups.');
    });

    it('offers none of what a database held: a copy of its files alone is no backup', async () => {
      items = [{ ...exports, database: { id: 'd1', name: 'orders' } }];
      const page = await open();
      await page.press('Delete');
      expect(page.text()).toContain('nothing can bring them back');
      expect(button(page, 'Back it up first')).toBeUndefined();
    });
  });

  it('gives each refusal in words, in French too, and reads the list again', async () => {
    const page = await open('fr');
    for (const [code, text] of Object.entries(REFUSED)) {
      answer = () => Promise.reject(new IdentityRequestError(409, 0, { code }));
      const reads = page.reads.mock.calls.length;
      await page.press('Supprimer');
      await page.confirm('Supprimer les fichiers');
      expect(FR[text], code).toBeTruthy();
      const said = page.root.querySelector('[role=alert]')?.textContent;
      expect(said).toContain(TestBed.inject(I18n).t(text));
      expect(page.root.querySelector('[role=alertdialog]')).toBeNull();
      expect(page.reads.mock.calls.length).toBeGreaterThan(reads);
    }
  });

  it('never lets a volume left behind vanish from view', async () => {
    read = () => Promise.reject(new Error('down'));
    const page = await open();
    expect(page.root.querySelector('[role=alert]')?.textContent).toContain('could not be read');
    read = () => Promise.resolve({ items: [...items], truncated: true });
    await page.press('Try again');
    expect(page.root.querySelector('[role=alert]')).toBeNull();
    expect(page.text()).toContain('Only the 200 fullest volumes are listed.');
  });
});
