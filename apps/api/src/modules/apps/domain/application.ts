import { type ShipkeepConfig, validateShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, InvalidInputError } from '@shipkeep/domain';

import { backupCron } from '../../backups/domain/backup-schedule';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import {
  answersAmong,
  canonicalIpAddress,
  type DnsAnswers,
  dnsAnswers,
} from '../../fleet/domain/node-address';
import {
  type AddressReach,
  answersOn,
  closedWebPorts,
  WEB_PORTS,
  type WebPort,
} from '../../fleet/domain/web-reach';

/**
 * Sources the control plane can deploy today: an image named in the stored configuration, or a
 * GitHub repository whose shipkeep.yml holds the configuration (M3.1). `compose` arrives with M3.8.
 */
export const APPLICATION_SOURCES = ['image', 'git'] as const;
export type ApplicationSource = (typeof APPLICATION_SOURCES)[number];

/**
 * Where a Git application's configuration lives (ADR 0031, SPEC 4): a repository that an
 * installation of the organization's GitHub App reaches, a branch, and the path of shipkeep.yml.
 * GitHub's identifiers are what the control plane trusts; the name is kept for its calls and for
 * display, and is refreshed when GitHub reports a rename.
 */
export interface ApplicationRepository {
  readonly installationId: number;
  readonly repositoryId: number;
  /** `owner/name`, as GitHub names it. */
  readonly fullName: string;
  readonly branch: string;
  readonly configPath: string;
  /** The commit the configuration was last read from: a release of it records the same. */
  readonly commitSha: string;
  /** While the branch does not hold the file yet: absent for every other application. */
  readonly pending?: PendingConfigFile;
}

/**
 * Where the first shipkeep.yml of an application deployed in one click stands until the branch it
 * follows holds it (ADR 0039, section 2):
 * - `writing`: GitHub has not answered yet;
 * - `refused`: it was not written, for the reason `refusal` names;
 * - `proposed`: it is in a pull request, whose head commit holds it.
 */
export interface PendingConfigFile {
  readonly state: 'writing' | 'refused' | 'proposed';
  /** The refusal's stable code, when refused. */
  readonly refusal: string | null;
  /** The pull request that proposed it last: kept while it is proposed again. */
  readonly pullRequest: number | null;
}

/** Whether a commit of the repository holds the file: what runs is always one that does. */
export function holdsConfigFile(repository: Pick<ApplicationRepository, 'pending'>): boolean {
  return !repository.pending || repository.pending.pullRequest !== null;
}

/** Refuses to deploy an application whose file was never written: no commit holds it. */
export function assertConfigFileWritten({ repository }: Pick<Application, 'repository'>): void {
  if (repository && !holdsConfigFile(repository))
    throw new ConflictError(
      'repository_config_missing',
      repository.pending?.state === 'writing'
        ? 'Its shipkeep.yml is still being written to the repository. Try again in a moment.'
        : 'Its shipkeep.yml is not in the repository yet: write it again, or add it there.',
    );
}

/** Largest stored configuration, as canonical JSON. Matches the agent-bound action size budget. */
export const MAX_APPLICATION_CONFIG_BYTES = 64 * 1024;
const MAX_REPORTED_ISSUES = 20;

export interface ApplicationTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

export interface Application extends ApplicationTarget {
  readonly id: string;
  readonly name: string;
  readonly source: ApplicationSource;
  /** With source `git` only. */
  readonly repository: ApplicationRepository | null;
  readonly config: ShipkeepConfig;
  /** SHA-256 of the canonical JSON configuration, lower-case hex. */
  readonly configSha: string;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A validated configuration for an image application, with its canonical serialization. */
export interface ApplicationConfig {
  readonly name: string;
  readonly source: ApplicationSource;
  readonly config: ShipkeepConfig;
  readonly canonical: string;
}

/**
 * What the schema describes but no deployment applies yet (SPEC 2.2). Each is refused rather than
 * ignored, so that a configuration never says something Shipkeep does not do. Leaving a field out, or
 * saying what is already done (an empty list, `previews.enabled: false`), is accepted.
 */
const UNAPPLIED: readonly {
  /** The JSON pointer of what is refused. */
  readonly field: string | ((config: ShipkeepConfig) => string);
  readonly what: string;
  readonly why: string;
  readonly present: (config: ShipkeepConfig) => boolean;
}[] = [
  {
    field: '/previews',
    what: 'previews',
    why: 'preview environments are planned. Leave previews out, or set enabled: false.',
    present: (config) => config.previews !== undefined && config.previews.enabled !== false,
  },
  {
    field: '/scale/placement/labels',
    what: 'scale.placement.labels',
    why: 'servers have no labels yet. Name the servers in scale.placement.nodes instead.',
    present: (config) => Object.keys(config.scale?.placement?.labels ?? {}).length > 0,
  },
];

/** Refuses a configuration that uses a field no deployment applies yet (`UNAPPLIED`). */
export function assertConfigApplied(config: ShipkeepConfig): void {
  const unapplied = UNAPPLIED.find((field) => field.present(config));
  if (unapplied !== undefined)
    throw new InvalidInputError(
      'unsupported_config_field',
      `${unapplied.what} is not supported yet: ${unapplied.why}`,
      { field: typeof unapplied.field === 'string' ? unapplied.field : unapplied.field(config) },
    );
}

/**
 * Refuses a `volumes[].backup.schedule` that comes round too often, or almost never: the schema
 * tells the form of five fields, not what they mean.
 */
function assertBackupSchedules(config: ShipkeepConfig, now: Date): void {
  for (const [index, { backup }] of (config.volumes ?? []).entries())
    if (backup)
      try {
        backupCron(backup.schedule, now);
      } catch (error: unknown) {
        if (!(error instanceof InvalidInputError)) throw error;
        throw new InvalidInputError(error.code, error.message, {
          field: `/volumes/${String(index)}/backup/schedule`,
        });
      }
}

/** Whether a volume has a schedule, which is worth nothing without somewhere to send its backups. */
export function backsUpVolumes(config: ShipkeepConfig): boolean {
  return config.volumes?.some(({ backup }) => backup) ?? false;
}

/** A backup that never runs must not look like one (ADR 0038, section 6). */
export function assertBackupTarget(config: ShipkeepConfig, hasTarget: boolean): void {
  if (backsUpVolumes(config) && !hasTarget)
    throw new ConflictError(
      'backup_target_missing',
      'This configuration backs a volume up (volumes[].backup), and the organization has no backup target. An administrator adds one first.',
      { field: `/volumes/${String(config.volumes?.findIndex(({ backup }) => backup))}/backup` },
    );
}

/**
 * Validates a `shipkeep.yml` document (already parsed) for an application, whether it was sent to
 * the API or read from its repository. An application created with an image names a built image
 * (`build.type: image`); one whose configuration is a repository's may also be built from that
 * repository, with its Dockerfile, Railpack or Nixpacks (ADR 0030). Errors list JSON pointers and
 * schema messages, never input values.
 */
export function applicationConfig(
  value: unknown,
  source: ApplicationSource = 'image',
): ApplicationConfig {
  const result = validateShipkeepConfig(value);
  if (!result.ok)
    throw new InvalidInputError('invalid_application_config', 'The configuration is invalid.', {
      issues: result.issues.slice(0, MAX_REPORTED_ISSUES),
    });
  const config = result.config;
  if (config.build?.type !== 'image' && source !== 'git')
    throw new InvalidInputError(
      'unsupported_application_source',
      'An application created without a repository runs an image (build.type: image): to build one, create the application from its repository.',
    );
  assertConfigApplied(config);
  assertBackupSchedules(config, new Date());
  // BuildKit reads BUILDKIT_… arguments as its own settings, such as each application's cache
  // namespace: an application never sets them (ADR 0030).
  if (Object.keys(config.build?.args ?? {}).some((name) => name.startsWith('BUILDKIT_')))
    throw new InvalidInputError(
      'reserved_build_arg',
      'Build arguments starting with BUILDKIT_ are BuildKit settings that Shipkeep sets: rename them.',
      { field: '/build/args' },
    );
  // Wildcards need DNS-01 (SPEC 2.2), which neither the agent nor the control plane offers yet.
  if (config.domains?.some((hostname) => hostname.startsWith('*.')))
    throw new InvalidInputError(
      'wildcard_domain_unsupported',
      'Wildcard domains are not supported yet.',
    );
  const canonical = canonicalJson(config);
  if (new TextEncoder().encode(canonical).length > MAX_APPLICATION_CONFIG_BYTES)
    throw new InvalidInputError(
      'application_config_too_large',
      `The configuration exceeds ${String(MAX_APPLICATION_CONFIG_BYTES)} bytes.`,
    );
  return { name: config.name, source, config, canonical };
}

/**
 * The configuration an application keeps when its environment is cloned (issue #257): the same
 * document without `domains`, which stay with the application that serves them. Secret names are
 * kept, so the copy shows which secrets the new environment still needs.
 */
export function clonedConfig(
  config: ShipkeepConfig,
  source: ApplicationSource = 'image',
): ApplicationConfig {
  const { domains: _domains, ...rest } = config;
  return applicationConfig(rest, source);
}

/** A Git application's configuration is its repository's: the API does not replace it. */
export function assertConfigEditable(application: Pick<Application, 'source'>): void {
  if (application.source === 'git')
    throw new ConflictError(
      'application_config_in_repository',
      "This application's configuration is the shipkeep.yml in its repository: change it there.",
    );
}

/**
 * An application cannot serve the control plane's name (ADR 0021): on the machine that hosts both,
 * the agent keeps that name's route for the control plane, and refuses it to applications too.
 * `reserved` holds the host of `API_PUBLIC_URL`. Wildcards are refused earlier.
 */
export function assertDomainsAvailable(config: ShipkeepConfig, reserved: readonly string[]): void {
  // DNS compares without case, and a name with one final dot is the same absolute name.
  const plain = (name: string) => name.toLowerCase().replace(/\.$/, '');
  const names = reserved.map(plain);
  const taken = config.domains?.find((hostname) => names.includes(plain(hostname)));
  if (taken !== undefined)
    throw new InvalidInputError(
      'domain_reserved',
      "This domain is the control plane's own address and cannot serve an application.",
      { hostname: taken },
    );
}

/** A configuration update may change anything but the name, which identifies the application. */
export function assertSameName(
  application: Pick<Application, 'name'>,
  next: ApplicationConfig,
): void {
  if (application.name !== next.name)
    throw new InvalidInputError(
      'application_name_immutable',
      'The configuration name must match the application name.',
    );
}

/** JSON with object keys sorted recursively, so equal configurations hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  return value;
}

/**
 * Whether a domain's answers reach a node running the application (PLAN M3.6b1):
 * - `serving`: every answer is a declared public address of such a node;
 * - `partial`: some answers are, others are not;
 * - `elsewhere`: no answer is, or there is no record;
 * - `not_running`: no reachable node runs the application, so no answer can reach it;
 * - `unknown`: the lookup failed, or a running node has no declared address to compare with.
 */
export type DomainMatch = 'serving' | 'partial' | 'elsewhere' | 'not_running' | 'unknown';

/** A node with a placed replica of the application that its agent last saw running. */
export interface ApplicationHost {
  readonly status: NodeStatus;
  readonly lastHeartbeatAt: Date | null;
  /** Canonical addresses declared by an administrator; empty when none is. */
  readonly publicAddresses: readonly string[];
  /** The control plane's own machine, which it cannot ask as the internet would (#973). */
  readonly runsControlPlane: boolean;
}

export interface DomainDns extends DnsAnswers {
  readonly hostname: string;
  /** Says whether the domain reaches the application, never which node addresses were compared. */
  readonly match: DomainMatch;
}

/** `addresses` undefined means the lookup itself failed, which says nothing about the record. */
export function domainDns(
  hostname: string,
  addresses: readonly string[] | undefined,
  isPublic: (address: string) => boolean,
  hosts: readonly ApplicationHost[],
  now: Date,
): DomainDns {
  return {
    hostname,
    ...dnsAnswers(addresses, isPublic),
    match: domainMatch(addresses, hosts, now),
  };
}

/**
 * Compares every answer, private ones included (they can never equal a declared public address),
 * with the addresses of the nodes running the application. A node whose lease expired or that was
 * removed no longer counts, even if its last report said the replica was running.
 */
export function domainMatch(
  answers: readonly string[] | undefined,
  hosts: readonly ApplicationHost[],
  now: Date,
): DomainMatch {
  const serving = servingHosts(hosts, now);
  if (!serving.length) return 'not_running';
  if (!answers) return 'unknown';
  if (!answers.length) return 'elsewhere';
  const matched = answersAmong(
    answers,
    serving.flatMap((host) => host.publicAddresses),
  );
  if (matched === answers.length) return 'serving';
  // An unmatched answer may be the address of a running node nobody declared.
  if (serving.some((host) => !host.publicAddresses.length)) return 'unknown';
  return matched ? 'partial' : 'elsewhere';
}

function servingHosts(hosts: readonly ApplicationHost[], now: Date): ApplicationHost[] {
  return hosts.filter((host) => {
    const status = observedStatus(host, now);
    return status !== 'down' && status !== 'removed';
  });
}

/**
 * Whether an address of the application answers from the internet (#973):
 * - `answers`: a visitor gets through;
 * - `closed`: a port it needs lets nobody in, usually because of a firewall;
 * - `unknown`: nothing could be learned;
 * - `not_asked`: it does not point at a server running the application, or only at the control
 *   plane's own machine.
 */
export interface DomainReach {
  readonly hostname: string;
  readonly state: 'answers' | 'closed' | 'unknown' | 'not_asked';
  readonly closedPorts: readonly WebPort[];
}

/** What a domain resolves to, among the declared addresses the control plane can ask. */
export function addressesToAsk(
  answers: readonly string[],
  hosts: readonly ApplicationHost[],
  now: Date,
): string[] {
  const declared = servingHosts(hosts, now)
    .filter((host) => !host.runsControlPlane)
    .flatMap((host) => host.publicAddresses);
  const canonical = answers.flatMap((answer) => canonicalIpAddress(answer) ?? []);
  return [...new Set(canonical)].filter((address) => declared.includes(address));
}

/** A test address is served in plain HTTP: port 443 does not matter to it. */
export function domainReach(
  { hostname, https }: { readonly hostname: string; readonly https: boolean },
  asked: readonly AddressReach[],
): DomainReach {
  if (!asked.length) return { hostname, state: 'not_asked', closedPorts: [] };
  const needed = https ? WEB_PORTS : ([80] as const);
  const closedPorts = closedWebPorts(asked, needed);
  if (closedPorts.length) return { hostname, state: 'closed', closedPorts };
  return { hostname, state: answersOn(asked, needed) ? 'answers' : 'unknown', closedPorts };
}
