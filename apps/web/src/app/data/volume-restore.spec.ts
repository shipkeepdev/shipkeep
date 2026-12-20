import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { AccessApi } from '../access/access-api';
import { type EnvironmentVolume } from '../delivery/delivery-api';
import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { IdentityRequestError } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { type VolumeBackup, VolumeApi } from './volume-api';
import { VOLUME_BACKUP } from './volume-backup-view.spec-helpers';
import { VolumeRestore } from './volume-restore';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const uploads: EnvironmentVolume = {
  ...DEFAULT_VOLUME,
  application: { id: 'a1', name: 'web' },
  database: null,
  project: { id: 'p1', name: 'Lumen' },
  environment: { id: 'e1', name: 'production' },
  restore: null,
  backup: null,
};
const cache: EnvironmentVolume = { ...uploads, id: 'v2', name: 'cache' };
const of = (id: string, volume: EnvironmentVolume, over: Partial<VolumeBackup> = {}) => ({
  ...VOLUME_BACKUP,
  id,
  volumeId: volume.id,
  volumeName: volume.name,
  ...over,
});
const application = { id: 'a1', name: 'web', running: true, domains: ['shop.example.com'] };

describe('restoring the volumes of an application (ADR 0038, section 7)', () => {
  let sent: unknown[][];
  let refuse: string | null;
  let administers: boolean;
  let own: string;
  let stored: Record<string, VolumeBackup[]>;

  beforeEach(() => {
    sent = [];
    refuse = null;
    administers = true;
    own = 'ready';
    stored = {
      [uploads.id]: [of('u2', uploads), of('u1', uploads), of('u0', uploads, { state: 'failed' })],
      v2: [of('c1', cache)],
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem('shipkeep-lang');
    document.body.replaceChildren();
  });

  async function open(
    backup: VolumeBackup | null,
    volumes: readonly EnvironmentVolume[] = [uploads, cache],
    language: 'en' | 'fr' = 'en',
  ) {
    const nodes = signal([
      { id: uploads.nodeId, name: uploads.nodeName, status: own, facts: {} },
      { id: 's2', name: 'srv-fra-1', status: 'ready', facts: {} },
    ]);
    TestBed.configureTestingModule({
      imports: [VolumeRestore],
      providers: [
        provideRouter([]),
        { provide: ShellContext, useValue: { nodes } },
        { provide: AccessApi, useValue: { administers: () => Promise.resolve(administers) } },
        {
          provide: VolumeApi,
          useValue: {
            backups: (_environment: unknown, id: string) => Promise.resolve(stored[id] ?? []),
            leftByDeleted: () =>
              Promise.resolve({
                items: [of('old', uploads, { volumeId: null, applicationName: 'old-web' })],
                truncated: false,
              }),
            backUp: (_environment: unknown, id: string, pause?: boolean) => {
              sent.push([id, pause]);
              return Promise.resolve();
            },
            restore: (...asked: unknown[]) => {
              sent.push(asked.slice(1));
              return refuse
                ? Promise.reject(new IdentityRequestError(409, 0, { code: refuse }))
                : Promise.resolve({ deployment: { id: 'd9' }, restores: [] });
            },
          },
        },
      ],
    });
    TestBed.inject(I18n).use(language);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(VolumeRestore);
    const root = fixture.nativeElement as HTMLElement;
    document.body.append(root);
    const settle = async () => {
      for (let i = 0; i < 8; i++) {
        fixture.detectChanges();
        await fixture.whenStable();
      }
    };
    const set = async (inputs: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(inputs))
        fixture.componentRef.setInput(name, value);
      await settle();
    };
    await set({ environment, application, volumes, backup });
    const find = (label: string) =>
      [...root.querySelectorAll('button')].find((one) => one.textContent.trim() === label);
    const write = async (id: string, value: string) => {
      const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`);
      if (!field) throw new Error(`no field ${id}`);
      field.value = value;
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input'));
      await settle();
    };
    return {
      root,
      set,
      settle,
      find,
      write,
      navigate,
      press: async (label: string) => {
        find(label)?.click();
        await settle();
      },
      value: (id: string) => root.querySelector<HTMLSelectElement>(`#${id}`)?.value,
      text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    };
  }

  it('restores the volume it was opened from, and leaves the others as they are', async () => {
    const panel = await open(of('u1', uploads));
    expect(panel.value('restore-of-uploads')).toBe('u1');
    expect(panel.value('restore-of-cache')).toBe('');
    // One that failed holds nothing; one that a deleted volume left is offered apart.
    expect(
      [...panel.root.querySelectorAll('#restore-of-uploads option')].map((one) =>
        one.getAttribute('value'),
      ),
    ).toEqual(['', 'u2', 'u1', 'old']);
    for (const part of [
      'What the app wrote since is no longer used',
      'visitors see its maintenance page meanwhile',
      'Cancelling that one gives the restore up',
    ])
      expect(panel.text()).toContain(part);
    expect(panel.text()).not.toContain('DNS');
    await panel.write('volume-restore-name', 'we');
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    await panel.write('volume-restore-name', 'web');
    // The list of volumes is read again meanwhile: what was chosen stays.
    await panel.set({ volumes: [{ ...uploads }, { ...cache }] });
    await panel.press('Restore in place');
    expect(sent).toEqual([['a1', 'web', { volumes: [{ name: 'uploads', backupId: 'u1' }] }]]);
    expect(panel.navigate.mock.calls[0]?.[0]).toEqual([
      ...['/orgs', 'o1', 'projects', 'p1', 'environments', 'e1'],
      ...['applications', 'a1', 'deployments', 'd9'],
    ]);
  });

  it('proposes a last backup of what it replaces, and waits for it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const ended = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    stored[uploads.id] = [of('u2', uploads, { endedAt: ended(30) }), of('u1', uploads)];
    stored['v2'] = [];
    const panel = await open(of('u1', uploads));
    await panel.write('volume-restore-name', 'web');
    expect(panel.text()).toContain('Last good backup of uploads: 30 h ago.');
    // What stays as it is loses nothing.
    expect(panel.text()).not.toContain('cache was never backed up');
    const going = of('u3', uploads, { state: 'copying', endedAt: null });
    stored[uploads.id] = [going, ...stored[uploads.id]];
    await panel.press('Back it up first');
    expect(sent).toEqual([[uploads.id, undefined]]);
    expect(panel.text()).toContain('The restore can be asked once it has ended.');
    expect(panel.find('Back it up first')).toBeUndefined();
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    stored[uploads.id] = [
      { ...going, state: 'succeeded', endedAt: ended(0) },
      ...stored[uploads.id].slice(1),
    ];
    vi.advanceTimersByTime(3000);
    await panel.settle();
    expect(panel.text()).toContain('Last good backup of uploads: just now.');
    // The backup chosen is still the one that is restored.
    await panel.press('Restore in place');
    expect(sent.at(-1)?.[2]).toEqual({ volumes: [{ name: 'uploads', backupId: 'u1' }] });
  });

  it('offers it for each volume of an app that moves, and none its server cannot make', async () => {
    const panel = await open(null);
    await panel.write('volume-restore-server', 's2');
    expect(panel.text()).toContain('Last good backup of uploads');
    expect(panel.text()).toContain('Last good backup of cache');
    await panel.press('Back them up first');
    expect(sent).toEqual([
      [uploads.id, undefined],
      ['v2', undefined],
    ]);
    await panel.set({
      volumes: [
        { ...uploads, serverRemoved: true },
        { ...cache, serverRemoved: true },
      ],
    });
    expect(panel.text()).not.toContain('Last good backup of');
    expect(panel.find('Back them up first')).toBeUndefined();
  });

  it('moves the app with a backup of every volume, and names the domains to point at it', async () => {
    const panel = await open(null);
    expect(panel.root.querySelector('h3')?.textContent).toContain('Move to another server');
    expect(panel.text()).toContain('stop the app, back its volumes up, then move it');
    expect(panel.text()).toContain('{domains}'.replace('{domains}', 'shop.example.com'));
    await panel.write('volume-restore-name', 'web');
    // Its own server is no choice here.
    expect(panel.root.querySelector('#volume-restore-server option')?.textContent.trim()).toBe(
      'Choose a server',
    );
    expect(panel.find('Move the app')?.disabled).toBe(true);
    await panel.write('volume-restore-server', 's2');
    await panel.press('Move the app');
    expect(sent[0]?.[2]).toEqual({
      serverId: 's2',
      volumes: [
        { name: 'uploads', backupId: 'u2' },
        { name: 'cache', backupId: 'c1' },
      ],
    });
  });

  it('takes the latest of the others once another server is chosen, and says which has none', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    stored['v2'] = [];
    const panel = await open(of('u1', uploads));
    await panel.write('volume-restore-name', 'web');
    await panel.write('volume-restore-server', 's2');
    expect(panel.value('restore-of-uploads')).toBe('u1');
    expect(panel.text()).toContain('there is none yet of: cache. Back up first.');
    expect(panel.find('Move the app')?.disabled).toBe(true);
    stored['v2'] = [of('c2', cache, { state: 'copying', endedAt: null })];
    await panel.press('Back up now');
    // With the pause its configuration asks for, whatever that is.
    expect(sent).toEqual([['v2', undefined]]);
    expect(panel.text()).toContain('A backup of cache is under way. The app can move once it');
    expect(panel.find('Back up now')).toBeUndefined();
    stored['v2'] = [of('c2', cache)];
    vi.advanceTimersByTime(3000);
    await panel.settle();
    expect(panel.value('restore-of-cache')).toBe('c2');
    expect(panel.value('restore-of-uploads')).toBe('u1');
    expect(panel.find('Move the app')?.disabled).toBe(false);
    await panel.write('volume-restore-server', '');
    expect(panel.text()).not.toContain('On another server');
    expect(panel.find('Restore in place')?.disabled).toBe(false);
  });

  it('leaves to the person what only a deleted volume left', async () => {
    stored[uploads.id] = [];
    const panel = await open(null);
    await panel.write('volume-restore-name', 'web');
    await panel.write('volume-restore-server', 's2');
    expect(panel.text()).toContain('Choose one for: uploads.');
    expect(panel.find('Move the app')?.disabled).toBe(true);
    await panel.write('restore-of-uploads', 'old');
    expect(panel.text()).not.toContain('Choose one for');
    expect(panel.find('Move the app')?.disabled).toBe(false);
  });

  it('takes back what it filled for a move, and keeps what the person chose', async () => {
    const asked = () => sent.at(-1)?.[2];
    const panel = await open(of('u1', uploads));
    await panel.write('volume-restore-name', 'web');
    await panel.write('volume-restore-server', 's2');
    expect(panel.value('restore-of-cache')).toBe('c1');
    // Back to its own server: nobody chose anything for the other volume, so it stays as it is.
    await panel.write('volume-restore-server', '');
    expect(panel.value('restore-of-cache')).toBe('');
    await panel.press('Restore in place');
    expect(asked()).toEqual({ volumes: [{ name: 'uploads', backupId: 'u1' }] });

    // One picked by hand meanwhile is the person's, wherever the app goes.
    await panel.write('volume-restore-server', 's2');
    stored['v2'] = [of('c2', cache), of('c1', cache)];
    await panel.write('restore-of-cache', 'c1');
    await panel.write('volume-restore-server', '');
    expect(panel.value('restore-of-cache')).toBe('c1');
    await panel.press('Restore in place');
    expect(asked()).toEqual({
      volumes: [
        { name: 'uploads', backupId: 'u1' },
        { name: 'cache', backupId: 'c1' },
      ],
    });
  });

  it('fills nothing when a backup ends while the app stays on its server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    stored['v2'] = [of('c2', cache, { state: 'copying', endedAt: null })];
    const panel = await open(of('u1', uploads));
    stored['v2'] = [of('c2', cache)];
    vi.advanceTimersByTime(3000);
    await panel.settle();
    expect(panel.root.querySelectorAll('#restore-of-cache option')).toHaveLength(2);
    expect(panel.value('restore-of-cache')).toBe('');
  });

  it('asks nothing while its server does not answer: the restore would wait for it', async () => {
    own = 'down';
    const panel = await open(of('u1', uploads));
    expect(panel.text()).toContain('edge-1 does not answer, and still holds this app');
    expect(panel.root.querySelector('form')).toBeNull();
    expect(panel.root.querySelector('a')?.getAttribute('href')).toBe('/orgs/o1/servers');
  });

  it('brings the app back on another server once its own was removed', async () => {
    const panel = await open(of('u1', uploads), [{ ...uploads, serverRemoved: true }]);
    expect(panel.text()).toContain('edge-1 was removed from Shipkeep: the app comes back');
    await panel.write('volume-restore-name', 'web');
    expect(panel.find('Move the app')?.disabled).toBe(true);
    await panel.write('volume-restore-server', 's2');
    await panel.press('Move the app');
    expect(sent[0]?.[2]).toEqual({
      serverId: 's2',
      volumes: [{ name: 'uploads', backupId: 'u1' }],
    });
  });

  it('is for those who administer the environment', async () => {
    administers = false;
    const panel = await open(of('u1', uploads));
    expect(panel.text()).toContain('An administrator of this environment can do it');
    expect(panel.root.querySelector('form')).toBeNull();
  });

  it('says in French why it was refused, and can be asked again at once', async () => {
    const panel = await open(of('u1', uploads), undefined, 'fr');
    await panel.write('volume-restore-name', 'web');
    refuse = 'deployment_in_progress';
    await panel.press('Restaurer en place');
    expect(panel.root.querySelector('[role=alert]')?.textContent).toContain(
      'Un déploiement de cette application est en cours',
    );
    refuse = null;
    await panel.press('Restaurer en place');
    expect(sent).toHaveLength(2);
    expect(panel.navigate).toHaveBeenCalledOnce();
  });
});
