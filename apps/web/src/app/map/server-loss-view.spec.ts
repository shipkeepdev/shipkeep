import { TestBed } from '@angular/core/testing';

import { AMBER, GREEN, RED } from '../dashboard/format';
import { I18n } from '../ui/i18n';

import { type ServerLoss } from './map-api';
import { services } from './map-model';
import {
  applicationLoss,
  domain,
  hoursAgo,
  mapApplication,
  NOW,
  PAR,
  REF,
  shop,
  withoutFsn,
} from './map.spec-helpers';
import { serverLossView } from './server-loss-view';

const all = services(shop(), REF, NOW);
const view = (over: Partial<ServerLoss> = {}, of = all) =>
  serverLossView({ ...withoutFsn(), ...over }, of, NOW);
const steps = (over?: Partial<ServerLoss>, of = all) => {
  const i18n = TestBed.inject(I18n);
  i18n.use('en');
  return view(over, of).steps.map(({ text }) => i18n.t(text.t, text.values));
};

describe('what would happen without a server', () => {
  it('says on each card what it would become, and why', () => {
    const { services: cards } = view();
    expect(cards.get('a-api')).toEqual({
      status: { label: 'offline', color: RED, pulse: 'flat' },
      reasons: [
        {
          t: 'Its databases {names} are on {server}',
          values: { names: { names: ['orders', 'cache'] }, server: 'fsn-1' },
        },
      ],
      touched: true,
      stops: true,
    });
    expect(cards.get('a-web')).toMatchObject({
      status: { label: 'weakened', color: AMBER, pulse: 'beats' },
      reasons: [
        { t: '{n} of {replicas} replicas left', values: { n: 1, replicas: 2 } },
        { t: '{name} no longer answers', values: { name: 'api' } },
      ],
      stops: false,
    });
    expect(cards.get('a-search')).toMatchObject({ touched: false, reasons: [] });
    expect(cards.get('b-orders')?.reasons).toEqual([
      { t: 'Up to {n} h of data lost', values: { n: 3 } },
    ]);
    expect(cards.get('b-cache')?.reasons).toEqual([{ t: 'No backup: everything is lost' }]);
  });

  it('warns about an application elsewhere that calls one that stops', () => {
    const map = shop();
    const applications = map.applications.map((one) =>
      one.name === 'web' ? { ...one, servers: [{ id: PAR.id, replicas: 1, running: 1 }] } : one,
    );
    const elsewhere = services({ ...map, applications }, REF, NOW);
    const { services: cards } = view(
      { applications: withoutFsn().applications.filter(({ id }) => id !== 'a-web') },
      elsewhere,
    );
    expect(cards.get('a-web')).toMatchObject({
      touched: true,
      stops: false,
      status: { label: 'weakened' },
      reasons: [{ t: '{name} no longer answers', values: { name: 'api' } }],
    });
  });

  it('counts the addresses that stop among those that answer now', () => {
    const { visitors, stopped, answering } = view();
    expect([stopped, answering]).toEqual([1, 3]);
    expect(visitors.map(({ address, outcome }) => [address.hostname, outcome])).toEqual([
      ['admin.example.com', 'answers'],
      ['api.example.com', 'stops'],
      ['shop.example.com', 'weakened'],
    ]);
  });

  it('does not blame the server for an address that does not answer already', () => {
    const map = shop();
    const applications = [
      ...map.applications,
      mapApplication('old', { state: 'stopped', domains: [domain('old.example.com')] }),
    ];
    const { visitors, answering } = view({}, services({ ...map, applications }, REF, NOW));
    expect(visitors.at(-1)).toMatchObject({ outcome: 'already' });
    expect(answering).toBe(3);
  });

  it('puts the data first, then what reads it, then the addresses', () => {
    expect(steps()).toEqual([
      'Restore orders on another server, from the last backup',
      'Create cache again, empty',
      'Deploy api, web, and worker again: there is room on par-1',
      'Check the DNS of api.example.com and shop.example.com: it must no longer lead to fsn-1',
    ]);
  });

  it('never calls movable what has files there, nor what no other server takes', () => {
    const files = { id: 'v', name: 'files', applicationId: 'a-web', lastBackupAt: hoursAgo(9) };
    const web = applicationLoss('a-web', { volumes: ['v'], recovery: 'restore', servers: [] });
    const only = (over: Partial<ServerLoss>) =>
      steps({ databases: [], volumes: [files], applications: [web], ...over })[0];
    expect(only({})).toBe('Restore the files of web on another server, then deploy it');
    expect(only({ volumes: [{ ...files, lastBackupAt: null }] })).toBe(
      'Deploy web on another server, without its files',
    );
    const refusal =
      'No node can run replica 1 of 1 (par-1: not enough free memory: a replica reserves 512 MiB and 64 MiB is left; lower resources.memory or place the application on another server).';
    const refused = applicationLoss('a-web', { recovery: 'refused', servers: [], refusal });
    const [step] = view({ databases: [], applications: [refused] }).steps;
    expect(step.text.t).toBe('Make room for {name}: no other server takes it now');
    expect(step.detail?.values).toMatchObject({ server: 'par-1', left: '64 MiB' });
    // Room is not what it lacks.
    const closed = applicationLoss('a-web', {
      state: 'maintenance',
      recovery: 'refused',
      servers: [],
      refusal: 'The application is in maintenance: leave maintenance before deploying it.',
    });
    expect(view({ databases: [], applications: [closed] }).steps[0]).toEqual({
      text: { t: 'End the maintenance of {name}, then deploy it again', values: { name: 'web' } },
    });
  });

  it('leaves automatic addresses out of the DNS to check: nobody wrote them', () => {
    const map = shop();
    const applications = map.applications.map((one) => ({
      ...one,
      domains: one.domains.map((each) => ({ ...each, automatic: true })),
    }));
    expect(steps({}, services({ ...map, applications }, REF, NOW)).join()).not.toContain('DNS');
  });

  it('advises the one thing that would help most', () => {
    expect(view().advice).toMatchObject({
      text: { values: { name: 'cache' } },
      link: expect.arrayContaining(['databases', 'b-cache']) as string[],
    });
    const orders = (hours: number) =>
      view({ databases: [{ id: 'b-orders', lastBackupAt: hoursAgo(hours) }] }).advice;
    expect(orders(3)?.text.t).toContain('every hour');
    expect(orders(24 * 9)?.text.t).toContain('every day');
    // Backed up every hour already: what is left to gain is a second replica.
    expect(orders(0.5)).toMatchObject({ text: { values: { name: 'api' } }, link: null });
  });

  it('says that nothing would be noticed when that is so', () => {
    const calm = view({ applications: [], databases: [] });
    expect(calm).toMatchObject({ stopped: 0, lost: [], steps: [], advice: null });
    expect([...calm.services.values()].some(({ touched }) => touched)).toBe(false);
  });

  it('shows what still has enough replicas as staying online', () => {
    const kept = applicationLoss('a-web', { state: 'running', running: 2, recovery: 'redeploy' });
    expect(view({ applications: [kept], databases: [] }).services.get('a-web')).toMatchObject({
      status: { label: 'stays online', color: GREEN },
      touched: true,
    });
  });
});
