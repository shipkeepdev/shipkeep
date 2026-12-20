import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { IdentityRequestError, type RequestProblem } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { type Backup, DatabaseApi } from './database-api';
import { BACKUP, DATABASE, ENGINES } from './database-view.spec-helpers';
import { RestorePanel } from './restore-panel';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const places = [
  { key: 'p1/e1', label: 'Client Lumen · production' },
  { key: 'p1/e2', label: 'Client Lumen · staging' },
];

describe('restoring a backup (ADR 0038, section 7)', () => {
  let sent: unknown[][];
  let refuse: RequestProblem | null;
  /** Holds each answer until the test gives it. */
  let held: ((answer: Promise<unknown>) => void)[] | null;

  beforeEach(() => {
    sent = [];
    refuse = null;
    held = null;
  });
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
    document.body.replaceChildren();
  });

  async function open(backup: Backup | null = BACKUP, language: 'en' | 'fr' = 'en') {
    TestBed.configureTestingModule({
      imports: [RestorePanel],
      providers: [
        provideRouter([]),
        {
          provide: ShellContext,
          useValue: {
            nodes: signal([
              { id: 's1', name: 'srv-par-1', status: 'ready', facts: {} },
              { id: 's0', name: 'panel', status: 'ready', facts: { role: 'control-plane-only' } },
            ]),
          },
        },
        {
          provide: DatabaseApi,
          useValue: {
            databasePlaces: () => Promise.resolve(places),
            engines: () => Promise.resolve(ENGINES),
            restore: (...asked: unknown[]) => {
              sent.push(asked);
              if (held) return new Promise((resolve) => held?.push(resolve));
              return refuse
                ? Promise.reject(new IdentityRequestError(409, 0, refuse))
                : Promise.resolve({ ...DATABASE, id: 'd2', state: 'restoring' });
            },
          },
        },
      ],
    });
    TestBed.inject(I18n).use(language);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(RestorePanel);
    const root = fixture.nativeElement as HTMLElement;
    document.body.append(root);
    const settle = async () => {
      for (let i = 0; i < 8; i++) {
        fixture.detectChanges();
        await fixture.whenStable();
      }
    };
    fixture.componentRef.setInput('environment', environment);
    fixture.componentRef.setInput('backup', backup);
    await settle();
    const find = (label: string) =>
      [...root.querySelectorAll('button')].find((one) => one.textContent.trim() === label);
    return {
      fixture,
      root,
      navigate,
      settle,
      find,
      press: async (label: string) => {
        const button = find(label);
        if (!button) throw new Error(`no button ${label}`);
        button.click();
        await settle();
      },
      type: async (id: string, value: string) => {
        const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[id$="-${id}"]`);
        if (!field) throw new Error(`no field ${id}`);
        field.value = value;
        field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input'));
        await settle();
      },
      value: (id: string) => root.querySelector<HTMLInputElement>(`[id$="-${id}"]`)?.value,
      text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    };
  }

  it('waits for a backup to be chosen', async () => {
    const panel = await open(null);
    expect(panel.text()).toContain('Choose a backup');
    expect(panel.root.querySelector('button')).toBeNull();
  });

  it('creates a database like the one backed up, beside it, and opens its page', async () => {
    const panel = await open();
    expect(panel.text()).toContain('A new database pg-factures-restore is created beside it');
    expect(panel.text()).toContain('Client Lumen · production');
    expect(document.activeElement).toBe(panel.root.querySelector('h3'));
    await panel.press('Create pg-factures-restore');
    expect(sent).toEqual([
      [
        environment,
        BACKUP.id,
        {
          name: 'pg-factures-restore',
          projectId: 'p1',
          environmentId: 'e1',
          major: '18',
          cpuMillis: 1000,
          memoryBytes: 2 ** 30,
          diskBytes: 10 * 2 ** 30,
        },
      ],
    ]);
    expect(panel.navigate).toHaveBeenCalledWith([
      '/orgs',
      'o1',
      'projects',
      'p1',
      'environments',
      'e1',
      'databases',
      'd2',
    ]);
  });

  it('takes another name, place, server and size, and a later version but no earlier one', async () => {
    const panel = await open({ ...BACKUP, major: '17', cpuMillis: 500 });
    await panel.press('Change its name, place or size');
    const versions = [...panel.root.querySelectorAll('[id$="-version"] option')];
    expect(versions.map((one) => one.textContent)).toEqual(['18', '17']);
    expect(['version', 'cores', 'memoryGib', 'diskGib'].map(panel.value)).toEqual([
      '17',
      '0.5',
      '1',
      '10',
    ]);
    await panel.type('name', 'pg-essai');
    await panel.type('place', 'p1/e2');
    await panel.type('server', 's1');
    await panel.type('version', '18');
    await panel.press('Create pg-essai');
    expect(sent[0]?.[2]).toMatchObject({
      name: 'pg-essai',
      environmentId: 'e2',
      serverId: 's1',
      major: '18',
      cpuMillis: 500,
    });
    expect(panel.navigate.mock.calls[0]?.[0]).toContain('e2');
  });

  it('offers the versions of its own engine', async () => {
    const panel = await open({ ...BACKUP, engine: 'mysql', major: '8.4', memoryBytes: 2 ** 29 });
    await panel.press('Change its name, place or size');
    const versions = [...panel.root.querySelectorAll('[id$="-version"] option')];
    expect(versions.map((one) => one.textContent)).toEqual(['9.7', '8.4']);
    expect(panel.value('version')).toBe('8.4');
    await panel.type('memoryGib', '0.25');
    await panel.press('Create pg-factures-restore');
    expect(sent).toEqual([]);
    await panel.type('memoryGib', '0.5');
    await panel.press('Create pg-factures-restore');
    expect(sent[0]?.[2]).toMatchObject({ major: '8.4', memoryBytes: 2 ** 29 });
  });

  it('offers no other version than its own for a backup of MongoDB', async () => {
    const panel = await open({ ...BACKUP, engine: 'mongodb', major: '8.0' });
    await panel.press('Change its name, place or size');
    const versions = [...panel.root.querySelectorAll('[id$="-version"] option')];
    expect(versions.map((one) => one.textContent)).toEqual(['8.0']);
  });

  it('asks for nothing the control plane would refuse', async () => {
    const panel = await open({ ...BACKUP, databaseName: 'a'.repeat(31) + '-bcdefghi' });
    // The longest name has 40 characters, and none ends with a hyphen before its suffix.
    expect(panel.find(`Create ${'a'.repeat(31)}-restore`)).toBeDefined();
    await panel.press('Change its name, place or size');
    await panel.type('name', 'Essai');
    await panel.press('Create the database');
    expect(sent).toEqual([]);
    expect(panel.root.querySelector('[id$="-name"]')?.getAttribute('aria-invalid')).toBe('true');
  });

  it('says why it was refused, opens what settles it, and can be tried again at once', async () => {
    const panel = await open(BACKUP, 'fr');
    refuse = { code: 'database_name_taken' };
    await panel.press('Créer pg-factures-restore');
    expect(panel.root.querySelector('[role=alert]')?.textContent).toContain('porte déjà ce nom');
    expect(document.activeElement).toBe(panel.root.querySelector('[id$="-name"]'));
    refuse = {
      code: 'database_not_placed',
      refusals: [{ name: 'srv-par-1', reason: 'disk' }],
    };
    await panel.press('Créer pg-factures-restore');
    expect(panel.root.querySelector('[role=alert]')?.textContent).toMatch(
      /srv-par-1\s*pas assez de disque libre/,
    );
    refuse = { code: 'backup_target_unreadable' };
    await panel.press('Créer pg-factures-restore');
    expect(panel.root.querySelector('[role=alert]')?.textContent).toContain("n'a pas pu être lu");
    refuse = null;
    await panel.press('Créer pg-factures-restore');
    expect(sent).toHaveLength(4);
    expect(panel.navigate).toHaveBeenCalledOnce();
  });

  it('lets only the last attempt say something, though an older one was of the same backup', async () => {
    const panel = await open();
    const answers: ((answer: Promise<unknown>) => void)[] = [];
    held = answers;
    await panel.press('Create pg-factures-restore');
    for (const id of ['b2', BACKUP.id]) {
      panel.fixture.componentRef.setInput('backup', { ...BACKUP, id });
      await panel.settle();
    }
    await panel.press('Create pg-factures-restore');
    expect(answers).toHaveLength(2);
    const taken = new IdentityRequestError(409, 0, { code: 'database_name_taken' });
    answers[0](Promise.reject(taken));
    await panel.settle();
    expect(panel.root.querySelector('[role=alert]')).toBeNull();
    expect(panel.root.querySelector('[id$="-name"]')).toBeNull();
    answers[1](Promise.resolve({ ...DATABASE, id: 'd2', state: 'restoring' }));
    await panel.settle();
    expect(panel.navigate).toHaveBeenCalledOnce();
  });

  it('keeps its fields apart from those of another one on the page', async () => {
    const first = await open();
    const other = TestBed.createComponent(RestorePanel);
    const beside = other.nativeElement as HTMLElement;
    document.body.append(beside);
    other.componentRef.setInput('environment', environment);
    other.componentRef.setInput('backup', { ...BACKUP, id: 'b2', databaseId: null });
    await first.press('Change its name, place or size');
    for (let i = 0; i < 8; i++) {
      other.detectChanges();
      await other.whenStable();
    }
    refuse = { code: 'database_name_taken' };
    beside.querySelector<HTMLButtonElement>('button[type=submit]')?.click();
    for (let i = 0; i < 8; i++) {
      other.detectChanges();
      await other.whenStable();
    }
    expect(document.activeElement).toBe(beside.querySelector('[id$="-name"]'));
    const ids = [...document.querySelectorAll('[id]')].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const label of document.querySelectorAll('label'))
      expect(label.parentElement?.contains(label.control)).toBe(true);
  });

  it('starts over with another backup, and gives the focus back once closed', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    const panel = await open(null);
    opener.focus();
    panel.fixture.componentRef.setInput('backup', BACKUP);
    await panel.settle();
    await panel.press('Change its name, place or size');
    await panel.type('name', 'pg-essai');
    // The list was read again: it is still the one chosen, and what was typed stays.
    panel.fixture.componentRef.setInput('backup', { ...BACKUP });
    await panel.settle();
    expect(panel.value('name')).toBe('pg-essai');
    panel.fixture.componentRef.setInput('backup', { ...BACKUP, id: 'b2', databaseId: null });
    await panel.settle();
    expect(panel.text()).toContain('A new database pg-factures-restore is created with its data');
    expect(panel.value('name')).toBeUndefined();
    const closed = vi.fn();
    panel.fixture.componentInstance.closed.subscribe(closed);
    opener.focus();
    panel.fixture.componentRef.setInput('backup', { ...BACKUP, id: 'b3' });
    await panel.settle();
    await panel.press('Cancel');
    expect(closed).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  });
});
