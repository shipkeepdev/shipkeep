import { type IconName } from '../shell/icons';
import {
  ageSeconds,
  AMBER,
  bytes,
  diskUse,
  GREEN,
  nodeStatus,
  RED,
  replicaStatus,
  type Status,
} from '../dashboard/format';

import { size, volumeTitle, WARN_PERCENT } from '../delivery/volume-view';

import { type FleetNode, type NodeReplica, runsApplications, type ServerVolume } from './fleet-api';
import { type TextValue, type TextValues } from '../ui/i18n';
import { type Pulse } from '../ui/pulse-line';

/**
 * Text for the page: English source text with its values, translated by the page. `count` picks
 * the singular (`t`) or plural (`other`) form of `n`.
 */
export interface Text {
  readonly t: string;
  readonly values?: TextValues;
  readonly count?: { readonly n: number; readonly other: string };
}

export interface ServerStat {
  readonly icon: IconName;
  readonly label: string;
  /** Measured values go through `raw`, so they are never translated. */
  readonly value: Text;
  readonly sub?: Text;
  /** A second line, for a part of the value that has its own limit. */
  readonly part?: Text;
  readonly color?: string;
}

export interface ServerField {
  readonly label: string;
  /** Reported by the agent or typed by a person: shown as is. Null when absent. */
  readonly value: string | null;
  /** What absence means, as source text. */
  readonly none?: string;
  readonly mono?: boolean;
}

/** An application on this server: one line for all its replicas, which read as duplicates otherwise. */
export interface ApplicationRow {
  readonly id: string;
  readonly application: string;
  readonly place: string;
  readonly link: readonly string[];
  /** The containers of its replicas here, one per line. */
  readonly containers: string;
  /** CPU limits of its replicas together, in cores; the page writes it in the interface language. Null when none. */
  readonly cpu: number | null;
  readonly memory: Text;
  /** The state of its only replica, or how many of them run. */
  readonly state: Text;
  /** Of the replica in the worst state; null when that one was not reported yet. */
  readonly color: string | null;
  /** It beats while one of them runs. */
  readonly pulse?: Pulse;
  /** That state, when several replicas do not all run. */
  readonly detail: Text | null;
}

export interface ServerView {
  readonly name: string;
  readonly status: Status;
  /** Hostname and operating system, as reported. */
  readonly sub: string;
  readonly agentVersion: string | null;
  /** It runs the control plane alone: no application or database is placed there. */
  readonly panel: boolean;
  /** What needs someone, above every section. */
  readonly warnings: readonly Text[];
  readonly stats: readonly ServerStat[];
  readonly machine: readonly ServerField[];
  readonly agent: readonly ServerStat[];
  readonly rows: readonly ApplicationRow[];
  readonly truncated: boolean;
}

/** A server's page from what its agent reported and what runs on it (#264). Pure. */
export function serverView(
  organizationId: string,
  node: FleetNode,
  replicas: { readonly items: readonly NodeReplica[]; readonly truncated: boolean },
  now = Date.now(),
  volumes: readonly ServerVolume[] = [],
): ServerView {
  const facts = node.facts as Record<string, unknown>;
  const text = (key: string): string | null => {
    const value = facts[key];
    return typeof value === 'string' && value.trim() ? value : null;
  };
  const number = (key: string): number | null => {
    const value = facts[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  };
  const cpu = number('cpu_count');
  const memory = number('memory_bytes');
  const disk = number('disk_bytes');
  const use = diskUse(facts);
  const diskHigh = use !== null && use.percent >= WARN_PERCENT;
  const builds = number('build_disk_bytes');
  const reservedCpu = number('reserved_cpu_millis');
  const reservedMemory = number('reserved_memory_bytes');
  const status = nodeStatus(node.status);
  const beat = ageSeconds(node.lastHeartbeatAt, now);
  const perApplication = new Map<string, NodeReplica[]>();
  for (const replica of replicas.items) {
    const others = perApplication.get(replica.application.id);
    if (others) others.push(replica);
    else perApplication.set(replica.application.id, [replica]);
  }
  const applications = perApplication.size;
  // The list comes in the order of the applications' names: a cut one stops inside the last name,
  // which applications of several environments can share.
  const cutAt = replicas.truncated ? replicas.items.at(-1)?.application.name : undefined;
  const os = [text('os'), text('os_version')].filter(Boolean).join(' ');
  return {
    name: node.name,
    status,
    sub: [text('hostname'), os, text('architecture')].filter(Boolean).join(' · '),
    agentVersion: text('agent_version'),
    panel: !runsApplications(node),
    warnings: [
      ...(diskHigh
        ? [
            {
              t: "{percent} % of this server's disk is used, {free} left. Once it is full, deployments, builds and image pulls fail.",
              values: { percent: use.percent, free: size(use.free) },
            },
          ]
        : []),
      ...overSize(volumes),
    ],
    stats: [
      {
        icon: 'cpu',
        label: 'CPU',
        value: cpu === null ? raw('—') : { t: '{n} core', count: { n: cpu, other: '{n} cores' } },
        sub: reservedCpu
          ? { t: '{cpu} reserved for the control plane', values: { cpu: reservedCpu / 1000 } }
          : undefined,
      },
      {
        icon: 'device-sd-card',
        label: 'Memory',
        value: raw(bytes(memory) ?? '—'),
        sub: reservedMemory
          ? {
              t: '{memory} reserved for the control plane',
              values: { memory: size(reservedMemory) },
            }
          : undefined,
      },
      {
        icon: 'database',
        label: 'Disk',
        value: raw(use ? size(use.total - use.free) : '—'),
        sub:
          disk === null
            ? undefined
            : use === null
              ? { t: 'of {total}', values: { total: size(disk) } }
              : {
                  t: 'of {total} · {percent} %',
                  values: { total: size(disk), percent: use.percent },
                },
        // Of the disk above, so it goes with it: an agent that says one says both.
        part:
          use === null || builds === null
            ? undefined
            : {
                t: 'Builds: {used}, max {most}',
                values: { used: size(number('build_disk_used_bytes') ?? 0), most: size(builds) },
              },
        color: diskHigh ? AMBER : undefined,
      },
      {
        icon: 'box',
        label: 'Replicas',
        value: raw(
          replicas.truncated ? `${String(replicas.items.length)}+` : String(replicas.items.length),
        ),
        sub: { t: '{n} application', count: { n: applications, other: '{n} applications' } },
      },
    ],
    machine: [
      { label: 'Hostname', value: text('hostname'), mono: true },
      { label: 'Operating system', value: os || null },
      { label: 'Kernel', value: text('kernel_version'), mono: true },
      { label: 'Architecture', value: text('architecture'), mono: true },
      { label: 'Docker', value: text('docker_version'), mono: true },
      { label: 'Caddy', value: text('caddy_version'), mono: true },
      {
        label: 'Public addresses',
        value: node.publicAddresses.join(', ') || null,
        none: 'None declared',
        mono: true,
      },
      ...(runsApplications(node)
        ? [
            {
              label: 'Domain for applications',
              value: node.applicationDomain && `*.${node.applicationDomain}`,
              none: 'None: they get a test address in plain HTTP',
              mono: true,
            },
          ]
        : []),
    ],
    agent: [
      {
        icon: 'heartbeat',
        label: 'Last heartbeat',
        value: beat === null ? { t: 'never' } : { t: '{s} s ago', values: { s: beat } },
        sub: { t: 'suspect after 15 s without one' },
        color: beat === null ? undefined : status.color,
      },
      { icon: 'clock', label: 'Epoch', value: raw(String(node.leaseEpoch)) },
      { icon: 'plug-connected', label: 'Version', value: raw(text('agent_version') ?? '—') },
    ],
    rows: [...perApplication.values()].map((of) =>
      applicationRow(organizationId, of, of[0].application.name === cutAt),
    ),
    truncated: replicas.truncated,
  };
}

/** `cut` says the application may have replicas here that the list does not give. */
function applicationRow(
  organizationId: string,
  replicas: readonly NodeReplica[],
  cut: boolean,
): ApplicationRow {
  const { application, project, environment } = replicas[0];
  const statuses = replicas.map(replicaStatus);
  // The worst first: stopped, then on its way or not reported yet, then running.
  const rank = (status: Status | null) =>
    status?.color === RED ? 0 : status?.color === GREEN ? 2 : 1;
  const [worst] = [...statuses].sort((a, b) => rank(a) - rank(b));
  const running = statuses.filter((status) => status?.color === GREEN).length;
  const said: Text = { t: worst?.label ?? 'not reported yet' };
  const n = replicas.length;
  return {
    id: application.id,
    application: application.name,
    place: `${project.name} · ${environment.name}`,
    link: [
      '/orgs',
      organizationId,
      'projects',
      project.id,
      'environments',
      environment.id,
      'applications',
      application.id,
    ],
    containers: replicas.map((replica) => replica.container).join('\n'),
    cpu: replicas.reduce((sum, replica) => sum + replica.cpuMillis, 0) / 1000 || null,
    memory: raw(bytes(replicas.reduce((sum, one) => sum + one.memoryBytes, 0)) ?? '—'),
    state: cut
      ? {
          t: '{running} of at least {n} replica running',
          count: { n, other: '{running} of at least {n} replicas running' },
          values: { running },
        }
      : n === 1
        ? said
        : {
            t: '{running} of {n} replica running',
            count: { n, other: '{running} of {n} replicas running' },
            values: { running },
          },
    // Green would say that all of them run.
    color: cut && running === n ? null : (worst?.color ?? null),
    pulse: running > 0 ? 'beats' : worst?.pulse,
    detail: n > 1 && running < n ? said : null,
  };
}

const NAMED_VOLUMES = 3;
/** The volumes that close their server to anything new, an attached one past its size. */
function overSize(volumes: readonly ServerVolume[]): Text[] {
  const over = volumes.filter((volume) => volume.usage === 'over' && !volume.detachedAt);
  if (!over.length) return [];
  const names = over.slice(0, NAMED_VOLUMES).map(volumeTitle);
  if (over.length > NAMED_VOLUMES) names.push(`+${String(over.length - NAMED_VOLUMES)}`);
  return [
    {
      t: '{names} has grown past its size. What runs here keeps running, but this server takes nothing new until that size is raised or files are removed.',
      values: { names: names.join(', ') },
      count: {
        n: over.length,
        other:
          '{names} have grown past their size. What runs here keeps running, but this server takes nothing new until those sizes are raised or files are removed.',
      },
    },
  ];
}

/** A measured or typed value: shown as is, never looked up for translation. */
export function raw(value: TextValue): Text {
  return { t: '{v}', values: { v: value } };
}
