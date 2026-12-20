import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding, withRouterConfig } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { EVENT_SOURCE } from '../delivery/live-events';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { I18n } from '../ui/i18n';

import { type Database } from './database-api';
import { DATABASE } from './database-view.spec-helpers';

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

describe('the Databases pages (ADR 0038)', () => {
  let harness: RouterTestingHarness;
  let routes: Partial<Record<string, () => Response>>;
  let sent: string[];
  let copied: string[];
  let database: Database;

  beforeEach(async () => {
    sent = [];
    copied = [];
    database = DATABASE;
    routes = {
      [`GET ${O}`]: () => json({ id: ORG, name: 'Atelier Nord', slug: 'atelier-nord', ...stamp }),
      [`GET ${O}/projects`]: () =>
        page([{ id: PROJECT, organizationId: ORG, name: 'Client Lumen', slug: 'lumen', ...stamp }]),
      [`GET ${O}/projects/${PROJECT}/environments`]: () =>
        page([{ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production', ...stamp }]),
      [`GET ${E}`]: () =>
        json({ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production', ...stamp }),
      [`GET ${E}/databases`]: () => json({ items: [database] }),
      [`GET ${E}/databases/${DATABASE.id}`]: () => json(database),
      [`GET ${E}/databases/${DATABASE.id}/logs`]: () => json({ kept: true, lines: [] }),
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
            const call = `${request.method} ${new URL(request.url).pathname}`;
            if (request.method === 'POST') sent.push(call);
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

  it('says that there is none, or that the list could not be read', async () => {
    routes[`GET ${E}/databases`] = () => json({ items: [] });
    await open(`/orgs/${ORG}/databases`);
    expect(text()).toContain('No database yet.');
    routes[`GET ${E}/databases`] = () => json({}, 500);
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
});
