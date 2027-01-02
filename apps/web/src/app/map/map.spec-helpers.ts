import { type EnvironmentRef } from '../delivery/delivery-api';

import {
  type ApplicationLoss,
  type EnvironmentMap,
  type MapApplication,
  type MapDatabase,
  type ServerLoss,
} from './map-api';

export const REF: EnvironmentRef = { organizationId: 'o', projectId: 'p', environmentId: 'e' };
export const NOW = Date.parse('2027-01-01T12:00:00Z');
export const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

export const FSN = { id: 's-fsn', name: 'fsn-1', status: 'ready' } as const;
export const PAR = { id: 's-par', name: 'par-1', status: 'ready' } as const;

export const mapApplication = (
  name: string,
  over: Partial<MapApplication> = {},
): MapApplication => ({
  id: `a-${name}`,
  name,
  source: 'git',
  repository: { fullName: `acme/${name}`, branch: 'main' },
  image: null,
  state: 'running',
  release: 3,
  asked: 1,
  domains: [],
  servers: [{ id: FSN.id, replicas: 1, running: 1 }],
  volumes: [],
  deployment: {
    id: `d-${name}`,
    state: 'succeeded',
    stop: false,
    maintenance: null,
    recreate: false,
    startedAt: hoursAgo(2),
    finishedAt: hoursAgo(2),
  },
  ...over,
});
export const domain = (hostname: string, over = {}): MapApplication['domains'][number] => ({
  hostname,
  automatic: false,
  https: true,
  ...over,
});

export const mapDatabase = (
  name: string,
  engine: 'postgresql' | 'redis' | 'mongodb',
  {
    server = FSN,
    backedUpAt = null as string | null,
    ...over
  }: Partial<MapDatabase> & {
    backedUpAt?: string | null;
  } = {},
): MapDatabase =>
  ({
    id: `b-${name}`,
    name,
    engine,
    major: '18',
    state: 'running',
    server: { id: server.id, name: server.name },
    container: { state: 'running', observedAt: hoursAgo(0) },
    diskBytes: 10 * 2 ** 30,
    volume: {
      name: 'data',
      path: '/data',
      usedBytes: 4.2 * 2 ** 30,
      measuredAt: hoursAgo(0),
      usage: null,
    },
    backup: {
      level: backedUpAt ? 'current' : 'none',
      lastSucceededAt: backedUpAt,
      schedule: null,
    },
    restore: null,
    updatedAt: hoursAgo(300),
    ...over,
  }) as unknown as MapDatabase;

const link = (from: string, to: string, ...variables: string[]) => ({ from, to, variables });

/** The shop that the map was designed with. */
export const shop = (): EnvironmentMap => ({
  applications: [
    mapApplication('admin', {
      source: 'image',
      repository: null,
      image: 'ghcr.io/acme/admin:2.4',
      servers: [{ id: PAR.id, replicas: 1, running: 1 }],
      domains: [domain('admin.example.com')],
      deployment: {
        id: 'd-admin',
        state: 'health_checking',
        stop: false,
        maintenance: null,
        recreate: false,
        startedAt: hoursAgo(0),
        finishedAt: null,
      },
    }),
    mapApplication('api', { domains: [domain('api.example.com')] }),
    mapApplication('search', {
      servers: [{ id: PAR.id, replicas: 1, running: 1 }],
      volumes: [{ id: 'v-index', name: 'index', serverId: PAR.id, lastBackupAt: hoursAgo(9) }],
    }),
    mapApplication('web', {
      asked: 2,
      domains: [domain('shop.example.com')],
      servers: [
        { id: FSN.id, replicas: 1, running: 1 },
        { id: PAR.id, replicas: 1, running: 1 },
      ],
    }),
    mapApplication('worker'),
  ],
  databases: [
    mapDatabase('cache', 'redis'),
    mapDatabase('catalog', 'mongodb', { server: PAR, backedUpAt: hoursAgo(11) }),
    mapDatabase('orders', 'postgresql', { backedUpAt: hoursAgo(3) }),
  ],
  servers: [FSN, PAR],
  links: [
    link('a-web', 'a-api', 'API_URL'),
    link('a-api', 'b-orders'),
    link('a-api', 'b-cache', 'REDIS_URL'),
    link('a-worker', 'b-orders'),
    link('a-worker', 'b-cache', 'REDIS_URL'),
    link('a-search', 'b-catalog'),
    link('a-admin', 'b-catalog'),
  ],
  truncated: false,
});

export const applicationLoss = (
  id: string,
  over: Partial<ApplicationLoss> = {},
): ApplicationLoss => ({
  id,
  state: 'down',
  running: 0,
  databases: [],
  volumes: [],
  recovery: 'redeploy',
  servers: [{ id: PAR.id, name: PAR.name, replicas: 1 }],
  refusal: null,
  ...over,
});

/** What the control plane answers about that shop without fsn-1. */
export const withoutFsn = (): ServerLoss => ({
  server: FSN,
  applications: [
    applicationLoss('a-api', { databases: ['b-orders', 'b-cache'] }),
    applicationLoss('a-web', {
      state: 'degraded',
      running: 1,
      servers: [{ id: PAR.id, name: PAR.name, replicas: 2 }],
    }),
    applicationLoss('a-worker', { databases: ['b-orders', 'b-cache'] }),
  ],
  databases: [
    { id: 'b-cache', lastBackupAt: null },
    { id: 'b-orders', lastBackupAt: hoursAgo(3) },
  ],
  volumes: [],
  truncated: false,
});
