import { AMBER, BLUE, GREEN, GREY, RED } from '../dashboard/format';

import { type MapApplication } from './map-api';
import { around, imageBrand, type Service, services, summary } from './map-model';
import { FSN, mapApplication, mapDatabase, NOW, PAR, REF, shop } from './map.spec-helpers';

const alone = (over: Parameters<typeof mapApplication>[1]): Service =>
  services(
    {
      applications: [mapApplication('web', over)],
      databases: [],
      servers: [],
      links: [],
      truncated: false,
    },
    REF,
    NOW,
  )[0];
const ended = (
  state: NonNullable<MapApplication['deployment']>['state'],
  over: Partial<NonNullable<MapApplication['deployment']>> = {},
): NonNullable<MapApplication['deployment']> => ({
  id: 'd',
  state,
  stop: false,
  maintenance: null,
  recreate: false,
  startedAt: '2027-01-01T10:00:00Z',
  finishedAt: '2027-01-01T10:01:00Z',
  ...over,
});

describe('the services of a map', () => {
  const all = services(shop(), REF, NOW);
  const named = (name: string) => all.find((one) => one.name === name) as Service;

  it('gives each one its neighbours on both sides, with the variables that name them', () => {
    expect(named('api').uses).toEqual([
      { id: 'b-orders', name: 'orders', variables: [] },
      { id: 'b-cache', name: 'cache', variables: ['REDIS_URL'] },
    ]);
    expect(named('api').usedBy).toEqual([{ id: 'a-web', name: 'web', variables: ['API_URL'] }]);
    expect([...around(named('api'))].sort()).toEqual(['a-api', 'a-web', 'b-cache', 'b-orders']);
  });

  it('says where each one comes from and leads to its page', () => {
    expect(named('web')).toMatchObject({
      brand: 'github',
      source: 'acme/web · main',
      link: ['/orgs', 'o', 'projects', 'p', 'environments', 'e', 'applications', 'a-web'],
      addresses: [{ hostname: 'shop.example.com', url: 'https://shop.example.com' }],
      servers: [
        { name: 'fsn-1', replicas: 1 },
        { name: 'par-1', replicas: 1 },
      ],
    });
    expect(named('admin')).toMatchObject({ brand: 'docker', source: 'ghcr.io/acme/admin:2.4' });
    expect(named('orders')).toMatchObject({
      brand: 'postgresql',
      source: 'PostgreSQL 18',
      link: ['/orgs', 'o', 'projects', 'p', 'environments', 'e', 'databases', 'b-orders'],
    });
  });

  it('shows a test address as it is opened, without HTTPS', () => {
    const one = alone({ domains: [{ hostname: 'web.sslip.io', automatic: true, https: false }] });
    expect(one.addresses[0].url).toBe('http://web.sslip.io');
  });

  it('warns about data without a backup, and only then', () => {
    expect(named('cache').backup).toEqual({ text: { t: 'No backup' }, color: AMBER, safe: false });
    expect(named('orders').backup).toEqual({
      text: { t: 'Backed up {n} h ago', values: { n: 3 } },
      safe: true,
    });
    expect(named('search').volumes).toMatchObject([
      { name: 'index', server: 'par-1', kept: { text: { values: { n: 9 } }, safe: true } },
    ]);
  });

  it('measures a disk against its size, in the color of what it needs', () => {
    expect(named('orders').disk).toMatchObject({ percent: 42, text: { t: '{used} of {size}' } });
    expect(named('orders').disk).not.toHaveProperty('color');
    const of = (volume: object) => {
      const database = mapDatabase('db', 'redis');
      const one = { ...database, volume: { ...database.volume, ...volume } };
      return services(
        { applications: [], databases: [one], servers: [], links: [], truncated: false },
        REF,
        NOW,
      )[0].disk;
    };
    expect(of({ usage: 'over' })?.color).toBe(RED);
    expect(of({ usage: 'high' })?.color).toBe(AMBER);
    expect(of({ usedBytes: null })).toMatchObject({
      percent: 0,
      text: { t: '{size}, not measured yet' },
    });
  });

  it.each([
    ['running', 'online', 'live', GREEN, 'beats'],
    ['degraded', 'partial', 'degraded', AMBER, 'beats'],
    ['down', 'down', 'not running', RED, 'flat'],
    ['stopped', 'off', 'stopped', GREY, 'flat'],
    ['maintenance', 'maintenance', 'in maintenance', AMBER, 'flat'],
    ['unknown', 'unknown', 'not seen yet', GREY, undefined],
  ] as const)(
    'reads %s from its replicas, whatever its deployments say',
    (state, health, label, color, pulse) => {
      const { status, ...one } = alone({ state, deployment: ended('failed') });
      expect(one.health).toBe(health);
      expect(status).toEqual({ label, color, ...(pulse ? { pulse } : {}) });
      expect(one.last).toBe('deployment failed');
    },
  );

  it('says how its last deployment ended only when it is not the release that serves', () => {
    expect(alone({ deployment: ended('rolled_back') }).last).toBe('rolled back');
    expect(alone({ deployment: ended('cancelled') }).last).toBe('deployment cancelled');
    expect(alone({ deployment: ended('succeeded') }).last).toBeNull();
    expect(alone({ deployment: null }).last).toBeNull();
  });

  it('never calls online what is on a server that does not answer', () => {
    const map = shop();
    const silent = services(
      {
        ...map,
        applications: map.applications.map((one) =>
          one.name === 'api' ? { ...one, state: 'down' as const } : one,
        ),
        servers: [{ ...FSN, status: 'down' }, PAR],
      },
      REF,
      NOW,
    );
    for (const name of ['api', 'orders'])
      expect(silent.find((one) => one.name === name)).toMatchObject({
        health: 'down',
        unreachable: true,
        runs: false,
        status: { label: 'server unreachable', color: RED, pulse: 'flat' },
      });
    expect(silent.find(({ name }) => name === 'catalog')).toMatchObject({
      health: 'online',
      unreachable: false,
    });
    // It does not run although its server answers: the cause is elsewhere.
    const down = map.applications.map((one) =>
      one.name === 'api' ? { ...one, state: 'down' as const } : one,
    );
    const api = services({ ...map, applications: down }, REF, NOW).find(
      (one) => one.name === 'api',
    );
    expect(api?.servers).toHaveLength(1);
    expect(api).toMatchObject({ health: 'down', unreachable: false, runs: false });
  });

  it('says what a deployment under way does, and no longer how the one before ended', () => {
    const one = alone({ deployment: ended('health_checking', { finishedAt: null }) });
    expect(one).toMatchObject({
      underway: true,
      last: null,
      status: { label: 'health check', color: BLUE, pulse: 'faint' },
    });
    const stopping = alone({ deployment: ended('starting', { finishedAt: null, stop: true }) });
    expect(stopping.status.label).toBe('stopping');
  });

  it('has nothing to measure nor to praise in what never ran', () => {
    expect(alone({ state: 'not_deployed', deployment: null, servers: [] })).toMatchObject({
      health: 'never',
      runs: false,
      status: { label: 'never deployed' },
      deployedAt: null,
    });
    expect(alone({ state: 'not_deployed', deployment: ended('failed') })).toMatchObject({
      health: 'down',
      runs: false,
      last: null,
      status: { label: 'failed', color: RED },
    });
  });

  it('sums the environment up, each service once, and only what there is', () => {
    expect(summary(all).map(({ n, other }) => [n, other])).toEqual([
      [7, '{n} services online'],
      [1, '{n} operations under way'],
    ]);
    expect(summary([alone({ state: 'down' }), alone({ state: 'degraded' })])).toMatchObject([
      { n: 1, color: AMBER },
      { n: 1, color: RED },
    ]);
    expect(summary([])).toEqual([]);
  });
});

describe('the mark of an image', () => {
  it.each([
    ['postgres:18', 'postgresql'],
    ['docker.io/library/redis:8-alpine', 'redis'],
    ['ghcr.io/umami-software/umami:postgresql-latest', 'umami'],
    ['registry.example.com:5000/team/shop:1', 'docker'],
    ['n8nio/n8n@sha256:0123', 'n8n'],
    ['constructor', 'docker'],
    ['', 'docker'],
  ])('%s is %s', (image, brand) => {
    expect(imageBrand(image)).toBe(brand);
  });
});
