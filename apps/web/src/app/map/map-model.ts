import {
  AMBER,
  deploymentStatus,
  GREEN,
  GREY,
  percent,
  RED,
  servingStatus,
  type Status,
} from '../dashboard/format';
import { ago, LEVELS } from '../data/backup-view';
import { databaseLink, databaseState, engineOf } from '../data/database-view';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { BRAND_NAMES, type BrandName } from '../shell/brands';

import {
  type EnvironmentMap,
  type MapApplication,
  type MapDatabase,
  type MapServer,
} from './map-api';

/** Another service, and the variables that name it: none when `databases` does. */
export interface Neighbour {
  readonly id: string;
  readonly name: string;
  readonly variables: readonly string[];
}
export interface Placement {
  readonly id: string;
  readonly name: string;
  readonly replicas: number;
}
export interface Address {
  readonly hostname: string;
  readonly url: string;
  readonly automatic: boolean;
}
/** What is kept of some data, in words and in the color of how well. */
export interface Kept {
  readonly text: Text;
  readonly color?: string;
  readonly safe: boolean;
}
export interface StoredVolume {
  readonly id: string;
  readonly name: string;
  readonly server: string;
  readonly kept: Kept;
}

/**
 * What counts for whoever uses it, whatever the words of its state: `off` and `maintenance` were
 * asked for, `never` ran yet, and nobody looked at an `unknown` one.
 */
export type Health = 'online' | 'partial' | 'down' | 'off' | 'maintenance' | 'never' | 'unknown';

/** An application or a database, as the three views show it. */
export interface Service {
  readonly id: string;
  readonly kind: 'application' | 'database';
  readonly name: string;
  /** The mark of what it is made of, null when nothing known says it. */
  readonly brand: BrandName | null;
  /** Where its code or its image comes from, or the version of its engine. Never translated. */
  readonly source: string;
  readonly health: Health;
  readonly status: Status;
  /** Something is being done to it now: the page reads the map again soon. */
  readonly underway: boolean;
  /** Whether it has processes to measure. */
  readonly runs: boolean;
  /** None of its servers answers: what it does now is not known, and nobody reaches it. */
  readonly unreachable: boolean;
  /** How its last deployment ended, when that tells another story than its state. */
  readonly last: string | null;
  readonly deployedAt: string | null;
  readonly link: readonly string[];
  readonly addresses: readonly Address[];
  readonly servers: readonly Placement[];
  readonly uses: readonly Neighbour[];
  readonly usedBy: readonly Neighbour[];
  readonly volumes: readonly StoredVolume[];
  readonly disk: {
    readonly text: Text;
    readonly percent: number;
    readonly color?: string;
  } | null;
  readonly backup: Kept | null;
}

const ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled', 'rolled_back']);
/** An outcome beside the state of the application: in few words, as a card has little room. */
const LAST: ReadonlyMap<string, string> = new Map([
  ['failed', 'deployment failed'],
  ['cancelled', 'deployment cancelled'],
  ['rolled_back', 'rolled back'],
]);
const UNREACHABLE: Status = { label: 'server unreachable', color: RED, pulse: 'flat' };

/** What an application does now, from its replicas: the same words as on its own page. */
function applicationState({ state, deployment }: MapApplication): {
  readonly health: Health;
  readonly status: Status;
} {
  switch (state) {
    case 'running':
      return { health: 'online', status: servingStatus(1, 1) };
    case 'degraded':
      return { health: 'partial', status: servingStatus(1, 2) };
    case 'down':
      return { health: 'down', status: servingStatus(0, 1) };
    case 'stopped':
      return { health: 'off', status: { ...deploymentStatus('succeeded', true), pulse: 'flat' } };
    case 'maintenance':
      return {
        health: 'maintenance',
        status: { ...deploymentStatus('succeeded', false, 'enter'), pulse: 'flat' },
      };
    case 'not_deployed':
      // Nothing ever ran, so there is no pulse: how the last attempt ended says it all.
      return deployment
        ? { health: 'down', status: deploymentStatus(deployment.state) }
        : { health: 'never', status: { label: 'never deployed', color: GREY } };
    default:
      return { health: 'unknown', status: { label: 'not seen yet', color: GREY } };
  }
}

const KNOWN: ReadonlySet<string> = new Set(BRAND_NAMES);
/** Images whose name is not the one of their brand. */
const IMAGES: ReadonlyMap<string, BrandName> = new Map([
  ['postgres', 'postgresql'],
  ['mongo', 'mongodb'],
  ['node', 'nodedotjs'],
  ['golang', 'go'],
  ['plausible', 'plausibleanalytics'],
  ['uptime-kuma', 'uptimekuma'],
  ['clickhouse-server', 'clickhouse'],
]);

/** The mark of an image by its name, without its registry, its owner and its tag. */
export function imageBrand(image: string): BrandName {
  const name = image.split('@')[0].split('/').at(-1)?.split(':')[0].toLowerCase() ?? '';
  return IMAGES.get(name) ?? (KNOWN.has(name) ? (name as BrandName) : 'docker');
}

function kept(at: string | null, now: number, color?: string): Kept {
  if (at === null) return { text: { t: 'No backup' }, color: color ?? AMBER, safe: false };
  const since = ago(at, now);
  return {
    text: { ...since, t: BACKED_UP.get(since.t) ?? since.t },
    safe: true,
    ...(color && color !== GREEN ? { color } : {}),
  };
}
/** Whole sentences: no language builds them from pieces in the same order. */
const BACKED_UP: ReadonlyMap<string, string> = new Map([
  ['just now', 'Backed up just now'],
  ['{n} min ago', 'Backed up {n} min ago'],
  ['{n} h ago', 'Backed up {n} h ago'],
  ['{n} d ago', 'Backed up {n} d ago'],
]);

function applicationService(
  application: MapApplication,
  environment: EnvironmentRef,
  servers: ReadonlyMap<string, MapServer>,
  now: number,
): Service {
  const { id, name, repository, image, deployment, domains, volumes } = application;
  const underway = deployment !== null && !ENDED.has(deployment.state);
  const { health, status } = applicationState(application);
  const unreachable =
    application.state === 'down' &&
    application.servers.length > 0 &&
    application.servers.every((one) => servers.get(one.id)?.status === 'down');
  return {
    id,
    kind: 'application',
    name,
    brand: repository ? 'github' : image ? imageBrand(image) : null,
    source: repository
      ? `${repository.fullName} · ${repository.branch}`
      : (image ?? application.source),
    health,
    status: underway
      ? deploymentStatus(deployment.state, deployment.stop, deployment.maintenance)
      : unreachable
        ? UNREACHABLE
        : status,
    underway,
    runs: !['not_deployed', 'stopped', 'down'].includes(application.state),
    unreachable,
    last: application.state === 'not_deployed' ? null : (LAST.get(deployment?.state ?? '') ?? null),
    deployedAt: deployment?.finishedAt ?? null,
    link: [...environmentLink(environment), 'applications', id],
    addresses: domains.map(({ hostname, https, automatic }) => ({
      hostname,
      url: `${https ? 'https' : 'http'}://${hostname}`,
      automatic,
    })),
    servers: application.servers.map(({ id: server, replicas }) => ({
      id: server,
      name: servers.get(server)?.name ?? '',
      replicas,
    })),
    uses: [],
    usedBy: [],
    volumes: volumes.map((volume) => ({
      id: volume.id,
      name: volume.name,
      server: servers.get(volume.serverId)?.name ?? '',
      kept: kept(volume.lastBackupAt, now),
    })),
    disk: null,
    backup: null,
  };
}

const environmentLink = ({
  organizationId,
  projectId,
  environmentId,
}: EnvironmentRef): string[] => [
  '/orgs',
  organizationId,
  'projects',
  projectId,
  'environments',
  environmentId,
];

function databaseService(
  database: MapDatabase,
  environment: EnvironmentRef,
  servers: ReadonlyMap<string, MapServer>,
  now: number,
): Service {
  const { id, name, server, diskBytes, backup } = database;
  const { title, logo } = engineOf(database);
  const { label, color, pulse, underway } = databaseState(database);
  // What a silent server last said of its containers is not now.
  const unreachable = color === GREEN && servers.get(server.id)?.status === 'down';
  const health = unreachable || color === RED ? 'down' : color === GREEN ? 'online' : 'off';
  const { usedBytes, usage } = database.volume;
  const warning = usage === 'over' ? RED : usage === 'high' ? AMBER : undefined;
  return {
    id,
    kind: 'database',
    name,
    brand: logo,
    source: title,
    health,
    status: unreachable ? UNREACHABLE : { label, color, ...(pulse ? { pulse } : {}) },
    underway,
    runs: database.state !== 'stopped' && health !== 'down',
    unreachable,
    last: null,
    deployedAt: null,
    link: databaseLink(environment, id),
    addresses: [],
    servers: [{ id: server.id, name: server.name, replicas: 1 }],
    uses: [],
    usedBy: [],
    volumes: [],
    disk:
      usedBytes === null
        ? {
            text: { t: '{size}, not measured yet', values: { size: { bytes: diskBytes } } },
            percent: 0,
          }
        : {
            text: {
              t: '{used} of {size}',
              values: { used: { bytes: usedBytes }, size: { bytes: diskBytes } },
            },
            percent: percent(usedBytes, diskBytes),
            ...(warning ? { color: warning } : {}),
          },
    // Without a schedule the level says nothing, and a backup made by hand once is soon an old one.
    backup: kept(backup.lastSucceededAt, now, LEVELS.get(backup.level)),
  };
}

/** Every service of the map, with its neighbours on both sides, applications first. */
export function services(
  map: EnvironmentMap,
  environment: EnvironmentRef,
  now = Date.now(),
): readonly Service[] {
  const servers = new Map(map.servers.map((server) => [server.id, server]));
  const all = [
    ...map.applications.map((one) => applicationService(one, environment, servers, now)),
    ...map.databases.map((one) => databaseService(one, environment, servers, now)),
  ];
  const names = new Map(all.map(({ id, name }) => [id, name]));
  const ends = (side: 'from' | 'to', other: 'from' | 'to') => {
    const found = new Map<string, Neighbour[]>();
    for (const link of map.links) {
      const neighbour = {
        id: link[other],
        name: names.get(link[other]) ?? '',
        variables: link.variables,
      };
      found.set(link[side], [...(found.get(link[side]) ?? []), neighbour]);
    }
    return found;
  };
  const uses = ends('from', 'to');
  const usedBy = ends('to', 'from');
  return all.map((service) => ({
    ...service,
    uses: uses.get(service.id) ?? [],
    usedBy: usedBy.get(service.id) ?? [],
  }));
}

/** Itself and those one link away, on either side. */
export const around = ({ id, uses, usedBy }: Service): ReadonlySet<string> =>
  new Set([id, ...uses.map((one) => one.id), ...usedBy.map((one) => one.id)]);

/** What someone who opens an address of the application gets now. */
export const VISITORS: Readonly<
  Record<Health, { readonly label: string; readonly color: string }>
> = {
  online: { label: 'online', color: GREEN },
  partial: { label: 'online', color: GREEN },
  down: { label: 'does not answer', color: RED },
  maintenance: { label: 'maintenance page', color: AMBER },
  off: { label: 'stopped', color: GREY },
  never: { label: 'nothing deployed yet', color: GREY },
  unknown: { label: 'not seen yet', color: GREY },
};

/** One part of the sentence above the views: how many services are in that state. */
export interface SummaryPart {
  readonly n: number;
  readonly one: string;
  readonly other: string;
  readonly color?: string;
}

/** How the environment goes, in one sentence: what needs someone comes in its color. */
export function summary(all: readonly Service[]): readonly SummaryPart[] {
  const settled = (health: Health) =>
    all.filter((service) => !service.underway && service.health === health).length;
  const parts: readonly SummaryPart[] = [
    { n: settled('online'), one: '{n} service online', other: '{n} services online' },
    {
      n: all.filter(({ underway }) => underway).length,
      one: '{n} operation under way',
      other: '{n} operations under way',
    },
    {
      n: settled('partial'),
      one: '{n} degraded service',
      other: '{n} degraded services',
      color: AMBER,
    },
    { n: settled('down'), one: '{n} is down', other: '{n} are down', color: RED },
    {
      n: settled('maintenance'),
      one: '{n} service in maintenance',
      other: '{n} services in maintenance',
    },
    { n: settled('off'), one: '{n} stopped service', other: '{n} stopped services' },
  ];
  return parts.filter(({ n }) => n > 0);
}
