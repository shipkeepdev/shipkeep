import type { ShipkeepConfig } from '@shipkeep/config-schema';
import type { DomainEvent } from '@shipkeep/domain';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { NodeView } from '../domain/placement';

import { ApplicationRoutes } from './application-routes';

const NOW = new Date('2026-12-23T12:00:00Z');
const APPLICATION = {
  id: 'app',
  organizationId: 'org',
  projectId: 'project',
  environmentId: 'environment',
  name: 'web',
  repository: null,
};
const node = (id: string, addresses: Partial<NodeView> = {}): NodeView => ({
  id,
  name: id,
  status: 'ready',
  lastHeartbeatAt: NOW,
  labels: {},
  facts: {},
  ...addresses,
});
const config = (fields: Partial<ShipkeepConfig> = {}): ShipkeepConfig => ({
  version: 1,
  name: 'web',
  build: { type: 'image', image: 'ghcr.io/acme/web:1' },
  run: { port: 3000 },
  ...fields,
});

function setup(options: { label?: string; nameTaken?: boolean; elsewhere?: string[] } = {}) {
  let label = options.label;
  let held: string[] = [];
  const events: DomainEvent[] = [];
  const labels: string[] = [];
  const routes = new ApplicationRoutes(
    {
      addressLabel: (_application, choose) => {
        label ??= choose(options.nameTaken ?? false);
        labels.push(label);
        return Promise.resolve(label);
      },
      claimAutomatic: (_application, hostnames) => {
        const mine = hostnames.filter((name) => !options.elsewhere?.includes(name));
        const claimed = mine.filter((name) => !held.includes(name));
        held = mine;
        return Promise.resolve({ mine: new Set(mine), claimed });
      },
    },
    {
      publish: (batch: DomainEvent[]) => {
        events.push(...batch);
        return Promise.resolve();
      },
    } as unknown as DomainEventBus,
    'panel.example.com',
  );
  return {
    labels,
    events,
    held: () => held,
    on: async (fields: Partial<ShipkeepConfig>, ...nodes: NodeView[]) =>
      (await routes.on(APPLICATION, config(fields), nodes, NOW)).map((each) => [
        each.node.id,
        each.route.tls,
        ...each.route.hosts,
      ]),
  };
}

describe('ApplicationRoutes', () => {
  const plain = node('plain', { publicAddresses: ['203.0.113.7'] });
  const apps = node('apps', { applicationDomain: 'apps.example.com', publicAddresses: [] });

  it('routes the domains on every server, and gives nothing without the field', async () => {
    const { on, labels, events } = setup();
    expect(await on({ domains: ['www.example.com'] }, plain, apps)).toEqual([
      ['plain', 'auto', 'www.example.com'],
      ['apps', 'auto', 'www.example.com'],
    ]);
    expect(await on({}, plain)).toEqual([['plain', 'auto']]);
    expect(await on({ auto_domain: false }, plain)).toEqual([['plain', 'auto']]);
    expect(labels).toEqual([]);
    expect(events).toEqual([]);
  });

  it('gives each server its own address, under one label, and audits each', async () => {
    const { on, events, held } = setup();
    expect(await on({ auto_domain: true }, plain, apps, plain)).toEqual([
      ['plain', 'off', 'web.203-0-113-7.sslip.io'],
      ['apps', 'auto', 'web.apps.example.com'],
      ['plain', 'off', 'web.203-0-113-7.sslip.io'],
    ]);
    expect(held()).toEqual(['web.203-0-113-7.sslip.io', 'web.apps.example.com']);
    expect(events.map(({ type, payload }) => [type, payload])).toEqual(
      held().map((hostname) => [
        'domain.assigned',
        { projectId: 'project', environmentId: 'environment', applicationId: 'app', hostname },
      ]),
    );
    // The next deployment has them already.
    await on({ auto_domain: true }, plain, apps);
    expect(events).toHaveLength(2);
  });

  it('adds the address to the domains only where it is encrypted too', async () => {
    const fields = { auto_domain: true, domains: ['www.example.com'] };
    expect(await setup().on(fields, plain, apps)).toEqual([
      ['plain', 'auto', 'www.example.com'],
      ['apps', 'auto', 'www.example.com', 'web.apps.example.com'],
    ]);
  });

  it('lets the addresses go with the field', async () => {
    const { on, held } = setup();
    await on({ auto_domain: true }, apps);
    await on({ domains: ['www.example.com'] }, apps);
    expect(held()).toEqual([]);
  });

  it('has another label when the name is taken, and keeps the one it was given', async () => {
    const [[, , address = ''] = []] = await setup({ nameTaken: true }).on(
      { auto_domain: true },
      apps,
    );
    expect(address).toMatch(/^web-[a-z0-9]{6}\.apps\.example\.com$/);
    expect(await setup({ label: 'web-abc123' }).on({ auto_domain: true }, apps)).toEqual([
      ['apps', 'auto', 'web-abc123.apps.example.com'],
    ]);
  });

  it('leaves out an address that another application lists as its domain', async () => {
    const { on } = setup({ elsewhere: ['web.apps.example.com'] });
    expect(await on({ auto_domain: true }, apps, plain)).toEqual([
      ['apps', 'auto'],
      ['plain', 'off', 'web.203-0-113-7.sslip.io'],
    ]);
  });

  it('gives no label while no server has an address to give', async () => {
    const { on, labels } = setup();
    expect(await on({ auto_domain: true }, node('bare'))).toEqual([['bare', 'auto']]);
    expect(await on({ auto_domain: true, domains: ['www.example.com'] }, plain)).toEqual([
      ['plain', 'auto', 'www.example.com'],
    ]);
    expect(labels).toEqual([]);
  });
});
