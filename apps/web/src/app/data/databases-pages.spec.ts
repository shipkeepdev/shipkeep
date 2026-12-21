import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, withComponentInputBinding, withRouterConfig } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { EVENT_SOURCE } from '../delivery/live-events';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { I18n } from '../ui/i18n';
import { choose, offered, valueOf } from '../ui/select-testing';

import { type Database } from './database-api';
import { DatabasesPage } from './databases-page';
import { BACKUP, DATABASE, ENGINES, RESTORE, RESTORE_TEST } from './database-view.spec-helpers';
import { VOLUME_BACKUP } from './volume-backup-view.spec-helpers';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const PROJECT = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const ENV = '0190f5a8-7b1c-7e2d-8f3a-0000000000cc';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
const O = `/api/v1/organizations/${ORG}`;
const E = `${O}/projects/${PROJECT}/environments/${ENV}`;
const stamp = { createdAt: '2026-12-01T12:00:00Z', updatedAt: '2026-12-01T12:00:00Z' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = (items: unknown[]) => json({ items, nextCursor: null });
const detail = `/orgs/${ORG}/projects/${PROJECT}/environments/${ENV}/databases/${DATABASE.id}`;

/** A database as the list across environments gives it. */
const placed = (database: Database) => ({
  ...database,
  project: { id: PROJECT, name: 'Client Lumen' },
  environment: { id: ENV, name: 'production' },
});

describe('the Databases pages (ADR 0038)', () => {
  let harness: RouterTestingHarness;
  let routes: Partial<Record<string, () => Response>>;
  let sent: string[];
  /** Every address asked, with its query. */
  let asked: string[];
  let copied: string[];
  let database: Database;
  /** What a POST that has no route of its own gets. */
  let answer: ((request: Request) => Promise<Response>) | undefined;
  /** Answers the list of databases in the order the test chooses. */
  let slow: (() => Promise<Response>) | null;

  beforeEach(async () => {
    sent = [];
    asked = [];
    copied = [];
    database = DATABASE;
    answer = undefined;
    slow = null;
    routes = {
      [`GET ${O}`]: () => json({ id: ORG, name: 'Atelier Nord', slug: 'atelier-nord', ...stamp }),
      [`GET ${O}/projects`]: () =>
        page([{ id: PROJECT, organizationId: ORG, name: 'Client Lumen', slug: 'lumen', ...stamp }]),
      [`GET ${O}/projects/${PROJECT}/environments`]: () =>
        page([{ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production', ...stamp }]),
      [`GET ${E}`]: () =>
        json({ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production', ...stamp }),
      [`GET ${O}/databases`]: () => json({ items: [placed(database)], truncated: false }),
      [`GET ${E}/databases/${DATABASE.id}`]: () => json(database),
      [`GET ${E}/databases/${DATABASE.id}/logs`]: () => json({ kept: true, lines: [] }),
      [`GET ${E}/database-engines`]: () => json({ items: ENGINES }),
      [`GET ${E}/applications`]: () =>
        page([
          {
            id: APP,
            name: 'api-facturation',
            config: { databases: [{ ref: 'pg-factures', env: 'PG_FACTURES_URL' }] },
            ...stamp,
          },
        ]),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          appRoutes,
          withComponentInputBinding(),
          withRouterConfig({ paramsInheritanceStrategy: 'always' }),
        ),
        { provide: EVENT_SOURCE, useValue: null },
        {
          provide: PRIVATE_CLIPBOARD,
          useValue: (text: string) => {
            copied.push(text);
            return Promise.resolve();
          },
        },
        {
          provide: IDENTITY_FETCH,
          useValue: (request: Request) => {
            const { pathname, search } = new URL(request.url);
            const call = `${request.method} ${pathname}`;
            asked.push(`${pathname}${search}`);
            if (request.method === 'POST') sent.push(call);
            if (request.method === 'POST' && answer) return answer(request);
            if (slow && call === `GET ${O}/databases`) return slow();
            return Promise.resolve(routes[call]?.() ?? json({}, 404));
          },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
  });
  // The language is kept in localStorage: put it back, or later files read French.
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }
  async function open(url: string): Promise<void> {
    await harness.navigateByUrl(url);
    await settle();
  }
  const element = () => {
    const found = harness.routeNativeElement;
    if (!found) throw new Error('missing route');
    return found;
  };
  const text = () => element().textContent.replace(/\s+/g, ' ');
  const button = (name: string) =>
    [...element().querySelectorAll('button')].find((one) => one.textContent.trim() === name);
  async function press(name: string): Promise<void> {
    const found = button(name);
    if (!found) throw new Error(`no button ${name}`);
    found.click();
    await settle();
  }

  it('lists the databases of every environment, and nothing as a sample', async () => {
    await open(`/orgs/${ORG}/databases`);
    const card = element().querySelector('ul[aria-label="Databases"] li');
    const shown = card?.textContent.replace(/\s+/g, ' ') ?? '';
    for (const part of [
      'pg-factures',
      'PostgreSQL 18',
      'Client Lumen · production',
      '4.6 GiB',
      'live',
      'srv-par-1',
    ])
      expect(shown).toContain(part);
    expect(card?.querySelector('a')?.getAttribute('href')).toBe(detail);
    expect(text()).not.toContain('sample data');
  });

  it('says that more exist by the answer it shows, never by an older one that came late', async () => {
    const more = 'Only the first 200 databases are listed, by name.';
    await open(`/orgs/${ORG}/databases`);
    expect(text()).not.toContain(more);
    const waiting: ((answer: Response) => void)[] = [];
    slow = () => new Promise((resolve) => waiting.push(resolve));
    const page = harness.fixture.debugElement.query(By.directive(DatabasesPage))
      .componentInstance as { list: { refresh(): Promise<boolean> } };
    const [older, newer] = [page.list.refresh(), page.list.refresh()];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(waiting).toHaveLength(2);
    waiting[1](json({ items: [placed(database)], truncated: false }));
    expect(await newer).toBe(true);
    waiting[0](json({ items: [placed(database)], truncated: true }));
    expect(await older).toBe(false);
    await settle();
    expect(text()).not.toContain(more);
    slow = null;
    routes[`GET ${O}/databases`] = () => json({ items: [placed(database)], truncated: true });
    await page.list.refresh();
    await settle();
    expect(text()).toContain(more);
  });

  it('says that there is none, or that the list could not be read', async () => {
    routes[`GET ${O}/databases`] = () => json({ items: [], truncated: false });
    await open(`/orgs/${ORG}/databases`);
    expect(text()).toContain('No database yet.');
    routes[`GET ${O}/databases`] = () => json({}, 500);
    await open(`/orgs/${ORG}/servers`);
    await open(`/orgs/${ORG}/databases`);
    expect(element().querySelector('[role=alert]')?.textContent).toContain('temporarily');
    expect(text()).not.toContain('No database yet.');
  });

  it('shows what a database is, where it is and how to reach it, without its password', async () => {
    await open(detail);
    expect(element().querySelector('h1')?.textContent).toBe('pg-factures');
    expect(text()).toContain(
      'PostgreSQL 18 · Client Lumen · production · srv-par-1 · volume data 4.6 GiB',
    );
    expect(text()).toContain('postgres:18.7-trixie');
    expect(text()).not.toContain('sha256');
    await open(`${detail}?section=connection`);
    expect(text()).toContain('postgresql://app:•••@pg-factures.production.lumen.internal:5432/app');
    const linked = [...element().querySelectorAll('a')].find(
      (one) => one.textContent === 'api-facturation',
    );
    expect(linked?.getAttribute('href')).toBe(
      `/orgs/${ORG}/projects/${PROJECT}/environments/${ENV}/applications/${APP}`,
    );
    expect(text()).toContain('PG_FACTURES_URL');
    await press('Copy');
    expect(copied).toEqual(['databases:\n  - ref: pg-factures\n    env: DATABASE_URL\n']);
    await open(`${detail}?section=storage`);
    expect(text()).toContain('/var/lib/postgresql');
    expect(text()).toContain('4.6 GiB of 10 GiB');
  });

  it('writes its sizes as French does, wherever they show', async () => {
    TestBed.inject(I18n).use('fr');
    await open(`/orgs/${ORG}/databases`);
    expect(element().querySelector('ul li')?.textContent).toContain('4,6 Gio');
    expect(element().querySelector('[title="4,6 Gio sur 10 Gio"]')).not.toBeNull();
    for (const [section, shown] of [
      ['general', 'volume data 4,6 Gio'],
      ['storage', '4,6 Gio sur 10 Gio'],
      ['limits', '10 Gio'],
    ] as const) {
      await open(`${detail}?section=${section}`);
      expect(text()).toContain(shown);
      expect(text()).not.toMatch(/[GM]iB/);
    }
  });

  it('restarts at once, and stops only once asked twice', async () => {
    for (const action of ['restart', 'stop'] as const)
      routes[`POST ${E}/databases/${DATABASE.id}/${action}`] = () => {
        database = { ...DATABASE, state: action === 'stop' ? 'stopping' : 'restarting' };
        return json(database);
      };
    await open(`${detail}?section=danger`);
    await press('Stop');
    expect(sent).toEqual([]);
    await press('Keep it running');
    await press('Restart');
    expect(sent).toEqual([`POST ${E}/databases/${DATABASE.id}/restart`]);
    expect(element().querySelector('.pill')?.textContent).toContain('restarting');
    // Nothing else can be asked meanwhile.
    expect(button('Restart')).toBeUndefined();
    expect(button('Stop')?.disabled).toBe(true);
  });

  it('says why its last operation failed and starts again, in French too', async () => {
    TestBed.inject(I18n).use('fr');
    database = {
      ...DATABASE,
      state: 'failed',
      failure: 'The container was not started: no space left on the server.',
    };
    await open(detail);
    expect(element().querySelector('[role=alert]')?.textContent).toContain(
      "Le conteneur n'a pas été démarré : il n'y a plus de place sur le serveur.",
    );
    routes[`POST ${E}/databases/${DATABASE.id}/start`] = () =>
      json({ code: 'agent_upgrade_required', details: { servers: [] } }, 409);
    await press('Démarrer');
    expect(text()).toContain("L'agent de son serveur est trop ancien");
    // The refusal changed nothing: it can be tried again at once.
    expect(button('Démarrer')?.disabled).toBe(false);
  });

  it('proposes the newer version, and restarts the database on it once asked twice', async () => {
    const update = { version: '18.8', image: `postgres:18.8-trixie@sha256:${'e'.repeat(64)}` };
    database = { ...DATABASE, update };
    routes[`POST ${E}/databases/${DATABASE.id}/update`] = () => {
      database = { ...DATABASE, state: 'updating' };
      return json(database);
    };
    await open(detail);
    expect(text()).toContain('PostgreSQL 18.8 is available, and this database runs 18.7.');
    await press('Update');
    expect(sent).toEqual([]);
    expect(text()).toContain('Linked apps lose their connection');
    await press('Update now');
    expect(sent).toEqual([`POST ${E}/databases/${DATABASE.id}/update`]);
    expect(element().querySelector('.pill')?.textContent).toContain('updating');
    expect(button('Update')).toBeUndefined();
  });

  it('says that an update was undone, and nothing of it once the database failed', async () => {
    TestBed.inject(I18n).use('fr');
    const update = { version: '18.8', image: `postgres:18.8-trixie@sha256:${'e'.repeat(64)}` };
    const updateFailure = 'The container was not started: no space left on the server.';
    database = { ...DATABASE, update, updateFailure };
    await open(detail);
    const box = () => element().querySelector('.note-warn')?.textContent.replace(/\s+/g, ' ') ?? '';
    expect(box()).toContain("La dernière mise à jour a été annulée : la base tourne sur l'image");
    expect(box()).toContain("Le conteneur n'a pas été démarré : il n'y a plus de place");
    // One box for one remedy: the update is not proposed a second time beside it.
    expect(element().querySelectorAll('.note').length).toBe(1);
    expect(button('Réessayer')).toBeTruthy();
    database = { ...database, state: 'failed', failure: updateFailure };
    await open(`/orgs/${ORG}/databases`);
    await open(detail);
    expect(element().querySelector('.note-warn')).toBeNull();
  });

  describe('its password', () => {
    let body: unknown;
    beforeEach(() => {
      answer = (request) =>
        request.json().then((value: unknown) => {
          body = value;
          const { immediately } = value as { immediately: boolean };
          database = { ...DATABASE, state: 'rotating', rotationImmediate: immediately };
          return json(database);
        });
    });
    it('changes without cutting anything, unless it leaked', async () => {
      await open(detail);
      for (const [choice, immediately] of [
        ['keep', false],
        ['leak', true],
      ] as const) {
        database = DATABASE;
        await open(`/orgs/${ORG}/databases`);
        await open(detail);
        await press('Change');
        const keep = element().querySelector<HTMLInputElement>('#password-keep');
        expect(keep?.checked).toBe(true);
        // The choice opens below the fields: on a phone, the focus brings it into view.
        expect(document.activeElement).toBe(keep);
        element().querySelector<HTMLInputElement>(`#password-${choice}`)?.click();
        await settle();
        await press('Change the password');
        expect(body).toEqual({ immediately });
        expect(element().querySelector('.pill')?.textContent).toContain('changing its password');
        expect(button('Change')).toBeUndefined();
        // Only a change that leaves the old password for a while can still be cut short.
        expect(button('It leaked') === undefined).toBe(immediately);
      }
      expect(sent.every((call) => call.endsWith('/rotate-password'))).toBe(true);
    });

    it('can still be cut short while it changes without cutting', async () => {
      database = { ...DATABASE, state: 'rotating' };
      await open(detail);
      await press('It leaked');
      expect(text()).toContain('A change is under way, and the old password still works.');
      expect(element().querySelector('#password-keep')).toBeNull();
      // Nothing to choose: one way is left.
      expect(element().querySelector('#password-leak')).toBeNull();
      expect(document.activeElement?.textContent).toContain('The password leaked');
      await press('Let the change go on');
      expect(text()).not.toContain('The password leaked');
      await press('It leaked');
      await press('Change the password');
      expect(body).toEqual({ immediately: true });
      expect(button('It leaked')).toBeUndefined();
    });

    it('says that MySQL and MariaDB keep the connections that are open', async () => {
      const open_ = 'Connections already open with it stay open';
      await open(detail);
      await press('Change');
      expect(text()).not.toContain(open_);
      database = { ...DATABASE, engine: 'mariadb', major: '11.8', port: 3306 };
      await open(`/orgs/${ORG}/databases`);
      await open(detail);
      expect(text()).toContain('MariaDB 11.8 · Client Lumen · production');
      await press('Change');
      expect(text()).toContain(open_);
      await open(`${detail}?section=connection`);
      expect(text()).toContain('mysql://app:•••@pg-factures.production.lumen.internal:3306/app');
    });

    it('says how much of its memory the data of Redis may fill, and what happens then', async () => {
      TestBed.inject(I18n).use('fr');
      const full = 'Une fois cette place pleine, les écritures sont refusées';
      await open(`${detail}?section=limits`);
      expect(text()).not.toContain(full);
      database = {
        ...DATABASE,
        engine: 'redis',
        major: '8.2',
        port: 6379,
        dataMemoryBytes: Math.floor(0.33 * 2 ** 30),
      };
      await open(`/orgs/${ORG}/databases`);
      await open(`${detail}?section=limits`);
      expect(text()).toContain('Redis 8.2');
      expect(text()).toContain(full);
      expect(text()).toContain('338');
      // It does not say which password opened a connection either.
      await open(detail);
      await press('Modifier');
      expect(text()).toContain('Les connexions déjà ouvertes');
    });

    it('says that a change waits for the end of a backup of MongoDB, or cancels it after a leak', async () => {
      const mongodb = { ...DATABASE, engine: 'mongodb' as const, major: '9.0', port: 27017 };
      const backup = { ...DATABASE.backup, underway: true };
      database = { ...mongodb, backup };
      await open(detail);
      await press('Change');
      expect(text()).toContain('the change begins once it has ended');
      expect(text()).toContain('The backup under way is cancelled first');
      // Then it waits, and says so.
      database = { ...mongodb, backup, state: 'rotating', rotationWaits: true };
      await open(`/orgs/${ORG}/databases`);
      await open(detail);
      expect(text()).toContain('waits for the end of the backup under way');
      await press('It leaked');
      expect(text()).toContain('The backup is cancelled instead');
      database = {
        ...mongodb,
        backup,
        state: 'rotating',
        rotationWaits: true,
        rotationImmediate: true,
      };
      await open(`/orgs/${ORG}/databases`);
      await open(detail);
      expect(text()).toContain('until its server has stopped it');
      // Nothing of it without a backup, nor for another engine.
      for (const other of [mongodb, { ...DATABASE, backup }]) {
        database = other;
        await open(`/orgs/${ORG}/databases`);
        await open(detail);
        await press('Change');
        expect(text()).toContain('until each of them has been deployed again');
        expect(text()).not.toContain('backup under way');
      }
    });

    it('names the apps that still have the old one, with a way to finish', async () => {
      TestBed.inject(I18n).use('fr');
      database = {
        ...DATABASE,
        rotationFailure: 'The previous password still works, since these applications use it: …',
        rotationProblem: {
          code: 'applications_left',
          applications: [{ name: 'api-facturation', reason: 'maintenance' }],
          detail: null,
        },
      };
      await open(detail);
      const box = element().querySelector('.note-warn')?.textContent.replace(/\s+/g, ' ') ?? '';
      expect(box).toContain("L'ancien mot de passe fonctionne toujours");
      expect(box).toMatch(/api-facturation\s*elle est en maintenance/);
      expect(box).not.toContain('previous password');
      await press('Terminer le changement');
      // It goes on from there, with no other password.
      expect(body).toEqual({ immediately: false });
    });
  });

  describe('deleting it', () => {
    const CONFIRM = `POST ${O}/confirmations`;
    const DELETE = `POST ${E}/databases/${DATABASE.id}/delete`;
    const type = (value: string) => {
      const field = element().querySelector<HTMLInputElement>('#confirm-name');
      if (!field) throw new Error('no field');
      field.value = value;
      field.dispatchEvent(new Event('input'));
    };
    it('asks for its name, then follows it until it is gone', async () => {
      const bodies: Record<string, unknown> = {};
      answer = (request) =>
        request.json().then((value: unknown) => {
          const call = `POST ${new URL(request.url).pathname}`;
          bodies[call] = value;
          if (call === CONFIRM) return json({ token: 'signed' }, 201);
          database = { ...DATABASE, state: 'deleting' };
          return json({ deletesData: true }, 202);
        });
      await open(`${detail}?section=danger`);
      await press('Delete');
      expect(text()).toContain('Its data on srv-par-1 is deleted for good');
      type('pg-facture');
      await settle();
      expect(button('Delete the database')?.disabled).toBe(true);
      type('pg-factures');
      await settle();
      await press('Delete the database');
      expect(sent).toEqual([CONFIRM, DELETE]);
      expect(bodies).toEqual({
        [CONFIRM]: { action: 'database.delete', target: DATABASE.id, name: 'pg-factures' },
        [DELETE]: { confirmation: 'signed' },
      });
      expect(element().querySelector('.pill')?.textContent).toContain('deleting');
      // Its data is gone: the page has nothing to show any more.
      routes[`GET ${E}/databases/${DATABASE.id}`] = () => json({}, 404);
      routes[`GET ${O}/databases`] = () => json({ items: [], truncated: false });
      await new Promise((resolve) => setTimeout(resolve, 3_100));
      await settle();
      expect(text()).toContain('No database yet.');
    }, 10_000);

    it('says which apps use it, in French too, and keeps it', async () => {
      TestBed.inject(I18n).use('fr');
      answer = (request) =>
        Promise.resolve(
          new URL(request.url).pathname.endsWith('/confirmations')
            ? json({ token: 'signed' }, 201)
            : json(
                {
                  code: 'database_in_use',
                  detail: 'secret words',
                  details: { applications: [{ id: APP, name: 'api-facturation' }] },
                },
                409,
              ),
        );
      await open(`${detail}?section=danger`);
      await press('Supprimer');
      type('pg-factures');
      await settle();
      await press('Supprimer la base');
      const alert = element().querySelector('[role=alert]')?.textContent.replace(/\s+/g, ' ') ?? '';
      expect(alert).toContain('Ces apps utilisent cette base : api-facturation.');
      expect(alert).not.toContain('secret words');
      // Each app opens from the message: that is where the database is taken out.
      const link = element().querySelector<HTMLAnchorElement>('[role=alert] a');
      expect(link?.textContent.trim()).toBe('api-facturation');
      expect(link?.getAttribute('href')).toMatch(new RegExp(`/applications/${APP}$`));
      // Refused before anything happened: it can be asked again at once.
      expect(button('Supprimer')?.disabled).toBe(false);
    });
  });

  describe('its size (#814)', () => {
    const GIB = 2 ** 30;
    const field = (name: string) => {
      const found = element().querySelector<HTMLInputElement>(`[id$="-${name}"]`);
      if (!found) throw new Error(`no field ${name}`);
      return found;
    };
    const write = async (name: string, value: string) => {
      field(name).value = value;
      field(name).dispatchEvent(new Event('input'));
      await settle();
    };
    const form = () => element().querySelector('sk-database-resize');
    const words = () => (form()?.textContent ?? '').replace(/\s+/g, ' ');
    const submit = () => form()?.querySelector<HTMLButtonElement>('button[type=submit]');
    const again = async (url: string) => {
      await open(`/orgs/${ORG}/databases`);
      await open(url);
    };
    let bodies: unknown[];
    beforeEach(() => {
      bodies = [];
      answer = async (request) => {
        const body = (await request.json()) as Partial<Database>;
        bodies.push(body);
        database = {
          ...database,
          ...body,
          state: body.cpuMillis || body.memoryBytes ? 'resizing' : database.state,
        };
        return json(database);
      };
    });

    it('asks for what changes alone, and says first what the apps go through', async () => {
      await open(`${detail}?section=limits`);
      expect(form()).toBeNull();
      await press('Change the size');
      expect([field('cores').value, field('memoryGib').value, field('diskGib').value]).toEqual([
        '1',
        '1',
        '10',
      ]);
      expect(submit()?.disabled).toBe(true);
      await write('memoryGib', '4');
      expect(words()).toContain('Linked apps lose their connection while it restarts.');
      expect(submit()?.disabled).toBe(false);
      submit()?.click();
      await settle();
      expect(sent).toEqual([`POST ${E}/databases/${DATABASE.id}/resize`]);
      expect(bodies).toEqual([{ memoryBytes: 4 * GIB }]);
      expect(form()).toBeNull();
      expect(text()).toContain('changing its size');
      expect(text()).toContain('4 GiB');
      expect(element().textContent).not.toContain('Change the size');
    });

    it('stops nothing for the disk, which its data bounds', async () => {
      await open(`${detail}?section=limits`);
      await press('Change the size');
      // Its data takes 4.6 GiB.
      expect(words()).toContain('From 5 to 1024');
      await write('diskGib', '4');
      field('diskGib').dispatchEvent(new Event('blur'));
      await settle();
      expect(field('diskGib').getAttribute('aria-invalid')).toBe('true');
      expect(submit()?.disabled).toBe(true);
      await write('diskGib', '20');
      expect(words()).toContain('Nothing stops for this');
      expect(words()).not.toContain('lose their connection');
      submit()?.click();
      await settle();
      expect(bodies).toEqual([{ diskBytes: 20 * GIB }]);
      expect(text()).toContain('live');
      expect(text()).toContain('20 GiB');
    });

    it('gives Redis the disk that its memory calls for', async () => {
      database = {
        ...DATABASE,
        engine: 'redis',
        major: '8.2',
        dataMemoryBytes: 354334802,
        volume: { ...DATABASE.volume, usedBytes: GIB },
      };
      await open(`${detail}?section=limits`);
      await press('Change the size');
      await write('memoryGib', '16');
      expect(field('diskGib').value).toBe('22');
      expect(words()).toContain('5.3 GiB of this is for it');
      submit()?.click();
      await settle();
      expect(bodies).toEqual([{ memoryBytes: 16 * GIB, diskBytes: 22 * GIB }]);
    });

    it('says what another disk does not give MongoDB, and when one that is stopped has it', async () => {
      database = { ...DATABASE, engine: 'mongodb', major: '9.0', state: 'stopped' };
      await open(`${detail}?section=limits`);
      await press('Change the size');
      await write('diskGib', '40');
      expect(words()).toContain('in the room it was created with');
      await write('cores', '2');
      expect(words()).toContain('it gets this size with its next start');
    });

    it('says in French that its server has no room, and can be asked again', async () => {
      TestBed.inject(I18n).use('fr');
      const servers = [{ name: 'srv-par-1', reason: 'memory' }];
      answer = () =>
        Promise.resolve(
          json(
            { status: 409, code: 'database_not_placed', detail: 'secret', details: { servers } },
            409,
          ),
        );
      await open(`${detail}?section=limits`);
      await press('Changer la taille');
      await write('memoryGib', '64');
      submit()?.click();
      await settle();
      const alert = () => form()?.querySelector('[role=alert]')?.textContent ?? '';
      expect(alert()).toContain("Son serveur n'a pas la place pour cette taille");
      expect(alert()).toContain('srv-par-1');
      expect(alert()).not.toContain('secret');
      expect(submit()?.disabled).toBe(false);
      answer = () => Promise.resolve(json({ status: 409, code: 'database_larger_than_disk' }, 409));
      submit()?.click();
      await settle();
      expect(alert()).toContain('choisissez un disque plus grand');
    });

    it('leads there when its disk is full, or when the last change was undone', async () => {
      const usage = { usedBytes: 12 * GIB, usage: 'over' } as const;
      database = { ...DATABASE, volume: { ...DATABASE.volume, ...usage } };
      await open(detail);
      expect(text()).toContain('takes nothing new until it gets a larger disk');
      await press('Change the size');
      expect(form()).not.toBeNull();
      expect(words()).toContain('From 12 to 1024');
      // What it has already is no obstacle to another memory.
      await write('memoryGib', '2');
      expect(submit()?.disabled).toBe(false);
      await press('Cancel');
      expect(form()).toBeNull();

      database = {
        ...DATABASE,
        resizeFailure:
          'With its new limits, the database did not accept connections within 10 minutes.',
      };
      await again(detail);
      expect(text()).toContain('The last change of size was undone');
      expect(text()).toContain('did not accept connections within 10 minutes');
    });

    it('asks nothing while the engines are not read', async () => {
      routes[`GET ${E}/database-engines`] = () => json({}, 503);
      await open(`${detail}?section=limits`);
      await press('Change the size');
      expect(words()).toContain('The engines could not be read.');
      expect(submit()?.disabled).toBe(true);
      routes[`GET ${E}/database-engines`] = () => json({ items: ENGINES });
      await press('Try again');
      expect(field('memoryGib').value).toBe('1');
    });
  });

  it('shows a state it does not know by its name, with nothing to press', async () => {
    database = { ...DATABASE, state: 'hibernating' as Database['state'] };
    await open(`${detail}?section=danger`);
    expect(element().querySelector('.pill')?.textContent).toContain('hibernating');
    expect(button('Restart')).toBeUndefined();
    expect(button('Start')).toBeUndefined();
    expect(button('Stop')?.disabled).toBe(true);
  });

  it('says when it is not there', async () => {
    routes[`GET ${E}/databases/${DATABASE.id}`] = () => json({}, 404);
    await open(detail);
    expect(element().querySelector('h1')?.textContent).toContain('Database not found');
  });

  describe('its backups (ADR 0038, section 6)', () => {
    const B = `${E}/databases/${DATABASE.id}/backups`;
    const now = Date.now();
    const hours = (n: number) => new Date(now - n * 3_600_000).toISOString();
    const schedule = {
      cron: '0 2 * * *',
      keep: 14,
      retention: 'shipkeep' as const,
      nextRunAt: hours(-9),
      skipped: null,
    };
    const good = { ...BACKUP, createdAt: hours(8), endedAt: hours(7.97) };
    let backups: (typeof BACKUP)[];
    const alert = () => element().querySelector('[role=alert]')?.textContent.replace(/\s+/g, ' ');

    beforeEach(() => {
      backups = [good];
      database = {
        ...DATABASE,
        backup: {
          ...DATABASE.backup,
          lastSucceededAt: hours(8),
          level: 'current',
          schedule,
        },
      };
      routes[`GET ${B}`] = () => json({ items: backups });
    });

    it('shows the age of the last one in the list, and those of the database chosen', async () => {
      const other = { ...database, id: DATABASE.id.replace(/1$/, '2'), name: 'zz-archives' };
      routes[`GET ${O}/databases`] = () =>
        json({
          items: [placed(database), placed({ ...other, backup: DATABASE.backup })],
          truncated: true,
        });
      routes[`GET ${E}/databases/${other.id}/backups`] = () => json({ items: [] });
      await open(`/orgs/${ORG}/databases`);
      const cards = [...element().querySelectorAll('ul[aria-label="Databases"] li')];
      expect(cards[0]?.textContent).toMatch(/Last backup\s*8 h ago/);
      expect(cards[1]?.textContent).toMatch(/Last backup\s*not backed up/);
      expect(text()).toContain('Backups of pg-factures · 14 days');
      expect(text()).toContain('every day at 02:00 UTC · 14 kept');
      expect(element().querySelectorAll('ul[aria-label="Backups"] li')).toHaveLength(1);
      element()
        .querySelector<HTMLButtonElement>('button[aria-label="Backups of zz-archives"]')
        ?.click();
      await settle();
      expect(text()).toContain('Backups of zz-archives · 14 days');
      expect(text()).toContain('Only the first 200 databases are listed, by name.');
      expect(text()).toContain('no schedule');
      expect(element().querySelector('ul[aria-label="Backups"]')).toBeNull();
    });

    it('restores the one chosen in the list, in the panel beside it', async () => {
      const failed = { ...good, id: 'b4', state: 'failed', sizeBytes: null } as const;
      const gone = { ...good, id: 'b5', destination: { ...good.destination, targetId: null } };
      const other = { ...database, id: DATABASE.id.replace(/1$/, '2'), name: 'zz-archives' };
      backups = [good, failed, gone];
      routes[`GET ${O}/databases`] = () =>
        json({ items: [placed(database), placed(other)], truncated: false });
      routes[`GET ${E}/databases/${other.id}/backups`] = () => json({ items: [] });
      await open(`/orgs/${ORG}/databases`);
      const panel = () =>
        element().querySelector('[aria-labelledby^=restore-title]')?.textContent ?? '';
      expect(panel()).toContain('Choose a backup');
      // One that failed holds nothing, and nobody can read a storage that was removed.
      const lines = [...element().querySelectorAll('ul[aria-label="Backups"] li')];
      expect(lines.map((line) => line.textContent.includes('Restore'))).toEqual([
        true,
        false,
        false,
      ]);
      await press('Restore');
      expect(panel()).toContain('Backup of');
      expect(button('Create pg-factures-restore')).toBeDefined();
      // Given up and chosen again at once, before the page is drawn in between.
      button('Cancel')?.click();
      button('Restore')?.click();
      await settle();
      expect(button('Create pg-factures-restore')).toBeDefined();
      element()
        .querySelector<HTMLButtonElement>('button[aria-label="Backups of zz-archives"]')
        ?.click();
      await settle();
      expect(panel()).toContain('Choose a backup');
    });

    it('restores one under its line, and opens the new database while it is filled', async () => {
      const restored = {
        ...database,
        id: DATABASE.id.replace(/1$/, '9'),
        name: 'pg-factures-restore',
        state: 'restoring',
        restore: RESTORE,
      } as const;
      routes[`GET ${E}/databases/${restored.id}`] = () => json(restored);
      routes[`GET ${E}/bindings`] = () => json({ items: [], nextCursor: null });
      routes[`POST ${E}/backups/${good.id}/restore`] = () => json(restored, 201);
      await open(`${detail}?section=backups`);
      const line = () => element().querySelector('ul[aria-label="Backups"] li');
      // The destructive one steps back: an icon, after the one people come for.
      expect(
        [...(line()?.querySelectorAll('button') ?? [])].map((one) => one.textContent.trim()),
      ).toEqual(['Restore', 'Delete']);
      await press('Restore');
      expect(line()?.querySelector('[aria-labelledby^=restore-title]')).not.toBeNull();
      await press('Delete');
      expect(line()?.querySelector('[aria-labelledby^=restore-title]')).toBeNull();
      await press('Keep the backup');
      await press('Restore');
      await press('Create pg-factures-restore');
      expect(sent).toEqual([`POST ${E}/backups/${good.id}/restore`]);
      expect(element().querySelector('h1')?.textContent).toBe('pg-factures-restore');
      expect(text()).toContain('being restored');
      expect(text()).toContain('It is being filled with its backup');
      expect(button('Restart')).toBeUndefined();
    });

    it('restores one in place, then says where it stands at the top of the page', async () => {
      routes[`GET ${E}/bindings`] = () => json({ items: [], nextCursor: null });
      const bodies: unknown[] = [];
      answer = async (request) => {
        bodies.push(await request.json());
        if (request.url.endsWith('/confirmations')) return json({ id: 'c', token: 'tk' }, 201);
        database = { ...database, restore: { ...RESTORE, inPlace: true } };
        return json(database, 202);
      };
      await open(`${detail}?section=backups`);
      expect(text()).toContain('A restore goes into a new database by default');
      await press('Restore');
      await press('In place');
      const name = element().querySelector<HTMLInputElement>('#restore-name');
      if (!name) throw new Error('missing name');
      name.value = 'pg-factures';
      name.dispatchEvent(new Event('input'));
      harness.fixture.detectChanges();
      await press('Restore in place');
      expect(bodies).toEqual([
        { action: 'database.restore', target: DATABASE.id, name: 'pg-factures' },
        { confirmation: 'tk' },
      ]);
      expect(sent.at(-1)).toBe(`POST ${B}/${good.id}/restore`);
      expect(text()).toContain('A backup is being restored beside it');
      // It runs, and nothing else can be asked of it.
      expect(text()).toContain('live');
      expect(button('Restart')).toBeUndefined();
      expect(button('Back up')).toBeUndefined();
    });

    it('says what a restore in place left undone, with the server it left behind', async () => {
      database = {
        ...database,
        restore: {
          ...RESTORE,
          inPlace: true,
          state: 'incomplete',
          failure: 'secret words',
          applications: [
            { id: APP, name: 'api-facturation', reason: 'volumes', message: 'secret words' },
          ],
        },
        formerServers: [{ id: 'n9', name: 'srv-old-1' }],
      };
      await open(detail);
      expect(text()).toContain('srv-old-1 does not answer, and may still run this database');
      expect(text()).toMatch(/api-facturation\s*its volumes are on another server/);
      expect(text()).not.toContain('secret words');
      expect(button('Back up')).toBeDefined();
      await open(`${detail}?section=storage`);
      const there = [...element().querySelectorAll('a')].find(
        (one) => one.textContent === 'See it there',
      );
      expect(there?.getAttribute('href')).toBe(
        `/orgs/${ORG}/projects/${PROJECT}/environments/${ENV}`,
      );
      database = {
        ...database,
        formerServers: [],
        restore: {
          ...RESTORE,
          inPlace: true,
          state: 'failed',
          failure: 'The backup was not restored: the archive is not in the bucket.',
        },
      };
      await open(`/orgs/${ORG}/servers`);
      await open(detail);
      expect(text()).toContain('did not hold: this database has the data it had.');
      expect(text()).toContain('the archive is not in the bucket.');
    });

    it('says in French that a restore failed, and what starting the database does', async () => {
      TestBed.inject(I18n).use('fr');
      database = {
        ...database,
        state: 'failed',
        failure: 'The archive is not in the bucket.',
        restore: {
          ...RESTORE,
          state: 'failed',
          failure: 'The archive is not in the bucket.',
          endedAt: hours(0.5),
        },
      };
      await open(detail);
      expect(alert()).toContain('La démarrer restaure sa sauvegarde de nouveau, depuis le début.');
      expect(alert()).not.toContain('ses données');
      expect(button('Démarrer')).toBeDefined();
    });

    it('makes one now, follows it and can give it up', async () => {
      const copying = {
        ...good,
        id: good.id.replace(/1$/, '3'),
        state: 'copying',
        endedAt: null,
      } as const;
      routes[`POST ${B}`] = () => {
        backups = [{ ...copying, sizeBytes: null, scheduled: false }, good];
        return json(backups[0], 201);
      };
      routes[`POST ${B}/${copying.id}/cancel`] = () => {
        backups = [{ ...copying, state: 'cancelling' }, good];
        return json(backups[0]);
      };
      await open(detail);
      await press('Back up');
      expect(element().querySelector('h2')?.textContent).toBe('Backups');
      expect(text()).toContain('copying');
      expect(text()).toContain('stored, encrypted');
      await press('Cancel');
      expect(sent).toEqual([`POST ${B}`, `POST ${B}/${copying.id}/cancel`]);
      expect(text()).toContain('being cancelled');
      expect(button('Cancel')).toBeUndefined();
    });

    it('says in French where to connect a storage when there is none', async () => {
      TestBed.inject(I18n).use('fr');
      routes[`POST ${B}`] = () =>
        json({ code: 'backup_target_missing', detail: 'secret words' }, 409);
      await open(detail);
      await press('Sauvegarder');
      expect(alert()).toContain("n'a pas encore de stockage de sauvegarde");
      expect(element().querySelector('[role=alert] a')?.getAttribute('href')).toBe(
        `/orgs/${ORG}/integrations`,
      );
      expect(text()).not.toContain('secret words');
      expect(button('Sauvegarder')?.disabled).toBe(false);
    });

    it('sets a first schedule, without asking who administers the environment', async () => {
      database = { ...database, backup: DATABASE.backup };
      let body: unknown;
      answer = async (request) => {
        body = await request.json();
        database = { ...database, backup: { ...DATABASE.backup, schedule } };
        return new Response(null, { status: 204 });
      };
      await open(`${detail}?section=backups`);
      expect(text()).toContain('This database is not backed up');
      await press('Set a schedule');
      await choose('schedule-every', { value: 'week' });
      await settle();
      const time = element().querySelector<HTMLInputElement>('#schedule-time');
      if (!time) throw new Error('missing time');
      time.value = '23:30';
      time.dispatchEvent(new Event('input'));
      await settle();
      // The page reads the database again meanwhile: what was chosen stays.
      database = { ...database };
      // Proposed with its cost, and off until someone wants it.
      expect(text()).toContain('some storages charge for that');
      const tests = element().querySelector<HTMLInputElement>('#schedule-tests');
      expect(tests?.checked).toBe(false);
      tests?.click();
      await press('Save the schedule');
      expect(body).toEqual({ cron: '30 23 * * 0', keep: 14, restoreTests: true });
      expect(sent).toEqual([`POST ${E}/databases/${DATABASE.id}/backup-schedule`]);
      expect(element().querySelector('form')).toBeNull();
    });

    it('offers to change a schedule only to those who may, and tells the others who can', async () => {
      await open(`${detail}?section=backups`);
      expect(button('Change')).toBeUndefined();
      expect(button('Remove')).toBeUndefined();
      expect(text()).toContain('An administrator of this environment changes the schedule');
      routes[`GET ${E}/bindings`] = () => json({ items: [], nextCursor: null });
      routes[`POST ${E}/databases/${DATABASE.id}/backup-schedule/remove`] = () => {
        database = { ...database, backup: { ...database.backup, schedule: null } };
        return new Response(null, { status: 204 });
      };
      await open(`/orgs/${ORG}/servers`);
      await open(`${detail}?section=backups`);
      expect(text()).not.toContain('An administrator of this environment changes');
      await press('Remove');
      expect(sent).toEqual([]);
      expect(text()).toContain('Those it made stay');
      await press('Remove the schedule');
      expect(sent).toHaveLength(1);
      expect(text()).toContain('its last backup only gets older');
    });

    it('deletes one on the name of its database, and says what becomes of the archive', async () => {
      routes[`GET ${E}/bindings`] = () => json({ items: [], nextCursor: null });
      const left = {
        ...good,
        id: 'b2',
        destination: { ...good.destination, retention: 'bucket' as const },
      };
      backups = [good, left];
      const bodies: unknown[] = [];
      answer = async (request) => {
        bodies.push(await request.json());
        if (request.url.endsWith('/confirmations')) return json({ id: 'c', token: 'tk' }, 201);
        backups = [left];
        return new Response(null, { status: 204 });
      };
      await open(`${detail}?section=backups`);
      const dialog = () =>
        element().querySelector('[role=alertdialog]')?.textContent.replace(/\s+/g, ' ') ?? '';
      const type = (name: string) => {
        const field = element().querySelector<HTMLInputElement>('#confirm-name');
        if (!field) throw new Error('missing field');
        field.value = name;
        field.dispatchEvent(new Event('input'));
        harness.fixture.detectChanges();
      };
      await press('Delete');
      expect(dialog()).toContain('Its archive is deleted from the bucket atelier-nord-backups');
      expect(dialog()).not.toContain('It is the last good backup');
      type('pg-facture');
      expect(button('Delete the backup')?.disabled).toBe(true);
      type('pg-factures');
      await press('Delete the backup');
      expect(bodies).toEqual([
        { action: 'backup.delete', target: good.id, name: 'pg-factures' },
        { confirmation: 'tk' },
      ]);
      expect(sent.at(-1)).toBe(`POST ${E}/backups/${good.id}/remove`);
      expect(dialog()).toBe('');
      await press('Delete');
      expect(dialog()).toContain('its archive stays in the bucket atelier-nord-backups');
      expect(dialog()).toContain('It is the last good backup of this database');
    });

    it('keeps listing those of deleted databases, each database on its own', async () => {
      const of = (folder: string, id: string) => ({
        ...good,
        id,
        databaseId: null,
        databaseName: 'pg-ancienne',
        destination: { ...good.destination, objectKey: `databases/${folder}/x.dump.age` },
      });
      routes[`GET ${E}/backups`] = () =>
        json({
          items: [
            of('pg-ancienne-1', 'o1'),
            of('pg-ancienne-1', 'o2'),
            of('pg-ancienne-2', 'o3'),
            // Asked for apart too, in a list of its own.
            {
              ...VOLUME_BACKUP,
              id: 'v1',
              volumeId: null,
              applicationId: null,
              destination: { ...good.destination, objectKey: 'volumes/shop-uploads-1/x.tar.age' },
            },
          ],
          truncated: true,
        });
      await open(`/orgs/${ORG}/databases`);
      // Asked for apart: those of live databases would fill the list (the API's own test).
      expect(asked).toContain(`${E}/backups?deleted=true`);
      expect(asked).toContain(`${E}/backups?deleted=true&subject=volume`);
      const section = () => element().querySelector('[aria-labelledby=orphans-title]');
      const rows = [...(section()?.querySelectorAll('li') ?? [])].map((row) =>
        row.textContent.replace(/\s+/g, ' '),
      );
      expect(rows).toHaveLength(3);
      expect(section()?.querySelector('h2')?.textContent).toContain('databases and volumes');
      // Its archive goes back into an application, from that one's page.
      expect(rows[2]).toContain('web · uploads Volume · Client Lumen · production · 1 good backup');
      expect(rows[0]).toContain('PostgreSQL 18 · Client Lumen · production · 2 good backups');
      expect(rows[1]).toContain('1 good backup');
      expect(section()?.textContent).toContain(
        'Only the 100 latest are listed for Client Lumen · production.',
      );
      await press('Show');
      expect(section()?.querySelectorAll('ul ul li')).toHaveLength(2);
      // Who does not administer the environment reads them, without a button that fails.
      expect(button('Delete')).toBeUndefined();
      const restore = [...(section()?.querySelectorAll('button') ?? [])].find(
        (one) => one.textContent.trim() === 'Restore',
      );
      restore?.click();
      await settle();
      expect(section()?.textContent).toContain('is created with its data');
      expect(button('Create pg-ancienne-restore')).toBeDefined();
      routes[`GET ${E}/backups`] = () => json({}, 503);
      await open(`/orgs/${ORG}/servers`);
      await open(`/orgs/${ORG}/databases`);
      expect(section()?.querySelector('[role=alert]')?.textContent).toContain('could not be read');
    });

    it('proposes a backup before a database is deleted, with what outlives it', async () => {
      backups = [good, { ...good, id: 'b2' }];
      routes[`POST ${B}`] = () => json({ ...good, id: 'b3', state: 'starting' }, 201);
      await open(`${detail}?section=danger`);
      await press('Delete');
      expect(text()).toContain('Its last good backup is from 8 h ago: what was written since is');
      expect(text()).toContain('2 good backups stay in the bucket atelier-nord-backups.');
      expect(text()).not.toContain('keeps no copy');
      await press('Back it up first');
      expect(sent).toEqual([`POST ${B}`]);
      expect(element().querySelector('h2')?.textContent).toBe('Backups');
      database = { ...database, backup: DATABASE.backup };
      await open(`/orgs/${ORG}/servers`);
      await open(`${detail}?section=danger`);
      await press('Delete');
      expect(text()).toContain('Shipkeep keeps no copy of it');
    });

    it('says in red that a backup is late, why, and what its last due time met', async () => {
      TestBed.inject(I18n).use('fr');
      const failure = { reason: 'storage_full', message: 'secret words' } as const;
      backups = [
        { ...good, id: 'b9', state: 'failed', failure, sizeBytes: null, createdAt: hours(3) },
      ];
      database = {
        ...database,
        backup: {
          ...DATABASE.backup,
          lastSucceededAt: hours(80),
          level: 'late',
          schedule: {
            ...schedule,
            skipped: { at: hours(1), reason: 'database_not_running', message: 'secret words' },
          },
        },
      };
      await open(`${detail}?section=backups`);
      expect(alert()).toContain("date d'il y a 3 j");
      expect(text()).toContain('La base ne tournait pas.');
      expect(text()).toContain("Il n'y a plus de place dans le bucket.");
      expect(text()).not.toContain('secret words');
    });
  });

  describe('its restore tests (ADR 0038, section 7)', () => {
    const B = `${E}/databases/${DATABASE.id}/backups`;
    const schedule = {
      cron: '0 2 * * *',
      keep: 14,
      retention: 'shipkeep' as const,
      nextRunAt: '2026-12-20T02:00:00Z',
      skipped: null,
    };
    const stand = (
      restoreTests: Partial<Database['backup']['restoreTests']>,
      restoreTest: typeof BACKUP.restoreTest,
    ) => {
      database = {
        ...database,
        backup: {
          ...DATABASE.backup,
          level: 'current',
          lastSucceededAt: BACKUP.endedAt,
          schedule,
          restoreTests: { ...DATABASE.backup.restoreTests, enabled: true, ...restoreTests },
        },
      };
      routes[`GET ${B}`] = () => json({ items: [{ ...BACKUP, restoreTest }] });
    };

    it('show that a backup came back', async () => {
      stand({ level: 'current', lastPassedAt: new Date().toISOString() }, RESTORE_TEST);
      await open(`${detail}?section=backups`);
      expect(text()).toContain('every week, the last test passed just now');
      expect(text()).toContain('encrypted, verified');
      expect(element().querySelector('[role=alert]')).toBeNull();
      await open(`/orgs/${ORG}/databases`);
      expect(text()).toContain('encrypted, verified');
    });

    it('say in red, in French, that one would not, and why, in the words of the page', async () => {
      TestBed.inject(I18n).use('fr');
      const failed = {
        ...RESTORE_TEST,
        state: 'failed',
        reason: 'archive_missing',
        message: 'secret words',
      } as const;
      stand({ level: 'failed', last: failed }, failed);
      await open(`${detail}?section=backups`);
      const alert = element().querySelector('[role=alert]')?.textContent;
      expect(alert).toContain('La dernière sauvegarde testée ne reviendrait pas');
      expect(alert).toContain("L'archive n'est plus dans le bucket.");
      expect(element().querySelector('ul[aria-label="Sauvegardes"]')?.textContent).toContain(
        'ne reviendrait pas',
      );
      expect(text()).not.toContain('secret words');
    });

    it('tell that one was not run, and what its server still holds, without alarm', async () => {
      const skipped = {
        ...RESTORE_TEST,
        state: 'skipped',
        reason: 'no_memory',
        clearing: true,
      } as const;
      stand({ level: 'pending', nextAt: '2026-12-20T02:00:00Z', last: skipped }, skipped);
      await open(`${detail}?section=backups`);
      expect(text()).toContain('The last test was not run. The server had no memory left');
      expect(text()).toContain('It goes by itself.');
      expect(text()).toContain('stored, encrypted');
      expect(element().querySelector('[role=alert]')).toBeNull();
    });
  });

  describe('creating one', () => {
    const type = (id: string, value: string) => {
      const field = element().querySelector<HTMLInputElement>(`[id$="-${id}"]`);
      if (!field) throw new Error(`no field ${id}`);
      field.value = value;
      field.dispatchEvent(new Event('input'));
      field.dispatchEvent(new Event('blur'));
    };
    const alert = () =>
      element().querySelector('form [role=alert]')?.textContent.replace(/\s+/g, ' ') ?? '';

    it('sends what was chosen, and opens the page of the new database', async () => {
      let body: unknown;
      answer = (request) =>
        request.json().then((value: unknown) => {
          body = value;
          return json({ ...DATABASE, state: 'creating' }, 201);
        });
      await open(`/orgs/${ORG}/databases/new?project=${PROJECT}&environment=${ENV}`);
      // What the control plane takes when nothing is said.
      for (const [id, value] of [
        ['version', '18'],
        ['server', ''],
        ['cores', '1'],
        ['memoryGib', '1'],
        ['diskGib', '10'],
      ]) {
        const field = element().querySelector<HTMLElement>(`[id$="-${id}"]`);
        expect(field instanceof HTMLInputElement ? field.value : field?.dataset['value']).toBe(
          value,
        );
      }
      type('name', 'pg-factures');
      await choose(element().querySelector('[id$="-version"]')?.id ?? '', { value: '17' });
      type('cores', '0.5');
      type('memoryGib', '2');
      await press('Create the database');
      expect(sent).toEqual([`POST ${E}/databases`]);
      expect(body).toEqual({
        name: 'pg-factures',
        engine: 'postgresql',
        major: '17',
        cpuMillis: 500,
        memoryBytes: 2 * 2 ** 30,
        diskBytes: 10 * 2 ** 30,
      });
      expect(element().querySelector('h1')?.textContent).toBe('pg-factures');
    });

    it('offers each engine with its own versions and least memory, the one asked for chosen', async () => {
      let body: unknown;
      answer = (request) =>
        request.json().then((value: unknown) => {
          body = value;
          return json({ ...DATABASE, engine: 'mariadb', state: 'creating' }, 201);
        });
      const chosen = () =>
        element().querySelector<HTMLInputElement>('input[name=database-engine]:checked')?.id;
      const version = () => element().querySelector('[id$="-version"]')?.id ?? '';
      const versions = () => offered(version());
      await open(`/orgs/${ORG}/databases/new?engine=mysql`);
      expect(chosen()).toBe('database-engine-mysql');
      expect(versions()).toEqual(['9.7', '8.4']);
      expect(element().querySelector<HTMLInputElement>('[id$="-name"]')?.placeholder).toBe(
        'mysql-boutique',
      );
      expect(text()).toContain('From 0.5 to 1024');
      type('name', 'ma-base');
      type('memoryGib', '0.25');
      await press('Create the database');
      expect(sent).toEqual([]);
      expect(element().querySelector('[id$="-memoryGib"]')?.getAttribute('aria-invalid')).toBe(
        'true',
      );
      // MariaDB runs with that much, and its versions replace MySQL's.
      element().querySelector<HTMLInputElement>('#database-engine-mariadb')?.click();
      await settle();
      expect(versions()).toEqual(['12.3', '11.8']);
      expect(valueOf(version())).toBe('12.3');
      await press('Create the database');
      expect(body).toMatchObject({
        name: 'ma-base',
        engine: 'mariadb',
        major: '12.3',
        memoryBytes: 2 ** 28,
      });
    });

    it('says what Redis holds of the memory chosen, and gives its disk what that takes', async () => {
      let body: unknown;
      answer = (request) =>
        request.json().then((value: unknown) => {
          body = value;
          return json({ ...DATABASE, engine: 'redis', state: 'creating' }, 201);
        });
      const disk = () => element().querySelector<HTMLInputElement>('[id$="-diskGib"]');
      await open(`/orgs/${ORG}/databases/new?engine=redis`);
      expect(text()).toContain('Redis keeps its data in memory: 338');
      expect(text()).toContain('it refuses writes and still reads');
      expect(disk()?.value).toBe('10');
      // Nobody chose the disk: it follows.
      type('memoryGib', '16');
      await settle();
      expect(text()).toContain('Redis keeps its data in memory: 5.3');
      expect(disk()?.value).toBe('22');
      expect(text()).toContain('From 22 to 1024');
      // Somebody did: it stays, and is refused.
      type('diskGib', '21');
      type('name', 'sessions');
      await press('Create the database');
      expect(sent).toEqual([]);
      expect(disk()?.getAttribute('aria-invalid')).toBe('true');
      type('diskGib', '22');
      await press('Create the database');
      expect(body).toMatchObject({
        engine: 'redis',
        memoryBytes: 2 ** 34,
        diskBytes: 22 * 2 ** 30,
      });
      // The other engines say nothing of it.
      await open(`/orgs/${ORG}/databases/new?engine=mysql`);
      expect(text()).not.toContain('keeps its data in memory');
    });

    it('names the license of MongoDB, and takes no disk smaller than it needs', async () => {
      const disk = () => element().querySelector<HTMLInputElement>('[id$="-diskGib"]');
      await open(`/orgs/${ORG}/databases/new?engine=mongodb`);
      expect(text()).toContain('SSPL-1.0');
      expect(text()).toContain('is not an open source one');
      expect(text()).toContain('From 1 to 1024');
      expect(text()).toContain('From 5 to 1024');
      expect(disk()?.value).toBe('10');
      type('diskGib', '4');
      type('name', 'catalogue');
      await press('Create the database');
      expect(sent).toEqual([]);
      expect(disk()?.getAttribute('aria-invalid')).toBe('true');
      // The other licenses need no word more, and the disk of the others starts lower.
      await open(`/orgs/${ORG}/databases`);
      await open(`/orgs/${ORG}/databases/new?engine=postgresql`);
      expect(text()).not.toContain('open source');
      expect(text()).not.toContain('From 5 to 1024');
    });

    it('creates nothing while the engines are not read, and reads them again when asked', async () => {
      const engines = routes[`GET ${E}/database-engines`];
      routes[`GET ${E}/database-engines`] = () => json({}, 503);
      await open(`/orgs/${ORG}/databases/new?engine=unheard-of`);
      expect(alert()).toContain('The engines could not be read.');
      expect(button('Create the database')?.disabled).toBe(true);
      if (engines) routes[`GET ${E}/database-engines`] = engines;
      await press('Try again');
      expect(alert()).toBe('');
      expect(element().querySelectorAll('input[name=database-engine]')).toHaveLength(5);
      // One that is not offered is not chosen.
      expect(
        element().querySelector<HTMLInputElement>('#database-engine-postgresql')?.checked,
      ).toBe(true);
      expect(button('Create the database')?.disabled).toBe(false);
    });

    it('is where the cards of a new resource lead, each with its engine', async () => {
      await open(`/orgs/${ORG}/new`);
      for (const [name, engine] of [
        ['MySQL', 'mysql'],
        ['MariaDB', 'mariadb'],
        ['Redis', 'redis'],
        ['MongoDB', 'mongodb'],
        ['PostgreSQL', 'postgresql'],
      ]) {
        await open(`/orgs/${ORG}/new`);
        const card = [...element().querySelectorAll('sk-brand')]
          .map((logo) => logo.closest('.rounded-2xl'))
          .find((one) => one?.querySelector('.font-medium')?.textContent.trim().startsWith(name));
        card?.querySelector('button')?.click();
        await settle();
        expect(
          element().querySelector<HTMLInputElement>(`#database-engine-${engine}`)?.checked,
        ).toBe(true);
      }
    });

    it('sends nothing the control plane would refuse, and says what it accepts', async () => {
      await open(`/orgs/${ORG}/databases/new`);
      type('name', 'Factures');
      type('memoryGib', '0.1');
      await press('Create the database');
      expect(sent).toEqual([]);
      for (const id of ['name', 'memoryGib'])
        expect(element().querySelector(`[id$="-${id}"]`)?.getAttribute('aria-invalid')).toBe(
          'true',
        );
    });

    it('gives each server’s reason, then can be tried again at once', async () => {
      const refuse = (code: string, servers: unknown) => {
        answer = () =>
          Promise.resolve(json({ code, detail: 'secret words', details: { servers } }, 409));
      };
      TestBed.inject(I18n).use('fr');
      await open(`/orgs/${ORG}/databases/new`);
      expect(text()).toContain('Mémoire (Gio)');
      expect(text()).not.toContain('GiB');
      type('name', 'pg-factures');
      refuse('database_not_placed', [
        { name: 'srv-par-1', reason: 'memory' },
        { name: 'srv-fra-1', reason: 'agent_too_old' },
        { name: 'srv-fra-2', reason: 'processor' },
        { name: 'srv-fra-3', reason: 'kernel' },
      ]);
      await press('Créer la base');
      expect(alert()).toContain('Aucun serveur ne peut faire tourner cette base :');
      expect(alert()).toMatch(/srv-par-1\s*pas assez de mémoire libre/);
      expect(alert()).toMatch(/srv-fra-1\s*son agent est trop ancien/);
      expect(alert()).toMatch(/srv-fra-2\s*son processeur n'a pas AVX/);
      expect(alert()).toMatch(/srv-fra-3\s*ce moteur ne démarre pas sur son noyau/);
      expect(element().querySelector('form [role=alert] a')?.getAttribute('href')).toBe(
        `/orgs/${ORG}/servers`,
      );
      refuse('database_not_placed', []);
      await press('Créer la base');
      expect(alert()).toContain("ajoutez-en un d'abord");
      // A reason this version does not know is not repeated.
      refuse('database_not_placed', [{ name: 'srv-par-1', reason: '<b>full</b>' }]);
      await press('Créer la base');
      expect(alert()).not.toContain('full');
      refuse('database_name_taken', undefined);
      await press('Créer la base');
      expect(alert()).toContain('porte déjà ce nom');
      expect(alert()).not.toContain('secret words');
      expect(sent).toHaveLength(4);
    });

    it('asks for an environment when there is none', async () => {
      routes[`GET ${O}/projects`] = () => page([]);
      await open(`/orgs/${ORG}/databases/new`);
      expect(text()).toContain('create a project and an environment first');
      expect(element().querySelector('form')).toBeNull();
    });
  });
});
