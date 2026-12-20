import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { AccessApi } from '../access/access-api';
import { IdentityRequestError, type RequestProblem } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { type Database, DatabaseApi } from './database-api';
import { BACKUP, DATABASE, RESTORE } from './database-view.spec-helpers';
import { RestorePanel } from './restore-panel';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const here = DATABASE.server;
const WEB = '0190f5a8-7b1c-7e2d-8f3a-00000000aa01';

describe('restoring a backup in place of its database (ADR 0038, section 7)', () => {
  let sent: unknown[][];
  let refuse: RequestProblem | null;
  let administers: boolean;
  let nodes: { id: string; name: string; status: string; facts: object }[];

  beforeEach(() => {
    sent = [];
    refuse = null;
    administers = true;
    nodes = [
      { ...here, status: 'ready', facts: {} },
      { id: 's2', name: 'srv-fra-1', status: 'ready', facts: {} },
      { id: 's3', name: 'srv-old', status: 'removed', facts: {} },
      { id: 's0', name: 'panel', status: 'ready', facts: { role: 'control-plane-only' } },
    ];
  });
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
    document.body.replaceChildren();
  });

  async function open(database: Database = DATABASE, language: 'en' | 'fr' = 'en') {
    const shown = signal(nodes);
    TestBed.configureTestingModule({
      imports: [RestorePanel],
      providers: [
        provideRouter([]),
        { provide: ShellContext, useValue: { nodes: shown } },
        { provide: AccessApi, useValue: { administers: () => Promise.resolve(administers) } },
        {
          provide: DatabaseApi,
          useValue: {
            databasePlaces: () => Promise.resolve([]),
            engines: () => Promise.resolve([]),
            backUp: (_environment: unknown, id: string) => {
              sent.push(['backUp', id]);
              return Promise.resolve({ ...BACKUP, id: 'b9', state: 'starting' });
            },
            restoreInPlace: (...asked: unknown[]) => {
              sent.push(asked);
              return refuse
                ? Promise.reject(new IdentityRequestError(409, 0, refuse))
                : Promise.resolve({ ...database, restore: { ...RESTORE, inPlace: true } });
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
    const set = async (inputs: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(inputs))
        fixture.componentRef.setInput(name, value);
      await settle();
    };
    await set({ environment, backup: BACKUP, database });
    const find = (label: string) =>
      [...root.querySelectorAll('button')].find((one) => one.textContent.trim() === label);
    const press = async (label: string) => {
      const button = find(label);
      if (!button) throw new Error(`no button ${label}`);
      button.click();
      await settle();
    };
    const write = async (selector: string, value: string) => {
      const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
      if (!field) throw new Error(`no field ${selector}`);
      field.value = value;
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input'));
      await settle();
    };
    const changed = vi.fn();
    fixture.componentInstance.changed.subscribe(changed);
    return {
      root,
      set,
      find,
      press,
      navigate,
      changed,
      /** The servers are read again: none for a moment. */
      reread: async () => {
        shown.set([]);
        await settle();
        shown.set(nodes);
        await settle();
      },
      value: () => root.querySelector<HTMLSelectElement>('#restore-server')?.value,
      type: (name: string) => write('#restore-name', name),
      server: (id: string) => write('#restore-server', id),
      text: () => root.textContent.replace(/\s+/g, ' ').trim(),
      alert: () => root.querySelector('[role=alert]')?.textContent.replace(/\s+/g, ' ') ?? '',
    };
  }

  it('says what it does, and asks for it once the name is typed', async () => {
    const panel = await open();
    // A new database stays the way that asks nothing.
    expect(panel.find('To a new database')?.getAttribute('aria-pressed')).toBe('true');
    expect(panel.find('Restore in place')).toBeUndefined();
    await panel.press('In place');
    for (const part of [
      'What was written since is no longer served',
      'kept on a detached volume',
      'stops for the time of a restart',
      'srv-par-1 needs room for both',
    ])
      expect(panel.text()).toContain(part);
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    await panel.type('pg-facture');
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    await panel.type('pg-factures');
    await panel.press('Restore in place');
    expect(sent).toEqual([[environment, DATABASE.id, BACKUP.id, 'pg-factures', {}]]);
    expect(panel.changed).toHaveBeenCalled();
    expect(panel.navigate.mock.calls[0]?.[0]).toContain(DATABASE.id);
  });

  it('offers a backup first, and waits for its end', async () => {
    const panel = await open();
    await panel.press('In place');
    await panel.type('pg-factures');
    await panel.press('Back it up first');
    expect(sent).toEqual([['backUp', DATABASE.id]]);
    expect(panel.changed).toHaveBeenCalled();
    await panel.set({
      database: { ...DATABASE, backup: { ...DATABASE.backup, underway: true } },
    });
    expect(panel.text()).toContain('A backup is under way');
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    expect(panel.find('Back it up first')).toBeUndefined();
    const lastSucceededAt = new Date().toISOString();
    await panel.set({ database: { ...DATABASE, backup: { ...DATABASE.backup, lastSucceededAt } } });
    // What was typed before is still there.
    expect(panel.find('Restore in place')?.disabled).toBe(false);
    expect(panel.text()).toContain('Its last good backup: just now');
  });

  it('is for those who administer the environment, and tells the others who can', async () => {
    administers = false;
    const panel = await open();
    await panel.press('In place');
    expect(panel.text()).toContain('An administrator of this environment can do it');
    expect(panel.root.querySelector('#restore-name')).toBeNull();
    expect(panel.find('Restore in place')).toBeUndefined();
    await panel.press('To a new database');
    expect(panel.find('Create pg-factures-restore')).toBeDefined();
  });

  it('has no place to restore the backup of a deleted database to', async () => {
    const panel = await open();
    await panel.set({ database: null });
    expect(panel.find('In place')).toBeUndefined();
    expect(panel.find('Create pg-factures-restore')).toBeDefined();
  });

  it('asks nothing while something else goes on, or before the first restore succeeded', async () => {
    const panel = await open({ ...DATABASE, state: 'restarting' });
    await panel.press('In place');
    expect(panel.text()).toContain('Another operation of this database is under way');
    expect(panel.root.querySelector('#restore-name')).toBeNull();
    await panel.set({ database: { ...DATABASE, restore: { ...RESTORE, inPlace: true } } });
    expect(panel.text()).toContain('Another operation of this database is under way');
    await panel.set({
      database: { ...DATABASE, state: 'failed', restore: { ...RESTORE, state: 'failed' } },
    });
    expect(panel.text()).toContain('does not hold the backup it was created from yet');
    // Its applications are still being moved, and the data serves: it may be restored again.
    await panel.set({
      database: { ...DATABASE, restore: { ...RESTORE, inPlace: true, state: 'incomplete' } },
    });
    expect(panel.root.querySelector('#restore-name')).not.toBeNull();
  });

  it('goes to another server when its own does not answer, and says what that risks', async () => {
    nodes[0] = { ...here, status: 'down', facts: {} };
    const panel = await open();
    await panel.press('In place');
    await panel.type('pg-factures');
    expect(panel.text()).toContain('srv-par-1 does not answer');
    expect(panel.text()).toContain('may still write to its old data');
    expect(panel.text()).toContain('then the database starts there');
    expect(panel.text()).not.toContain('It goes on while');
    expect(panel.find('Back it up first')).toBeUndefined();
    // A server has to be chosen, and the lost one is not among them.
    expect(panel.find('Restore in place')?.disabled).toBe(true);
    const options = [...panel.root.querySelectorAll('#restore-server option')];
    expect(options.map((one) => one.textContent.trim())).toEqual(['Choose a server', 'srv-fra-1']);
    await panel.server('s2');
    expect(panel.text()).toContain('srv-fra-1 needs room for it');
    expect(panel.text()).toContain('Apps that no longer reach it are deployed again');
    await panel.reread();
    expect(panel.value()).toBe('s2');
    await panel.press('Restore in place');
    expect(sent[0]?.[4]).toEqual({ serverId: 's2' });
  });

  it('lets placement choose once its server was removed', async () => {
    nodes.shift();
    const panel = await open();
    await panel.press('In place');
    expect(panel.text()).toContain('srv-par-1 was removed from Shipkeep');
    expect(panel.root.querySelector('#restore-server option')?.textContent.trim()).toBe(
      'Chosen automatically',
    );
    await panel.type('pg-factures');
    await panel.press('Restore in place');
    expect(sent[0]?.[4]).toEqual({});
  });

  it('names the apps that cannot follow, in French too, and goes on without them once told', async () => {
    const panel = await open(DATABASE, 'fr');
    await panel.press('En place');
    await panel.type('pg-factures');
    await panel.server('s2');
    refuse = {
      code: 'applications_left_behind',
      apart: [{ id: WEB, name: 'web', reason: 'volumes' }],
    };
    await panel.press('Restaurer en place');
    expect(panel.alert()).toMatch(/web\s*ses volumes sont sur un autre serveur/);
    refuse = null;
    await panel.press('Restaurer sans elles');
    expect(sent.map((call) => call[4])).toEqual([
      { serverId: 's2' },
      { serverId: 's2', leavingBehind: [WEB] },
    ]);
  });

  it('forgets them with another server, and when they can follow after all', async () => {
    const panel = await open();
    await panel.press('In place');
    await panel.type('pg-factures');
    await panel.server('s2');
    refuse = {
      code: 'applications_left_behind',
      apart: [{ id: WEB, name: 'web', reason: 'room' }],
    };
    await panel.press('Restore in place');
    await panel.server('');
    expect(panel.find('Restore without them')).toBeUndefined();
    await panel.server('s2');
    await panel.press('Restore in place');
    refuse = { code: 'applications_left_behind', apart: [] };
    await panel.press('Restore without them');
    expect(panel.text()).toContain('Every app can follow now');
    expect(panel.find('Restore in place')?.disabled).toBe(false);
  });

  it('says why each server cannot hold both', async () => {
    const panel = await open();
    await panel.press('In place');
    await panel.type('pg-factures');
    refuse = {
      code: 'database_not_placed',
      refusals: [{ name: 'srv-par-1', reason: 'disk' }],
    };
    await panel.press('Restore in place');
    expect(panel.alert()).toContain('stays until the restored one serves');
    expect(panel.alert()).toMatch(/srv-par-1\s*not enough free disk/);
    expect(panel.find('Restore in place')?.disabled).toBe(false);
  });
});
